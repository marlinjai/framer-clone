// src/server/catalog/repository/stock.ts
//
// Setting a variant's stock from the catalogue (the table's inline stock cell
// and the panel's variant table). Stock is never written directly: it goes
// through the engine's ledger (src/server/commerce/inventory/reserve.ts), as
// one `adjust` movement for the difference, so every change is recorded and the
// oversell guards of 001, 002 and 006 keep holding.
//
// What "set to N" means: N units AVAILABLE (stocked minus reserved), summed over
// every location of the variant's inventory item, which is what the table
// shows. The difference is booked at the default fulfillment location.
//
// In one READ COMMITTED transaction (the isolation the ledger is proven
// against): the variant must track stock and have a SKU (the ledger is keyed by
// SKU, the bridge of repository/storefront.ts); its inventory item is created
// when the SKU has none yet; the tenant group's default fulfillment location is
// created when there is none ("Main stock", registered for the engine's one
// workspace, which the checkout needs as well); its level there is created at
// zero when missing and locked, so two edits at once apply one after the other;
// then the adjust. Lowering below what open orders have reserved is refused
// (STOCK_BELOW_RESERVED), never forced.

import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import type { ProductDetail } from '@/lib/catalog/types';

import {
  applyInventoryEffect,
  DEFAULT_WORKSPACE_ID,
  DuplicateRequestError,
  InventoryShortageError,
  reserveTransaction,
} from '../../commerce/inventory/reserve';
import { CatalogError, invalid, invalidField, withDbErrors } from '../errors';
import type { CatalogScope } from '../scope';
import { getProduct } from './products';
import type { Db } from './shared';
import { liveVariant, touchProduct } from './shared';

/** The most units one variant may hold available (an INTEGER column). */
export const MAX_STOCK = 1_000_000_000;

const stockInput = z.number().int('whole units').min(0, 'not negative').max(MAX_STOCK);

/** The default fulfillment location of the tenant group, created on first use. */
async function defaultLocation(trx: Db): Promise<string> {
  const existing = await trx
    .selectFrom('fulfillment_location_default')
    .select('location_id')
    .where('workspace_id', '=', DEFAULT_WORKSPACE_ID)
    .executeTakeFirst();
  if (existing) return existing.location_id;
  const id = randomUUID();
  const now = new Date();
  await trx.insertInto('stock_location').values({ id, name: 'Main stock', updated_at: now }).execute();
  await trx
    .insertInto('fulfillment_location_default')
    .values({ workspace_id: DEFAULT_WORKSPACE_ID, location_id: id, updated_at: now })
    .onConflict((oc) => oc.column('workspace_id').doNothing())
    .execute();
  // A concurrent first edit may have registered its own location first: use the registered one.
  const registered = await trx
    .selectFrom('fulfillment_location_default')
    .select('location_id')
    .where('workspace_id', '=', DEFAULT_WORKSPACE_ID)
    .executeTakeFirstOrThrow();
  if (registered.location_id !== id) await trx.deleteFrom('stock_location').where('id', '=', id).execute();
  return registered.location_id;
}

/** The variant's stock place, made ready and locked: its inventory item, the default location and the available sum. */
async function lockedStock(trx: Db, scope: CatalogScope, productId: string, variantId: string): Promise<{ itemId: string; locationId: string; current: number }> {
  const variant = await liveVariant(trx, scope, productId, variantId);
  if (!variant.manage_inventory) {
    throw new CatalogError('STOCK_NOT_TRACKED', 'this variant does not track stock; turn tracking on first', { field: 'stock' });
  }
  if (!variant.sku) {
    throw new CatalogError('SKU_REQUIRED', 'give the variant a SKU first: stock is kept per SKU', { field: 'sku' });
  }
  const now = new Date();
  let item = await trx
    .selectFrom('inventory_item')
    .select('id')
    .where('sku', '=', variant.sku)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (!item) {
    // Two first edits of a fresh SKU at once: the second meets the partial unique index (inventory_item_sku_active_key)
    // and takes the record the first made, instead of failing as a duplicate SKU.
    await trx
      .insertInto('inventory_item')
      .values({ id: randomUUID(), sku: variant.sku, title: variant.title, updated_at: now })
      .onConflict((oc) => oc.column('sku').where('deleted_at', 'is', null).doNothing())
      .execute();
    item = await trx
      .selectFrom('inventory_item')
      .select('id')
      .where('sku', '=', variant.sku)
      .where('deleted_at', 'is', null)
      .executeTakeFirstOrThrow();
  }
  const locationId = await defaultLocation(trx);
  await trx
    .insertInto('inventory_level')
    .values({ id: randomUUID(), inventory_item_id: item.id, location_id: locationId, updated_at: now })
    .onConflict((oc) => oc.columns(['inventory_item_id', 'location_id']).doNothing())
    .execute();
  // Lock every level of the item, in id order, so a concurrent edit waits and then sees this one.
  const levels = await trx
    .selectFrom('inventory_level')
    .select(['id', 'available_quantity'])
    .where('inventory_item_id', '=', item.id)
    .orderBy('id')
    .forUpdate()
    .execute();
  return { itemId: item.id, locationId, current: levels.reduce((sum, l) => sum + Number(l.available_quantity), 0) };
}

/** One `adjust` movement of `delta` at the default location; open orders' reservations are never stranded. */
async function bookAdjust(
  trx: Db,
  scope: CatalogScope,
  stock: { itemId: string; locationId: string },
  variantId: string,
  delta: number,
  requestId: string,
): Promise<void> {
  try {
    await applyInventoryEffect(trx, scope.tgId, {
      type: 'adjust',
      inventoryItemId: stock.itemId,
      locationId: stock.locationId,
      delta,
      requestId,
      refType: 'catalog_variant',
      refId: variantId,
    });
  } catch (err) {
    if (err instanceof InventoryShortageError) {
      throw new CatalogError(
        'STOCK_BELOW_RESERVED',
        'open orders have reserved more units than this at the main location; the stock cannot go this low',
        { field: 'stock' },
        { cause: err },
      );
    }
    throw err;
  }
}

/** Set one variant's available stock to `available` units (see the file header). */
export async function setVariantStock(scope: CatalogScope, productId: string, variantId: string, available: number): Promise<ProductDetail> {
  return (await setVariantStockChange(scope, productId, variantId, available)).product;
}

/** setVariantStock, also saying whether a movement was booked (false when the stock already was `available`). */
export async function setVariantStockChange(
  scope: CatalogScope,
  productId: string,
  variantId: string,
  available: number,
): Promise<{ product: ProductDetail; booked: boolean }> {
  const parsed = stockInput.safeParse(available);
  if (!parsed.success) throw invalid(parsed.error.issues.map((i) => ({ ...i, path: ['available'] })));
  const target = parsed.data;
  let booked = false;
  await withDbErrors(() =>
    reserveTransaction(scope.db, async (trx) => {
      const stock = await lockedStock(trx, scope, productId, variantId);
      const delta = target - stock.current;
      if (delta === 0) return;
      await bookAdjust(trx, scope, stock, variantId, delta, `catalog-stock:${randomUUID()}`);
      await touchProduct(trx, scope, productId);
      booked = true;
    }),
  );
  return { product: await getProduct(scope, productId), booked };
}

const deltaInput = z
  .number()
  .int('whole units')
  .min(-MAX_STOCK)
  .max(MAX_STOCK)
  .refine((n) => n !== 0, 'a change of zero units changes nothing');

/**
 * Change one variant's stock by `delta` units (positive in, negative out), booked under the caller's `requestId`, which
 * must be unique per organisation: the agent tools put the company in it (src/server/catalogOps). A request id already
 * in the ledger is a replay when it booked the same change for the same variant (`replayed: true`, nothing booked
 * again), and IDEMPOTENCY_KEY_REUSED otherwise, never the ledger's silent no-op. Going below zero available is
 * refused (INVALID_INPUT), below what open orders reserved STOCK_BELOW_RESERVED.
 */
export async function adjustVariantStock(
  scope: CatalogScope,
  productId: string,
  variantId: string,
  delta: number,
  requestId: string,
): Promise<{ product: ProductDetail; replayed: boolean }> {
  const parsed = deltaInput.safeParse(delta);
  if (!parsed.success) throw invalid(parsed.error.issues.map((i) => ({ ...i, path: ['delta'] })));
  const change = parsed.data;

  /** What the ledger already holds under the request id: the same change (true), another (a refusal), or nothing. */
  const booked = async (db: Db): Promise<boolean> => {
    const prior = await db
      .selectFrom('stock_movement')
      .select(['movement_type', 'quantity', 'ref_type', 'ref_id'])
      .where('request_id', '=', requestId)
      .executeTakeFirst();
    if (!prior) return false;
    if (prior.movement_type === 'adjust' && prior.ref_type === 'catalog_variant' && prior.ref_id === variantId && Number(prior.quantity) === change) {
      return true;
    }
    throw new CatalogError('IDEMPOTENCY_KEY_REUSED', 'this idempotency key already booked a different stock change; use a new key for a new change', {
      field: 'idempotencyKey',
    });
  };

  // A replay is answered before the variant is checked, so a retry after tracking was turned off (or the SKU cleared)
  // still reports the change it booked; the check is repeated after the locks for a call racing this one.
  if (await booked(scope.db)) return { product: await getProduct(scope, productId), replayed: true };
  let replayed = false;
  try {
    await withDbErrors(() =>
      reserveTransaction(scope.db, async (trx) => {
        const stock = await lockedStock(trx, scope, productId, variantId);
        // Read after the locks: a concurrent call with the same key has committed or not started.
        if (await booked(trx)) {
          replayed = true;
          return;
        }
        if (stock.current + change < 0) {
          throw invalidField('delta', `only ${stock.current} units are available; the stock cannot go below zero`);
        }
        if (stock.current + change > MAX_STOCK) throw invalidField('delta', `at most ${MAX_STOCK} units`);
        await bookAdjust(trx, scope, stock, variantId, change, requestId);
        // The ledger answers a request id it already holds with a silent no-op. Another variant's call with the same
        // key (other level rows, so not serialised by the locks above) may have committed since the read: the row
        // under the request id must be this change, else IDEMPOTENCY_KEY_REUSED rolls this transaction back.
        await booked(trx);
        await touchProduct(trx, scope, productId);
      }),
    );
  } catch (err) {
    // The same request id committed between the read and the insert (a different level row, say): read what it booked.
    if (!(err instanceof DuplicateRequestError)) throw err;
    if (!(await booked(scope.db))) throw err;
    replayed = true;
  }
  return { product: await getProduct(scope, productId), replayed };
}

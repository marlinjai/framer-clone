import 'server-only';

// src/server/catalogOps/writes.ts
//
// The catalogue writes for agents (plan docs/plans/2026-11-27-agent-catalogue-tools.md, slices 3a and 3b): create a
// product, change its fields and status, set its options (the variant matrix), change one variant, and move or set a
// variant's stock through the stock ledger (decision 5). Each one
// runs the checks of ./index.ts with `editSite` (a key acting as a workspace admin at most, so an owner or admin
// key), then calls the repository function the editor's routes call, then writes one audit row (./audit.ts).
//
// The site gate (decided in the plan, slice 3a): a write reaches only a product whose main site IS the verified
// site. A product of the same company on another site, a company item (Books only) and an unknown id are all
// `not_found` and nothing is written. A product without a site of a company whose catalogue is not yet assigned
// is shown on every site of the company, so changing it through one site would change what the others show: it is
// refused as `shared_catalogue`, and a person changes it in the editor (or the assignment gives it a site first).
//
// Idempotent create without a new table (decision 4): the product id is derived from the company, the actor and
// the caller's idempotency key (SHA-256 shaped as a UUID). A repeat finds that row and answers it with
// `replayed: true`, completing the fields only while nothing changed the product since its create (a first call that
// failed between the create and its fields; checked under the product's row lock); a repeat with another title or
// kind, on another site, or after the product was deleted is refused as `idempotency_key_reused`. Two calls at once
// meet a unique index: the loser reads the winner's row and answers it as a replay.

import { createHash } from 'node:crypto';

import type { OptionInput, ProductDetail } from '@/lib/catalog/types';
import type { SiteOpsCaller } from '@/lib/siteOps/types';
import { isCatalogError, notFound, sqlState } from '@/server/catalog/errors';
import {
  checkProductUpdate,
  getProduct,
  insertProduct,
  isProductOnSite,
  productPlacement,
  updateProduct,
  updateProductIfUntouched,
  type CreateProductInput,
  type UpdateProductInput,
} from '@/server/catalog/repository/products';
import { setOptions, updateVariant, type VariantInput } from '@/server/catalog/repository/variants';
import { adjustVariantStock, setVariantStockChange } from '@/server/catalog/repository/stock';
import type { CatalogScope } from '@/server/catalog/scope';
import { productSaleState } from '@/server/catalog/repository/saleState';
import { shopTakesRealOrders } from '@/server/catalog/repository/liveShop';
import type { LockCheck } from './liveGate';
import type { ProductGuard } from '@/server/catalog/repository/products';

import { recordCatalogWrite, type CatalogAuditEntry } from './audit';
import { CatalogOpsRefusal, productView, runOnSite, type AgentProduct, type CatalogOpsDeps, type CatalogOpsResult } from './index';

/** A write's answer: the product as an agent reads it after the write. */
export interface CatalogWriteValue {
  siteId: string;
  product: AgentProduct;
}

/** The fields an agent may set on a product (the plan's list; no rich-text format, no discount, no images). */
export type AgentProductFields = Pick<
  UpdateProductInput,
  'productType' | 'tags' | 'description' | 'taxClass' | 'priceBasis' | 'unitLabel' | 'seoTitle' | 'seoDescription'
>;

export interface CreateSiteProductInput extends AgentProductFields {
  siteId: string;
  idempotencyKey: string;
  title: string;
  kind?: 'physical' | 'service';
  status?: 'draft' | 'published';
  /** The single variant's price in whole cents, or null for none yet. */
  price?: number | null;
  handle?: string;
}

export interface UpdateSiteProductInput extends AgentProductFields {
  siteId: string;
  productId: string;
  title?: string;
  handle?: string;
  kind?: 'physical' | 'service';
  status?: 'draft' | 'published' | 'archived';
}

/** An option as an agent sends it: ids where it has them, names otherwise (filled in from the stored ones). */
export interface AgentOptionInput {
  id?: string;
  title: string;
  values: Array<string | { id?: string; value: string }>;
}

export type AgentVariantInput = Pick<VariantInput, 'sku' | 'barcode' | 'price' | 'compareAt' | 'manageInventory' | 'allowBackorder'>;

/** The product id an idempotency key stands for: SHA-256 of company, actor and key, shaped as a version 8 UUID. */
export function idempotentProductId(caller: SiteOpsCaller, idempotencyKey: string): string {
  const digest = createHash('sha256')
    .update(`lumitra-agent-product\u0000${caller.companyId}\u0000${caller.actor.kind}:${caller.actor.id}\u0000${idempotencyKey}`)
    .digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x80; // version 8 (RFC 9562, custom)
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // the RFC variant
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The fields of `input` that the product update sets, without the ones that are absent. */
function fieldsOf<T extends object>(input: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) if (v !== undefined) out[k] = v;
  return out as T;
}

/** The site gate of the file header: the product's main site must be the verified site. */
export async function productOfSite(scope: CatalogScope, productId: string, siteId: string): Promise<void> {
  const placement = await productPlacement(scope, productId);
  if (!placement || placement.deleted) throw notFound('product', productId);
  if (placement.siteId === siteId) return;
  if (placement.siteId === null && (await isProductOnSite(scope, productId, siteId))) {
    throw new CatalogOpsRefusal(
      'shared_catalogue',
      "this product is shared by every site of the company until the company's catalogue is assigned to its sites; a person changes it in the editor's Catalog",
      { productId },
    );
  }
  throw notFound('product', productId);
}

/** The audit row of a write that went through; a refusal writes none. */
/**
 * The live shop gate's check under the product's row lock (src/server/catalogOps/liveGate.ts): the product's sale
 * state must still be the one the gate read and the person was shown, and a change that passed only because the shop
 * was not live must find it still not live. None when the caller passed none.
 */
export function saleStateGuard(scope: CatalogScope, productId: string, siteId: string, check: LockCheck | undefined): ProductGuard | undefined {
  if (check === undefined) return undefined;
  return async (trx) => {
    const now = await productSaleState(trx, scope, productId);
    if (now.digest !== check.saleState) {
      throw new CatalogOpsRefusal(
        'product_changed',
        'the product changed (its status, prices or options) while this call was checked or approved; read it again and repeat the call',
        { productId },
      );
    }
    if (check.liveKeys !== undefined && (await shopTakesRealOrders({ ...scope, db: trx }, siteId, check.liveKeys))) {
      throw new CatalogOpsRefusal('shop_went_live', "the site's shop started taking real orders while this call was checked; repeat the call", { productId });
    }
  };
}

async function audited<T extends CatalogWriteValue & { wrote?: boolean }>(
  caller: SiteOpsCaller,
  result: CatalogOpsResult<T>,
  entry: Omit<CatalogAuditEntry, 'siteId' | 'productId'>,
): Promise<CatalogOpsResult<Omit<T, 'wrote'>>> {
  if (!result.ok) return result;
  const { wrote, ...value } = result.value;
  // `wrote: false`: the call booked nothing (a stock replay, a count already in stock), so it leaves no row.
  if (wrote !== false) await recordCatalogWrite(caller, { ...entry, siteId: value.siteId, productId: value.product.id });
  return { ok: true, value };
}

/** An insert refused by a unique index: the primary key, or a handle or SKU another call took, as mapped or as the database sent it. */
function isUniqueViolation(err: unknown): boolean {
  return sqlState(err) === '23505' || isCatalogError(err, 'DUPLICATE_HANDLE') || isCatalogError(err, 'DUPLICATE_SKU');
}

function written(siteId: string, product: ProductDetail): CatalogWriteValue {
  return { siteId, product: productView(product) };
}

// ---------- create ----------

/** Create a product in the site's catalogue, idempotently (see the file header). */
export async function createSiteProduct(
  caller: SiteOpsCaller,
  input: CreateSiteProductInput,
  deps: CatalogOpsDeps = {},
): Promise<CatalogOpsResult<CatalogWriteValue & { replayed: boolean }>> {
  const { siteId, idempotencyKey, title, kind, status, price, handle, ...rest } = input;
  const fields = fieldsOf(rest);
  const base: CreateProductInput = { title, ...(kind ? { kind } : {}), ...(status ? { status } : {}), ...(price !== undefined ? { price } : {}), ...(handle ? { handle } : {}) };
  // create_product writes its audit rows itself, each as soon as its write committed.
  return runOnSite(caller, siteId, 'editSite', deps, async ({ scope, siteId: site }) => {
    // Everything the update would refuse is refused before the product exists (decision 6).
    const hasFields = Object.keys(fields).length > 0;
    if (hasFields) checkProductUpdate(fields);
    const id = idempotentProductId(caller, idempotencyKey);

    const sameRequest = (found: NonNullable<Awaited<ReturnType<typeof productPlacement>>>) =>
      !found.deleted && found.siteId === site && found.title === title.trim() && found.kind === (kind ?? 'physical');
    const reused = () =>
      new CatalogOpsRefusal(
        'idempotency_key_reused',
        'this idempotency key already made a different product (another title, kind or site, or one since deleted); use a new key for a new product',
        { field: 'idempotencyKey', productId: id },
      );

    // Whether THIS call's insert made the row. Only the insert sits in the try: a read that fails after it is an
    // error of this call, never a replay.
    let madeHere = false;
    const existing = await productPlacement(scope, id);
    if (existing) {
      if (!sameRequest(existing)) throw reused();
    } else {
      try {
        await insertProduct(scope, base, { siteId: site, id });
        madeHere = true;
      } catch (err) {
        // A concurrent call with the same key won a unique index: answer its product as a replay.
        if (!isUniqueViolation(err)) throw err;
        const raced = await productPlacement(scope, id);
        if (!raced) throw err;
        if (!sameRequest(raced)) throw reused();
      }
    }
    const record = () => recordCatalogWrite(caller, { siteId: site, tool: 'create_product', productId: id });
    if (madeHere) {
      // Recorded as soon as the product exists, so a failure of the field step cannot leave it unaudited.
      await record();
      if (hasFields) await updateProduct(scope, id, fields);
    } else if (existing && hasFields) {
      // A repeat completes a create that failed between the product and its fields, and gets a row of its own when it
      // writes. (The call that lost a race above leaves the fields to the winner.)
      if (await updateProductIfUntouched(scope, id, fields)) await record();
    }
    return { siteId: site, product: productView(await getProduct(scope, id)), replayed: !madeHere };
  });
}

// ---------- update ----------

/** Change a product's fields or status (draft, published, archived). */
export async function updateSiteProduct(
  caller: SiteOpsCaller,
  input: UpdateSiteProductInput,
  deps: CatalogOpsDeps = {},
  /** What the live shop gate read (./liveGate.ts), checked again under the product's row lock. */
  lockCheck?: LockCheck,
): Promise<CatalogOpsResult<CatalogWriteValue>> {
  const { siteId, productId, ...rest } = input;
  const fields = fieldsOf(rest);
  const result = await runOnSite(caller, siteId, 'editSite', deps, async ({ scope, siteId: site }) => {
    checkProductUpdate(fields);
    await productOfSite(scope, productId, site);
    return written(site, await updateProduct(scope, productId, fields, saleStateGuard(scope, productId, site, lockCheck)));
  });
  return audited(caller, result, { tool: 'update_product' });
}

// ---------- options ----------

/**
 * The options with every id the agent left out filled in from the stored ones, matched by name without regard to
 * letter case (decision 7): a re-sent list keeps every variant's price, stock and SKU.
 */
export function withStoredIds(stored: ProductDetail['options'], wanted: AgentOptionInput[]): OptionInput[] {
  return wanted.map((option) => {
    const match = option.id
      ? stored.find((s) => s.id === option.id)
      : stored.find((s) => s.title.trim().toLowerCase() === option.title.trim().toLowerCase());
    const values = option.values.map((v) => {
      const value = typeof v === 'string' ? { value: v } : v;
      if (value.id || !match) return value;
      const known = match.values.find((s) => s.value.trim().toLowerCase() === value.value.trim().toLowerCase());
      return known ? { id: known.id, value: value.value } : value;
    });
    return { ...(option.id ? { id: option.id } : match ? { id: match.id } : {}), title: option.title, values };
  });
}

/** Replace the product's options (at most three) and so its variants; values named as before keep their variants. */
export async function setSiteProductOptions(
  caller: SiteOpsCaller,
  input: { siteId: string; productId: string; options: AgentOptionInput[] },
  deps: CatalogOpsDeps = {},
  lockCheck?: LockCheck,
): Promise<CatalogOpsResult<CatalogWriteValue>> {
  const result = await runOnSite(caller, input.siteId, 'editSite', deps, async ({ scope, siteId: site }) => {
    await productOfSite(scope, input.productId, site);
    const current = await getProduct(scope, input.productId);
    return written(
      site,
      await setOptions(scope, input.productId, withStoredIds(current.options, input.options), saleStateGuard(scope, input.productId, site, lockCheck)),
    );
  });
  return audited(caller, result, { tool: 'set_product_options' });
}

// ---------- one variant ----------

/** Change one variant: SKU, barcode, price and compare-at price in cents, stock tracking, backorder. */
export async function updateSiteVariant(
  caller: SiteOpsCaller,
  input: { siteId: string; productId: string; variantId: string } & AgentVariantInput,
  deps: CatalogOpsDeps = {},
  lockCheck?: LockCheck,
): Promise<CatalogOpsResult<CatalogWriteValue>> {
  const { siteId, productId, variantId, ...rest } = input;
  const fields: VariantInput = fieldsOf(rest);
  const result = await runOnSite(caller, siteId, 'editSite', deps, async ({ scope, siteId: site }) => {
    await productOfSite(scope, productId, site);
    return written(site, await updateVariant(scope, productId, variantId, fields, saleStateGuard(scope, productId, site, lockCheck)));
  });
  return audited(caller, result, { tool: 'update_variant', variantId });
}

// ---------- stock ----------

/**
 * The ledger request id of an agent's stock change (decision 5): the company, the actor and a hash of the caller's
 * key. Request ids are unique per organisation (one schema holds several companies), so the company in it keeps one
 * company's key from colliding with, or silently swallowing, another company's movement.
 */
export function stockRequestId(caller: SiteOpsCaller, idempotencyKey: string): string {
  const hash = createHash('sha256').update(idempotencyKey).digest('hex');
  return `agent:${caller.companyId}:${caller.actor.kind}-${caller.actor.id}:${hash}`;
}

/** Move a variant's stock by `delta` units, idempotently by the caller's key (a repeat books nothing again). */
export async function adjustSiteStock(
  caller: SiteOpsCaller,
  input: { siteId: string; productId: string; variantId: string; delta: number; idempotencyKey: string },
  deps: CatalogOpsDeps = {},
): Promise<CatalogOpsResult<CatalogWriteValue & { replayed: boolean }>> {
  const result = await runOnSite(caller, input.siteId, 'editSite', deps, async ({ scope, siteId: site }) => {
    await productOfSite(scope, input.productId, site);
    const moved = await adjustVariantStock(scope, input.productId, input.variantId, input.delta, stockRequestId(caller, input.idempotencyKey));
    return { siteId: site, product: productView(moved.product), replayed: moved.replayed, wrote: !moved.replayed };
  });
  return audited(caller, result, { tool: 'adjust_stock', variantId: input.variantId });
}

/** Set a variant's available stock to `available` units (declarative: a repeat changes nothing). */
export async function setSiteStock(
  caller: SiteOpsCaller,
  input: { siteId: string; productId: string; variantId: string; available: number },
  deps: CatalogOpsDeps = {},
): Promise<CatalogOpsResult<CatalogWriteValue>> {
  const result = await runOnSite(caller, input.siteId, 'editSite', deps, async ({ scope, siteId: site }) => {
    await productOfSite(scope, input.productId, site);
    const set = await setVariantStockChange(scope, input.productId, input.variantId, input.available);
    // A count already in stock books nothing, and so leaves no audit row.
    return { siteId: site, product: productView(set.product), wrote: set.booked };
  });
  return audited(caller, result, { tool: 'set_stock', variantId: input.variantId });
}

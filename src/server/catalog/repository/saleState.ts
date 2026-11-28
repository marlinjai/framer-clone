// src/server/catalog/repository/saleState.ts
//
// What a buyer of a product would get, as one digest: its status (draft, published, archived), every live variant's
// price and compare-at price, and its options with their values and the variant matrix. The agent tools' live shop
// confirmation (src/server/catalogOps/liveGate.ts) binds a person's approval to it, and the write checks it again under
// the product's row lock, so a price changed after the yes (or by a call racing it) cannot go live under that yes.
// Read with the transaction that holds the lock, or with the plain handle before it.

import { createHash } from 'node:crypto';

import type { ProductStatus } from '@/lib/catalog/types';

import { notFound } from '../errors';
import type { CatalogScope } from '../scope';
import { variantFigures, type Db } from './shared';

export interface SaleState {
  status: ProductStatus;
  variants: Array<{ id: string; sku: string | null; price: number | null; compareAt: number | null }>;
  digest: string;
}

export async function productSaleState(db: Db, scope: CatalogScope, productId: string): Promise<SaleState> {
  const t = scope.tenantId;
  const product = await db
    .selectFrom('product')
    .select(['status', 'archived_at'])
    .where('tenant_id', '=', t)
    .where('id', '=', productId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (!product) throw notFound('product', productId);
  const status: ProductStatus = product.archived_at !== null ? 'archived' : product.status === 'published' ? 'published' : 'draft';
  const rows = await db
    .selectFrom('product_variant')
    .select(['id', 'sku', 'manage_inventory'])
    .where('tenant_id', '=', t)
    .where('product_id', '=', productId)
    .where('deleted_at', 'is', null)
    .orderBy('id')
    .execute();
  const figures = await variantFigures(db, scope, rows);
  const variants = rows.map((v) => ({ id: v.id, sku: v.sku, price: figures.get(v.id)?.price ?? null, compareAt: figures.get(v.id)?.compareAt ?? null }));
  const options = await db
    .selectFrom('product_option as o')
    .innerJoin('product_option_value as v', (join) => join.onRef('v.option_id', '=', 'o.id').on('v.deleted_at', 'is', null))
    .select(['o.id as optionId', 'o.title', 'v.id as valueId', 'v.value'])
    .where('o.tenant_id', '=', t)
    .where('o.product_id', '=', productId)
    .where('o.deleted_at', 'is', null)
    .orderBy('o.id')
    .orderBy('v.id')
    .execute();
  const matrix = rows.length
    ? await db
        .selectFrom('product_variant_option')
        .select(['variant_id', 'option_value_id'])
        .where('tenant_id', '=', t)
        .where(
          'variant_id',
          'in',
          rows.map((v) => v.id),
        )
        .orderBy('variant_id')
        .orderBy('option_value_id')
        .execute()
    : [];
  const digest = createHash('sha256')
    .update(JSON.stringify({ status, variants: variants.map((v) => [v.id, v.price, v.compareAt]), options: options.map((o) => [o.optionId, o.title, o.valueId, o.value]), matrix: matrix.map((m) => [m.variant_id, m.option_value_id]) }))
    .digest('hex');
  return { status, variants, digest };
}

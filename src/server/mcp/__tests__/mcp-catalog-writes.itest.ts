// src/server/mcp/__tests__/mcp-catalog-writes.itest.ts
//
// The catalogue write tools of the MCP endpoint (plan docs/plans/2026-11-27-agent-catalogue-tools.md, slices 3a and 3b)
// against a REAL Postgres, through the REAL route (src/app/api/mcp/route.ts), the REAL key verification and two
// REAL provisioned shop schemas, written as the low-privilege commerce role. The outside services are mocked as in
// mcp-catalog.itest.ts, whose setup this file follows.
//
// Proven here:
//   - forward: create_product with its fields lands in the named site's catalogue (and only there), as a draft,
//     audited; set_product_options makes the variants, update_variant prices them, a re-sent option list named
//     without ids keeps a kept value's variant (id and price), update_product publishes and archives;
//   - idempotency: the same create again answers the same product (replayed, nothing doubles, no second audit
//     row), the same key with another title is refused (idempotency_key_reused) and writes nothing, and a late
//     retry never undoes an edit made since the create;
//   - a branch id creates in its main site's catalogue;
//   - the site gate: a product of another site of the same company is not_found, a product shared by every site of
//     a company not yet assigned is shared_catalogue, a company item of an assigned company is not_found;
//   - stock (3b): set_stock and adjust_stock book through the ledger (one movement each, the company in the
//     request id); the same adjust again books nothing (replayed), the same key with another delta is refused,
//     two companies of one tenant group with the same key string each get their own movement, an untracked
//     variant and a change below zero are refused, and nothing is booked on a refusal;
//   - live shop (Marlin, 2026-11-28): on live Stripe keys, a company whose Stripe account takes charges, or whose
//     site has a paid Stripe order, is asked first: publishing a product (create or update), changing a published
//     product's price, and options on a published product answer approvalRequired and write nothing; the person's
//     approval of exactly that change lets the repeat through; an approval of another change does not; pre-launch,
//     on test keys, with a paid demo order only, and for drafts and stock nothing is asked;
//   - refusals write nothing (product rows and audit rows counted): another company of the same tenant group,
//     a company of another tenant group, a key whose company role is member.
// All data is synthetic. Runs only under `pnpm test:integration` (Docker Postgres).

import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';

const fakeCredential = (prefix: string) => `${prefix}_${randomBytes(16).toString('hex')}`;
const fakeKey = () => fakeCredential(['sk', 'live'].join('_'));

const state = vi.hoisted(() => ({
  /** company id -> its tenant groups and workspaces (the OpenFGA structure read). */
  structure: {} as Record<string, { groupIds: string[]; workspaceIds: string[] }>,
  /** presented key -> what auth-brain answers for it. */
  keys: {} as Record<string, unknown>,
  /** tenant group -> its commerce_app handle. */
  dbs: {} as Record<string, unknown>,
}));

vi.mock('@/lib/auth-brain-machine', () => ({
  machineAuthBrainClient: { verifyApiKey: vi.fn(async (key: string) => state.keys[key] ?? null) },
}));
vi.mock('@/lib/openfgaRead', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/openfgaRead')>();
  return { ...actual, readCompanyStructure: vi.fn(async (tenant: string) => state.structure[tenant] ?? { groupIds: [], workspaceIds: [] }) };
});
vi.mock('@/lib/auth-brain', () => ({
  authBrainClient: { verifySession: vi.fn(async () => null), can: vi.fn(async () => true), verifyApiKey: vi.fn(), getCurrentUser: vi.fn() },
}));
vi.mock('next/cache', () => ({ unstable_cache: vi.fn(), revalidateTag: vi.fn() }));
vi.mock('@/server/sites/companyCommerce', () => ({ ensureCompanyCommerce: vi.fn(async () => ({ ok: true })) }));
vi.mock('@/server/commerce/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/commerce/db')>()),
  commerceTenantDbChecked: async (tgId: string) => {
    const db = state.dbs[tgId];
    if (!db) throw Object.assign(new Error(`synthetic: no shop schema for ${tgId}`), { notProvisioned: true });
    return db;
  },
  isCommerceTenantNotProvisioned: (err: unknown) => Boolean((err as { notProvisioned?: boolean }).notProvisioned),
}));

import { getPrismaClient } from '@/server/db';
import { clearKeyCache } from '@/lib/auth-machine';
import { POST } from '@/app/api/mcp/route';
import { newTenantId, openBooksEnv, provisionAnotherGroup, type BooksEnv } from '@/server/books/__tests__/booksFixtures';
import { createProduct, updateProduct, updateProductIfUntouched } from '@/server/catalog/repository/products';
import { idempotentProductId, saleStateGuard } from '@/server/catalogOps/writes';
import { productSaleState } from '@/server/catalog/repository/saleState';
import { updateVariant } from '@/server/catalog/repository/variants';
import { catalogScope } from '@/server/catalog/scope';
import { toJsonb } from '@/server/books/snapshots';
import { getApprovalStore } from '@/server/mcp/approvals';
import { getSiteBranchRepository } from '@/server/sites/branches/repository';

let prisma: PrismaClient;
let env: BooksEnv;
let groupOne: string;
let groupTwo: string;
let otherDb: BooksEnv['appDb'];
let otherOwnerDb: BooksEnv['ownerDb'];
const provisionAnotherGroupDb = async () => otherOwnerDb;
let nextId = 1;

const COMPANY_A = newTenantId();
const COMPANY_B = newTenantId(); // same tenant group as A
const COMPANY_C = newTenantId(); // its own tenant group, catalogue assigned to its sites
const KEY_A = fakeKey();
const KEY_B = fakeKey();
const KEY_C = fakeKey();
const KEY_MEMBER = fakeKey();
const tag = randomBytes(3).toString('hex');
const WS = { a: `mcpcw_ws_a_${tag}`, b: `mcpcw_ws_b_${tag}`, c: `mcpcw_ws_c_${tag}` };

function verified(tenant: string, keyId: string, role: string) {
  return {
    principal: { type: 'service_account', id: `sa-${keyId}`, scope: { type: 'tenant', id: tenant, slug: `slug-${keyId}`, app_grants: ['sites'] }, role },
    key: { id: keyId, name: 'catalogue agent', expires_at: null },
    effective_roles: { tenant_groups: [], tenants: [{ id: tenant, role, source: 'direct' }], workspaces: [] },
  };
}

function post(key: string, body: unknown): Request {
  return new Request('https://app.lumitra.co/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
}

type Result = { isError: boolean; structuredContent: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any

async function tool(key: string, name: string, args: Record<string, unknown>): Promise<Result> {
  const res = await POST(post(key, { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } }));
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: Result }).result;
}

async function ok(key: string, name: string, args: Record<string, unknown>) {
  const result = await tool(key, name, args);
  if (result.isError) throw new Error(`${name} failed: ${JSON.stringify(result.structuredContent)}`);
  return result.structuredContent;
}

async function refusal(key: string, name: string, args: Record<string, unknown>) {
  const result = await tool(key, name, args);
  expect(result.isError).toBe(true);
  return result.structuredContent.error as { code: string; message: string };
}

/** Every product row of a company (any status, deleted included) with the fields a write could change. */
async function productRows(db: BooksEnv['appDb'], company: string) {
  return db
    .selectFrom('product')
    .select(['id', 'title', 'status', 'site_id', 'archived_at', 'updated_at'])
    .where('tenant_id', '=', company)
    .orderBy('id')
    .execute();
}

const auditCount = (companyId: string) => prisma.catalogOperationAudit.count({ where: { companyId } });

let shopSite: string;
let popupSite: string;
let branchSite: string;
let siteOfB: string;
let siteOfC: string;
let shared: string;

beforeAll(async () => {
  prisma = getPrismaClient();
  vi.stubEnv('PUBLIC_SITE_BASE_HOST', 'sites.itest');
  env = await openBooksEnv('mcp-catalog-writes');
  groupOne = env.tgId;
  const other = await provisionAnotherGroup(env, 'mcp-catalog-writes-2');
  groupTwo = other.tgId;
  otherDb = other.appDb;
  otherOwnerDb = other.ownerDb;
  state.dbs[groupOne] = env.appDb;
  state.dbs[groupTwo] = other.appDb;
  state.structure[COMPANY_A] = { groupIds: [groupOne], workspaceIds: [WS.a] };
  state.structure[COMPANY_B] = { groupIds: [groupOne], workspaceIds: [WS.b] };
  state.structure[COMPANY_C] = { groupIds: [groupTwo], workspaceIds: [WS.c] };
  state.keys[KEY_A] = verified(COMPANY_A, 'catw-key-a', 'admin');
  state.keys[KEY_B] = verified(COMPANY_B, 'catw-key-b', 'admin');
  state.keys[KEY_C] = verified(COMPANY_C, 'catw-key-c', 'admin');
  state.keys[KEY_MEMBER] = verified(COMPANY_A, 'catw-key-member', 'member');

  shopSite = String((await ok(KEY_A, 'create_site', { name: 'Shop' })).siteId);
  popupSite = String((await ok(KEY_A, 'create_site', { name: 'Pop-up' })).siteId);
  siteOfB = String((await ok(KEY_B, 'create_site', { name: 'B shop' })).siteId);
  siteOfC = String((await ok(KEY_C, 'create_site', { name: 'C shop' })).siteId);
  const main = await prisma.site.findUniqueOrThrow({ where: { id: shopSite }, select: { workspaceId: true, tenantGroupId: true } });
  branchSite = (
    await getSiteBranchRepository().createBranch({ workspaceId: main.workspaceId, tenantGroupId: main.tenantGroupId }, shopSite, {
      name: 'Try',
      actor: { kind: 'key', id: 'catw-key-a' },
    })
  ).branch.branchId;

  // Company A is not assigned yet: a product without a site is on every one of its sites.
  shared = (await createProduct(catalogScope(env.appDb, groupOne, COMPANY_A), { title: 'Old shared ring', price: 3000 })).id;
  // Company C is assigned: a product without a site is a company item, offered to the Books only.
  await other.ownerDb.insertInto('catalogue_per_site').values({ tenant_id: COMPANY_C, report: toJsonb({ sites: [] }) }).execute();
}, 180_000);

beforeEach(() => clearKeyCache());

afterAll(async () => {
  for (const group of [groupOne, groupTwo].filter(Boolean)) {
    await prisma.catalogOperationAudit.deleteMany({ where: { tenantGroupId: group } });
    await prisma.siteOperationAudit.deleteMany({ where: { tenantGroupId: group } });
    await prisma.siteBranch.deleteMany({ where: { tenantGroupId: group } });
    await prisma.siteDomain.deleteMany({ where: { tenantGroupId: group } });
    await prisma.site.deleteMany({ where: { tenantGroupId: group, branchOfSiteId: { not: null } } });
    await prisma.site.deleteMany({ where: { tenantGroupId: group } });
  }
  vi.unstubAllEnvs();
  await env?.close();
  await prisma.$disconnect();
});

/** A product of the shop site made through the tool, for one test alone (its own idempotency key). */
async function shopRing(idempotencyKey: string, extra: Record<string, unknown> = {}) {
  return (await ok(KEY_A, 'create_product', { siteId: shopSite, idempotencyKey, title: 'Silver Ring', price: 4900, ...extra })).product.id as string;
}

describe('catalogue write tools through the MCP endpoint', () => {
  it('creates a product in the named site only, as a draft with its fields, audited', async () => {
    const before = await auditCount(COMPANY_A);
    const made = await ok(KEY_A, 'create_product', {
      siteId: shopSite,
      idempotencyKey: 'ring-0001',
      title: 'Silver Ring',
      price: 4900,
      productType: 'Rings',
      description: 'Sterling silver.',
      tags: ['silver', 'ring'],
      taxClass: 'standard',
      seoTitle: 'Silver Ring',
    });
    const ring = made.product.id as string;
    expect(made).toMatchObject({ siteId: shopSite, replayed: false });
    expect(made.product).toMatchObject({ title: 'Silver Ring', status: 'draft', kind: 'physical', siteId: shopSite, productType: 'Rings', description: 'Sterling silver.', tags: ['silver', 'ring'], seoTitle: 'Silver Ring' });
    expect(made.product.variants).toHaveLength(1);
    expect(made.product.variants[0]).toMatchObject({ price: 4900, manageInventory: true });
    expect(made.product).not.toHaveProperty('hiddenSiteIds');
    expect(await auditCount(COMPANY_A)).toBe(before + 1);
    const row = await prisma.catalogOperationAudit.findFirstOrThrow({ where: { companyId: COMPANY_A, productId: ring } });
    expect(row).toMatchObject({ siteId: shopSite, workspaceId: WS.a, tenantGroupId: groupOne, actorKind: 'key', actorId: 'catw-key-a', tool: 'create_product', variantId: null });

    // In the shop site's catalogue, not in the pop-up's.
    expect((await ok(KEY_A, 'list_products', { siteId: shopSite })).items.map((p: { id: string }) => p.id)).toContain(ring);
    expect((await ok(KEY_A, 'list_products', { siteId: popupSite })).items.map((p: { id: string }) => p.id)).not.toContain(ring);
    expect(await refusal(KEY_A, 'get_product', { siteId: popupSite, productId: ring })).toMatchObject({ code: 'not_found' });
  });

  it('the same create again answers the same product and doubles nothing; the same key with another title is refused', async () => {
    const ring = await shopRing('retry-0001', { description: 'Sterling silver.', tags: ['silver', 'ring'] });
    const rows = await productRows(env.appDb, COMPANY_A);
    const audits = await auditCount(COMPANY_A);
    const again = await ok(KEY_A, 'create_product', { siteId: shopSite, idempotencyKey: 'retry-0001', title: 'Silver Ring', price: 4900 });
    expect(again).toMatchObject({ replayed: true, product: { id: ring } });
    expect(await productRows(env.appDb, COMPANY_A)).toEqual(rows);
    expect(await auditCount(COMPANY_A)).toBe(audits);

    const reused = await refusal(KEY_A, 'create_product', { siteId: shopSite, idempotencyKey: 'retry-0001', title: 'Gold Ring' });
    expect(reused).toMatchObject({ code: 'idempotency_key_reused', field: 'idempotencyKey' });
    // On another site, the same key is a different request too.
    expect(await refusal(KEY_A, 'create_product', { siteId: popupSite, idempotencyKey: 'retry-0001', title: 'Silver Ring' })).toMatchObject({ code: 'idempotency_key_reused' });
    expect(await productRows(env.appDb, COMPANY_A)).toEqual(rows);
    expect(await auditCount(COMPANY_A)).toBe(audits);

    // The owner edits the product; a late retry of the create (its fields included) answers it and undoes nothing.
    await ok(KEY_A, 'update_product', { siteId: shopSite, productId: ring, description: 'Owner text.' });
    const late = await ok(KEY_A, 'create_product', { siteId: shopSite, idempotencyKey: 'retry-0001', title: 'Silver Ring', description: 'Sterling silver.', tags: ['silver'] });
    expect(late).toMatchObject({ replayed: true, product: { id: ring, description: 'Owner text.', tags: ['silver', 'ring'] } });
    expect(await auditCount(COMPANY_A)).toBe(audits + 1); // the owner's update only
  });

  it('a repeat completes a create that stopped before its fields, once, and never writes over a later change', async () => {
    const scope = catalogScope(env.appDb, groupOne, COMPANY_A);
    const key = 'stopped-0001';
    const id = idempotentProductId({ companyId: COMPANY_A, actor: { kind: 'key', id: 'catw-key-a' } } as Parameters<typeof idempotentProductId>[0], key);
    // The product exists, its fields were never written and no audit row either.
    await createProduct(scope, { title: 'Stopped ring' }, { siteId: shopSite, id });
    const audits = await auditCount(COMPANY_A);
    const call = { siteId: shopSite, idempotencyKey: key, title: 'Stopped ring', description: 'Completed.' };
    expect(await ok(KEY_A, 'create_product', call)).toMatchObject({ replayed: true, product: { id, description: 'Completed.' } });
    expect(await auditCount(COMPANY_A)).toBe(audits + 1);

    // The locked check itself: it writes an untouched product and leaves a changed one as it is.
    const other = (await createProduct(scope, { title: 'Edited ring' }, { siteId: shopSite })).id;
    await new Promise((done) => setTimeout(done, 5)); // updated_at has to move past created_at
    await updateProduct(scope, other, { description: 'Owner text.' });
    const rows = await productRows(env.appDb, COMPANY_A);
    expect(await updateProductIfUntouched(scope, other, { description: 'Late retry.' })).toBe(false);
    expect(await productRows(env.appDb, COMPANY_A)).toEqual(rows);
    const fresh = (await createProduct(scope, { title: 'Fresh ring' }, { siteId: shopSite })).id;
    expect(await updateProductIfUntouched(scope, fresh, { description: 'First text.' })).toBe(true);
  });

  it('options make the variants, update_variant prices them, and a re-sent list by name keeps a kept value\'s variant', async () => {
    const ring = await shopRing('options-0001');
    const sized = await ok(KEY_A, 'set_product_options', { siteId: shopSite, productId: ring, options: [{ title: 'Size', values: ['52', '54'] }] });
    expect(sized.product.variants).toHaveLength(2);
    const sizeOption = sized.product.options[0];
    const valueId = (v: string) => sizeOption.values.find((x: { value: string }) => x.value === v).id;
    const variantOf = (product: { variants: Array<{ id: string; values: Array<{ valueId: string }> }> }, id: string) =>
      product.variants.find((x) => x.values.some((val) => val.valueId === id));
    const v54 = variantOf(sized.product, valueId('54'))!;
    const priced = await ok(KEY_A, 'update_variant', { siteId: shopSite, productId: ring, variantId: v54.id, price: 5400, compareAt: 5900, sku: `RING-54-${tag}` });
    expect(variantOf(priced.product, valueId('54'))).toMatchObject({ price: 5400, compareAt: 5900, sku: `RING-54-${tag}` });
    const audit = await prisma.catalogOperationAudit.findFirstOrThrow({ where: { companyId: COMPANY_A, productId: ring, tool: 'update_variant' } });
    expect(audit.variantId).toBe(v54.id);

    // The agent sends names only, in another letter case: 54 keeps its variant, 52 goes, 56 is new.
    const resent = await ok(KEY_A, 'set_product_options', { siteId: shopSite, productId: ring, options: [{ title: 'size', values: ['54', '56'] }] });
    expect(resent.product.options[0].id).toBe(sizeOption.id);
    expect(resent.product.variants).toHaveLength(2);
    expect(resent.product.variants.find((x: { id: string }) => x.id === v54.id)).toMatchObject({ price: 5400, sku: `RING-54-${tag}` });
  });

  it('update_product publishes and archives; a refused field (invalid_input) or no field (invalid_request) changes nothing', async () => {
    const ring = await shopRing('status-0001');
    expect((await ok(KEY_A, 'update_product', { siteId: shopSite, productId: ring, status: 'published' })).product.status).toBe('published');
    expect((await ok(KEY_A, 'update_product', { siteId: shopSite, productId: ring, status: 'archived' })).product.status).toBe('archived');
    expect((await ok(KEY_A, 'update_product', { siteId: shopSite, productId: ring, status: 'published' })).product.status).toBe('published');
    const rows = await productRows(env.appDb, COMPANY_A);
    expect(await refusal(KEY_A, 'update_product', { siteId: shopSite, productId: ring, handle: 'Not A Handle!' })).toMatchObject({ code: 'invalid_input' });
    expect(await refusal(KEY_A, 'update_product', { siteId: shopSite, productId: ring })).toMatchObject({ code: 'invalid_request' });
    expect(await productRows(env.appDb, COMPANY_A)).toEqual(rows);
  });

  it('a branch id creates in the catalogue of its main site', async () => {
    const made = await ok(KEY_A, 'create_product', { siteId: branchSite, idempotencyKey: 'via-branch-1', title: 'Ring sizing', kind: 'service', price: 1500 });
    expect(made).toMatchObject({ siteId: shopSite, product: { siteId: shopSite, kind: 'service' } });
    expect(made.product.variants[0]).toMatchObject({ manageInventory: false, price: 1500 });
  });

  it('the site gate: another site of the company is not_found, a shared product is shared_catalogue, nothing is written', async () => {
    const popupItem = (await ok(KEY_A, 'create_product', { siteId: popupSite, idempotencyKey: 'popup-0001', title: 'Pop-up tote' })).product.id;
    const rows = await productRows(env.appDb, COMPANY_A);
    const audits = await auditCount(COMPANY_A);
    expect(await refusal(KEY_A, 'update_product', { siteId: shopSite, productId: popupItem, title: 'Moved' })).toMatchObject({ code: 'not_found' });
    expect(await refusal(KEY_A, 'set_product_options', { siteId: shopSite, productId: popupItem, options: [] })).toMatchObject({ code: 'not_found' });
    const popupVariant = (await ok(KEY_A, 'get_product', { siteId: popupSite, productId: popupItem })).product.variants[0].id;
    expect(await refusal(KEY_A, 'update_variant', { siteId: shopSite, productId: popupItem, variantId: popupVariant, price: 1 })).toMatchObject({ code: 'not_found' });
    // Shown on every site of company A (not yet assigned), so no single site may change it.
    expect((await ok(KEY_A, 'get_product', { siteId: shopSite, productId: shared })).product.title).toBe('Old shared ring');
    expect(await refusal(KEY_A, 'update_product', { siteId: shopSite, productId: shared, title: 'Changed' })).toMatchObject({ code: 'shared_catalogue' });
    expect(await refusal(KEY_A, 'update_product', { siteId: shopSite, productId: 'no-such-product', title: 'x' })).toMatchObject({ code: 'not_found' });
    expect(await productRows(env.appDb, COMPANY_A)).toEqual(rows);
    expect(await auditCount(COMPANY_A)).toBe(audits);
  });

  it('a company item of an assigned company is not_found on its site; a product made there is the site\'s', async () => {
    const item = (await createProduct(catalogScope(otherDb, groupTwo, COMPANY_C), { title: 'Consulting hour', kind: 'service' })).id;
    expect(await refusal(KEY_C, 'update_product', { siteId: siteOfC, productId: item, title: 'x' })).toMatchObject({ code: 'not_found' });
    const made = await ok(KEY_C, 'create_product', { siteId: siteOfC, idempotencyKey: 'c-shop-0001', title: 'C Earrings', price: 2500 });
    expect(made.product.siteId).toBe(siteOfC);
    expect((await ok(KEY_C, 'update_product', { siteId: siteOfC, productId: made.product.id, status: 'published' })).product.status).toBe('published');
  });

  it('stock: set and adjust book through the ledger, a repeat books nothing, a reused key or a change below zero is refused', async () => {
    const ring = await shopRing('stock-0001');
    const variant = (await ok(KEY_A, 'get_product', { siteId: shopSite, productId: ring })).product.variants[0];
    const movements = () =>
      env.appDb
        .selectFrom('stock_movement')
        .select(['quantity', 'request_id', 'ref_id'])
        .where('ref_id', '=', variant.id)
        .orderBy('created_at')
        .execute();
    const stockOf = (p: { variants: Array<{ id: string; stock: number | null }> }) => p.variants.find((v) => v.id === variant.id)?.stock;

    expect(stockOf((await ok(KEY_A, 'set_stock', { siteId: shopSite, productId: ring, variantId: variant.id, available: 5 })).product)).toBe(5);
    const audits = await auditCount(COMPANY_A);
    // Setting the count it already has books nothing and leaves no audit row.
    expect(stockOf((await ok(KEY_A, 'set_stock', { siteId: shopSite, productId: ring, variantId: variant.id, available: 5 })).product)).toBe(5);
    expect(await auditCount(COMPANY_A)).toBe(audits);
    const delivery = await ok(KEY_A, 'adjust_stock', { siteId: shopSite, productId: ring, variantId: variant.id, delta: 3, idempotencyKey: 'delivery-0017' });
    expect(delivery).toMatchObject({ replayed: false });
    expect(stockOf(delivery.product)).toBe(8);
    expect(await auditCount(COMPANY_A)).toBe(audits + 1);
    const booked = await movements();
    expect(booked.map((m) => Number(m.quantity))).toEqual([5, 3]);
    expect(booked[1].request_id).toMatch(new RegExp(`^agent:${COMPANY_A}:key-catw-key-a:[0-9a-f]{64}$`));

    // The same call again books nothing; the same key with another delta is refused and books nothing.
    const again = await ok(KEY_A, 'adjust_stock', { siteId: shopSite, productId: ring, variantId: variant.id, delta: 3, idempotencyKey: 'delivery-0017' });
    expect(again).toMatchObject({ replayed: true });
    expect(stockOf(again.product)).toBe(8);
    expect(await refusal(KEY_A, 'adjust_stock', { siteId: shopSite, productId: ring, variantId: variant.id, delta: -1, idempotencyKey: 'delivery-0017' })).toMatchObject({
      code: 'idempotency_key_reused',
    });
    expect(await refusal(KEY_A, 'adjust_stock', { siteId: shopSite, productId: ring, variantId: variant.id, delta: -9, idempotencyKey: 'breakage-0001' })).toMatchObject({
      code: 'invalid_input',
    });
    expect(await refusal(KEY_A, 'adjust_stock', { siteId: shopSite, productId: ring, variantId: variant.id, delta: 0, idempotencyKey: 'nothing-0001' })).toMatchObject({
      code: 'invalid_input',
    });
    expect((await movements()).length).toBe(2);
    expect(await auditCount(COMPANY_A)).toBe(audits + 1);
    // A retry after tracking was turned off still reports the change it booked.
    await ok(KEY_A, 'update_variant', { siteId: shopSite, productId: ring, variantId: variant.id, manageInventory: false });
    expect(await ok(KEY_A, 'adjust_stock', { siteId: shopSite, productId: ring, variantId: variant.id, delta: 3, idempotencyKey: 'delivery-0017' })).toMatchObject({ replayed: true });
    await ok(KEY_A, 'update_variant', { siteId: shopSite, productId: ring, variantId: variant.id, manageInventory: true });
    expect((await movements()).length).toBe(2);

    // An untracked variant (a service) has no stock to move.
    const service = (await ok(KEY_A, 'list_products', { siteId: shopSite, q: 'sizing' })).items[0];
    const serviceVariant = (await ok(KEY_A, 'get_product', { siteId: shopSite, productId: service.id })).product.variants[0].id;
    expect(await refusal(KEY_A, 'adjust_stock', { siteId: shopSite, productId: service.id, variantId: serviceVariant, delta: 1, idempotencyKey: 'service-0001' })).toMatchObject({
      code: 'stock_not_tracked',
    });
    // Another site's gate holds for stock too.
    expect(await refusal(KEY_A, 'set_stock', { siteId: popupSite, productId: ring, variantId: variant.id, available: 1 })).toMatchObject({ code: 'not_found' });

    // Company B (same schema, so the same ledger table) uses the same key string on its own product: its own movement.
    const bProduct = (await ok(KEY_B, 'create_product', { siteId: siteOfB, idempotencyKey: 'b-bangle-01', title: 'B Bangle', price: 900 })).product;
    const bVariant = bProduct.variants[0];
    const bMoved = await ok(KEY_B, 'adjust_stock', { siteId: siteOfB, productId: bProduct.id, variantId: bVariant.id, delta: 4, idempotencyKey: 'delivery-0017' });
    expect(bMoved).toMatchObject({ replayed: false });
    expect(bMoved.product.variants[0].stock).toBe(4);
    expect(stockOf((await ok(KEY_A, 'get_product', { siteId: shopSite, productId: ring })).product)).toBe(8);
  });

  it('live shop: real orders mean a person approves publishing and live price changes, and nothing is written before', async () => {
    const credential = (...parts: string[]) => `${parts.join('_')}_${randomBytes(12).toString('hex')}`;
    const liveKeys = () => {
      vi.stubEnv('STRIPE_SECRET_KEY', credential('sk', 'live'));
      vi.stubEnv('STRIPE_WEBHOOK_SECRET', credential('whsec'));
      vi.stubEnv('STRIPE_CONNECT_CLIENT_ID', credential('ca'));
    };
    const cProducts = () => productRows(otherDb, COMPANY_C);
    liveKeys();

    // Pre-launch (no Stripe account, no paid order): publishing needs no yes.
    const early = await ok(KEY_C, 'create_product', { siteId: siteOfC, idempotencyKey: 'c-live-0001', title: 'C Necklace', price: 6000, status: 'published' });
    expect(early).toMatchObject({ product: { status: 'published' } });

    // Real payments switched on: the company's Stripe account takes charges.
    await (await provisionAnotherGroupDb()).insertInto('payment_account')
      .values({ tenant_id: COMPANY_C, provider: 'stripe', account_id: `acct_${randomBytes(6).toString('hex')}`, charges_enabled: true, details_submitted: true, updated_at: new Date() })
      .execute();
    const before = await cProducts();
    const asked = await ok(KEY_C, 'create_product', { siteId: siteOfC, idempotencyKey: 'c-live-0002', title: 'C Brooch', price: 4000, status: 'published' });
    expect(asked).toMatchObject({ approvalRequired: true });
    expect(asked.summary).toContain('"C Brooch"');
    expect(asked.summary).toContain('40.00 EUR');
    expect(asked.approvalUrl).toContain(`/projects/${siteOfC}/confirm/`);
    expect(await cProducts()).toEqual(before);
    // A draft needs no yes.
    const draft = await ok(KEY_C, 'create_product', { siteId: siteOfC, idempotencyKey: 'c-live-0003', title: 'C Draft ring', price: 1000 });
    expect(draft.product.status).toBe('draft');
    expect((await ok(KEY_C, 'update_variant', { siteId: siteOfC, productId: draft.product.id, variantId: draft.product.variants[0].id, price: 1200 })).product.variants[0].price).toBe(1200);

    // The person approves exactly that create; the repeat with approvalId goes through.
    expect(getApprovalStore().decide(asked.approvalId, 'person-c', 'approve').kind).toBe('decided');
    const made = await ok(KEY_C, 'create_product', {
      siteId: siteOfC, idempotencyKey: 'c-live-0002', title: 'C Brooch', price: 4000, status: 'published', approvalId: asked.approvalId,
    });
    expect(made.product).toMatchObject({ title: 'C Brooch', status: 'published' });

    // The yes is for the prices it was shown: a price changed on the draft after the yes makes the approval fit no
    // longer, and the publish is asked again (with the new price in the summary).
    const pin = await ok(KEY_C, 'create_product', { siteId: siteOfC, idempotencyKey: 'c-live-0004', title: 'C Pin', price: 3000 });
    const pinVariant = pin.product.variants[0].id;
    const publishPin = await ok(KEY_C, 'update_product', { siteId: siteOfC, productId: pin.product.id, status: 'published' });
    expect(publishPin).toMatchObject({ approvalRequired: true });
    expect(publishPin.summary).toContain('30.00 EUR');
    getApprovalStore().decide(publishPin.approvalId, 'person-c', 'approve');
    expect((await ok(KEY_C, 'update_variant', { siteId: siteOfC, productId: pin.product.id, variantId: pinVariant, price: 1 })).product.variants[0].price).toBe(1);
    const again = await ok(KEY_C, 'update_product', { siteId: siteOfC, productId: pin.product.id, status: 'published', approvalId: publishPin.approvalId });
    expect(again).toMatchObject({ approvalRequired: true });
    expect(again.summary).toContain('0.01 EUR');
    expect((await ok(KEY_C, 'get_product', { siteId: siteOfC, productId: pin.product.id })).product.status).toBe('draft');
    // A write checked against a sale state that changed meanwhile (a call racing it) is refused under the lock.
    const scopeC = catalogScope(otherDb, groupTwo, COMPANY_C);
    const seen = await productSaleState(scopeC.db, scopeC, pin.product.id);
    await updateVariant(scopeC, pin.product.id, pinVariant, { price: 2 });
    await expect(updateVariant(scopeC, pin.product.id, pinVariant, { price: 3 }, saleStateGuard(scopeC, pin.product.id, siteOfC, { saleState: seen.digest }))).rejects.toMatchObject({
      code: 'product_changed',
    });
    expect((await productSaleState(scopeC.db, scopeC, pin.product.id)).variants[0].price).toBe(2);
    // A change that passed because the shop was not live is refused if it went live before the write.
    const fresh = await productSaleState(scopeC.db, scopeC, pin.product.id);
    await expect(updateVariant(scopeC, pin.product.id, pinVariant, { price: 3 }, saleStateGuard(scopeC, pin.product.id, siteOfC, { saleState: fresh.digest, liveKeys: true }))).rejects.toMatchObject({
      code: 'shop_went_live',
    });
    // A text edit is not checked against the sale state: a price moved meanwhile does not refuse it.
    expect((await ok(KEY_C, 'update_product', { siteId: siteOfC, productId: pin.product.id, description: 'Enamel.' })).product.description).toBe('Enamel.');

    // A live price change is asked; an approval of 4500 does not carry 4600.
    const necklace = early.product;
    const priceAsked = await ok(KEY_C, 'update_variant', { siteId: siteOfC, productId: necklace.id, variantId: necklace.variants[0].id, price: 4500 });
    expect(priceAsked).toMatchObject({ approvalRequired: true });
    expect(priceAsked.summary).toContain('from 60.00 EUR to 45.00 EUR');
    getApprovalStore().decide(priceAsked.approvalId, 'person-c', 'approve');
    const other = await ok(KEY_C, 'update_variant', { siteId: siteOfC, productId: necklace.id, variantId: necklace.variants[0].id, price: 4600, approvalId: priceAsked.approvalId });
    expect(other).toMatchObject({ approvalRequired: true });
    expect(other.approvalId).not.toBe(priceAsked.approvalId);
    expect((await ok(KEY_C, 'get_product', { siteId: siteOfC, productId: necklace.id })).product.variants[0].price).toBe(6000);
    const priced = await ok(KEY_C, 'update_variant', { siteId: siteOfC, productId: necklace.id, variantId: necklace.variants[0].id, price: 4500, approvalId: priceAsked.approvalId });
    expect(priced.product.variants[0].price).toBe(4500);
    // Options on a published product are asked; stock, texts and archiving are not.
    expect(await ok(KEY_C, 'set_product_options', { siteId: siteOfC, productId: necklace.id, options: [{ title: 'Length', values: ['40', '45'] }] })).toMatchObject({ approvalRequired: true });
    expect((await ok(KEY_C, 'update_product', { siteId: siteOfC, productId: necklace.id, description: 'Gold.' })).product.description).toBe('Gold.');
    expect((await ok(KEY_C, 'set_stock', { siteId: siteOfC, productId: necklace.id, variantId: necklace.variants[0].id, available: 2 })).product.variants[0].stock).toBe(2);
    expect((await ok(KEY_C, 'update_product', { siteId: siteOfC, productId: necklace.id, status: 'archived' })).product.status).toBe('archived');
    // Bringing it back on sale is publishing again.
    expect(await ok(KEY_C, 'update_product', { siteId: siteOfC, productId: necklace.id, status: 'published' })).toMatchObject({ approvalRequired: true });

    // On Stripe's test keys no real money moves: nothing is asked.
    vi.stubEnv('STRIPE_SECRET_KEY', credential('sk', 'test'));
    expect((await ok(KEY_C, 'update_product', { siteId: siteOfC, productId: necklace.id, status: 'published' })).product.status).toBe('published');
    liveKeys();

    // Account switched off: a paid DEMO order does not count, a paid Stripe order of this site does.
    const db = await provisionAnotherGroupDb();
    await db.updateTable('payment_account').set({ charges_enabled: false }).where('tenant_id', '=', COMPANY_C).execute();
    const paidOrder = async (provider: 'demo' | 'stripe') => {
      const id = randomUUID();
      const at = new Date();
      await db
        .insertInto('order')
        .values({
          id, tenant_id: COMPANY_C, site_id: siteOfC, order_number: `ORD-LIVE-${randomUUID()}`, request_id: `live-${randomUUID()}`,
          currency_code: 'EUR', tax_region: 'DE', subtotal: 4500, tax_amount: 0, total: 4500, created_at: at, updated_at: at,
        })
        .execute();
      await db
        .insertInto('order_payment')
        .values({ tenant_id: COMPANY_C, order_id: id, provider, amount: 4500, currency_code: 'EUR', application_fee_amount: 45, buyer: toJsonb({}), expires_at: at, updated_at: at })
        .execute();
      await db.updateTable('order_payment').set({ status: 'paid', paid_at: at }).where('order_id', '=', id).execute();
    };
    const variantNow = (await ok(KEY_C, 'get_product', { siteId: siteOfC, productId: necklace.id })).product.variants[0].id;
    await paidOrder('demo');
    expect((await ok(KEY_C, 'update_variant', { siteId: siteOfC, productId: necklace.id, variantId: variantNow, price: 4700 })).product.variants[0].price).toBe(4700);
    await paidOrder('stripe');
    expect(await ok(KEY_C, 'update_variant', { siteId: siteOfC, productId: necklace.id, variantId: variantNow, price: 4800 })).toMatchObject({ approvalRequired: true });
    vi.unstubAllEnvs();
    vi.stubEnv('PUBLIC_SITE_BASE_HOST', 'sites.itest');
  });

  it('another company, another tenant group and a member key change nothing and leave no audit row', async () => {
    const ring = await shopRing('authz-0001');
    const rowsA = await productRows(env.appDb, COMPANY_A);
    const auditsA = await auditCount(COMPANY_A);
    // Company B, same schema: A's site is not B's; A's product through B's own site is not found.
    expect(await refusal(KEY_B, 'update_product', { siteId: shopSite, productId: ring, title: 'Taken' })).toMatchObject({ code: 'site_not_found' });
    expect(await refusal(KEY_B, 'update_product', { siteId: siteOfB, productId: ring, title: 'Taken' })).toMatchObject({ code: 'not_found' });
    expect(await refusal(KEY_B, 'create_product', { siteId: shopSite, idempotencyKey: 'b-into-a-1', title: 'Planted' })).toMatchObject({ code: 'site_not_found' });
    // Company C, its own schema.
    expect(await refusal(KEY_C, 'update_product', { siteId: siteOfC, productId: ring, title: 'Taken' })).toMatchObject({ code: 'not_found' });
    // A member of company A.
    expect(await refusal(KEY_MEMBER, 'create_product', { siteId: shopSite, idempotencyKey: 'member-0001', title: 'Planted' })).toMatchObject({ code: 'forbidden' });
    expect(await refusal(KEY_MEMBER, 'update_product', { siteId: shopSite, productId: ring, title: 'Taken' })).toMatchObject({ code: 'forbidden' });
    const ringVariant = (await ok(KEY_A, 'get_product', { siteId: shopSite, productId: ring })).product.variants[0].id;
    expect(await refusal(KEY_MEMBER, 'adjust_stock', { siteId: shopSite, productId: ring, variantId: ringVariant, delta: 5, idempotencyKey: 'member-0002' })).toMatchObject({ code: 'forbidden' });
    expect(await refusal(KEY_B, 'set_stock', { siteId: siteOfB, productId: ring, variantId: ringVariant, available: 0 })).toMatchObject({ code: 'not_found' });
    expect(await productRows(env.appDb, COMPANY_A)).toEqual(rowsA);
    expect(await auditCount(COMPANY_A)).toBe(auditsA);
    // Company B's own products (made in the stock test) are its only rows: nothing of A's became B's.
    expect((await productRows(env.appDb, COMPANY_B)).every((r) => r.site_id === siteOfB)).toBe(true);
  });
});

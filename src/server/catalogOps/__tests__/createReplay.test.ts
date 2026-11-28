// src/server/catalogOps/__tests__/createReplay.test.ts
//
// How create_product (src/server/catalogOps/writes.ts) tells its own insert from another call's, and what each path
// writes and audits when a step after the insert fails. The repository is mocked, so each failure happens exactly
// where it is meant to; the same writes run against a real database in
// src/server/mcp/__tests__/mcp-catalog-writes.itest.ts.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const repo = vi.hoisted(() => ({
  checkProductUpdate: vi.fn(),
  getProduct: vi.fn(),
  insertProduct: vi.fn(),
  isProductOnSite: vi.fn(),
  productPlacement: vi.fn(),
  updateProduct: vi.fn(),
  updateProductIfUntouched: vi.fn(),
}));
const record = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('server-only', () => ({}));
vi.mock('@/server/db', () => ({ getPrismaClient: () => ({}) }));
vi.mock('@/server/catalog/repository/products', () => repo);
vi.mock('@/server/catalog/repository/variants', () => ({ setOptions: vi.fn(), updateVariant: vi.fn() }));
vi.mock('../audit', () => ({ recordCatalogWrite: record }));
vi.mock('..', () => ({
  CatalogOpsRefusal: class extends Error {},
  productView: (product: unknown) => product,
  runOnSite: async (_c: unknown, siteId: string, _a: unknown, _d: unknown, run: (ctx: unknown) => Promise<unknown>) => ({
    ok: true,
    value: await run({ scope: {}, siteId }),
  }),
}));

import type { SiteOpsCaller } from '@/lib/siteOps/types';

import { createSiteProduct } from '../writes';

const caller = { companyId: 'company-1', actor: { kind: 'key', id: 'key-1' } } as SiteOpsCaller;
const input = { siteId: 'site-1', idempotencyKey: 'key-12345', title: 'Ring', description: 'First text.' };
const found = { siteId: 'site-1', title: 'Ring', kind: 'physical', deleted: false, untouched: true };
const duplicateKey = () => Object.assign(new Error('duplicate key'), { code: '23505', constraint_name: 'product_pkey' });

beforeEach(() => {
  vi.resetAllMocks();
  repo.productPlacement.mockResolvedValue(null);
  repo.getProduct.mockResolvedValue({ id: 'p-1' });
});

describe('createSiteProduct: whose insert it was', () => {
  it('a create applies its fields and writes one audit row', async () => {
    expect(await createSiteProduct(caller, input)).toMatchObject({ ok: true, value: { replayed: false } });
    expect(repo.updateProduct).toHaveBeenCalledWith({}, expect.any(String), { description: 'First text.' });
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('a read that fails after the insert is an error of this call, audited and with its fields, never a replay', async () => {
    repo.productPlacement.mockResolvedValueOnce(null).mockResolvedValue(found);
    repo.getProduct.mockRejectedValue(new Error('read failed'));
    await expect(createSiteProduct(caller, input)).rejects.toThrow('read failed');
    expect(repo.updateProduct).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('an insert that lost to a concurrent call answers its product as a replay, writing and auditing nothing', async () => {
    repo.productPlacement.mockResolvedValueOnce(null).mockResolvedValue(found);
    repo.insertProduct.mockRejectedValue(duplicateKey());
    expect(await createSiteProduct(caller, input)).toMatchObject({ ok: true, value: { replayed: true } });
    expect(repo.updateProduct).not.toHaveBeenCalled();
    expect(repo.updateProductIfUntouched).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('an insert that fails for another reason stays an error, even when the row is there (a commit whose answer was lost)', async () => {
    repo.productPlacement.mockResolvedValueOnce(null).mockResolvedValue(found);
    repo.insertProduct.mockRejectedValue(new Error('connection lost'));
    await expect(createSiteProduct(caller, input)).rejects.toThrow('connection lost');
    expect(record).not.toHaveBeenCalled();
  });

  it('a repeat completes the fields only through the locked check, and audits only when that wrote', async () => {
    repo.productPlacement.mockResolvedValue(found);
    // The owner's edit committed after the placement was read: the locked check declines.
    repo.updateProductIfUntouched.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect(await createSiteProduct(caller, input)).toMatchObject({ ok: true, value: { replayed: true } });
    expect(record).not.toHaveBeenCalled();
    expect(await createSiteProduct(caller, input)).toMatchObject({ ok: true, value: { replayed: true } });
    expect(record).toHaveBeenCalledTimes(1);
    expect(repo.updateProduct).not.toHaveBeenCalled();
    expect(repo.insertProduct).not.toHaveBeenCalled();
  });
});

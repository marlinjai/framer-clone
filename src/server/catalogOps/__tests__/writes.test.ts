// src/server/catalogOps/__tests__/writes.test.ts
//
// The parts of the catalogue writes (src/server/catalogOps/writes.ts) that need no database: the checks before a
// write (editSite, the site lookup) write nothing and no audit row, the idempotent product id is stable and kept
// apart per company and actor, options named without ids get the stored ids, and a failing audit insert never turns
// a committed write into a failure. The writes themselves run against a real database in
// src/server/mcp/__tests__/mcp-catalog-writes.itest.ts.

import { describe, expect, it, vi } from 'vitest';

const audits = vi.hoisted(() => ({ rows: [] as unknown[], fail: false }));

vi.mock('server-only', () => ({}));
vi.mock('@/server/db', () => ({
  getPrismaClient: () => ({
    catalogOperationAudit: {
      create: vi.fn(async (row: unknown) => {
        if (audits.fail) throw new Error('audit table gone');
        audits.rows.push(row);
      }),
    },
  }),
}));

import type { SiteOpsCaller } from '@/lib/siteOps/types';
import type { OptionView } from '@/lib/catalog/types';
import { SiteNotFoundError } from '@/server/sites';

import type { CatalogOpsDeps } from '..';
import { recordCatalogWrite } from '../audit';
import {
  adjustSiteStock,
  createSiteProduct,
  idempotentProductId,
  setSiteProductOptions,
  setSiteStock,
  stockRequestId,
  updateSiteProduct,
  updateSiteVariant,
  withStoredIds,
} from '../writes';

const COMPANY = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const OTHER_COMPANY = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';
const GROUP = '018f9c10-0000-7000-8000-0000000c4a71';

function caller(can: SiteOpsCaller['can'], companyId = COMPANY, keyId = 'key-1'): SiteOpsCaller {
  return {
    scope: { workspaceId: 'ws-1', tenantGroupId: GROUP },
    companyId,
    actor: { kind: 'key', id: keyId },
    can,
  } as SiteOpsCaller;
}

function deps(context: (siteId: string) => unknown, opened: string[] = []): CatalogOpsDeps {
  return {
    branches: { branches: { siteBranchContext: vi.fn(async (_s: unknown, siteId: string) => context(siteId)) } as never },
    tenantDb: vi.fn(async (tgId: string) => {
      opened.push(tgId);
      return {} as never;
    }),
  };
}
const mainSite = (siteId: string) => ({ kind: 'main', siteId, openBranches: 0 });

describe('the checks before a catalogue write', () => {
  it('a caller without editSite is refused on every write before the site or the shop schema is touched, and no audit row is written', async () => {
    audits.rows = [];
    const opened: string[] = [];
    const lookup = vi.fn(mainSite);
    const asked: string[] = [];
    const viewer = caller((action) => {
      asked.push(action);
      return action === 'viewSite';
    });
    const d = deps(lookup, opened);
    const results = [
      await createSiteProduct(viewer, { siteId: 's', idempotencyKey: 'key-12345', title: 'Ring' }, d),
      await updateSiteProduct(viewer, { siteId: 's', productId: 'p', title: 'Ring' }, d),
      await setSiteProductOptions(viewer, { siteId: 's', productId: 'p', options: [] }, d),
      await updateSiteVariant(viewer, { siteId: 's', productId: 'p', variantId: 'v', price: 100 }, d),
      await adjustSiteStock(viewer, { siteId: 's', productId: 'p', variantId: 'v', delta: 3, idempotencyKey: 'delivery-17' }, d),
      await setSiteStock(viewer, { siteId: 's', productId: 'p', variantId: 'v', available: 3 }, d),
    ];
    for (const r of results) expect(r).toEqual({ ok: false, error: { code: 'forbidden', message: 'this caller may not editSite' } });
    expect(new Set(asked)).toEqual(new Set(['editSite']));
    expect(lookup).not.toHaveBeenCalled();
    expect(opened).toEqual([]);
    expect(audits.rows).toEqual([]);
  });

  it("a site outside the caller's workspace is site_not_found and writes nothing", async () => {
    audits.rows = [];
    const opened: string[] = [];
    const result = await createSiteProduct(
      caller(() => true),
      { siteId: 'elsewhere', idempotencyKey: 'key-12345', title: 'Ring' },
      deps(() => {
        throw new SiteNotFoundError('elsewhere');
      }, opened),
    );
    expect(result).toMatchObject({ ok: false, error: { code: 'site_not_found' } });
    expect(opened).toEqual([]);
    expect(audits.rows).toEqual([]);
  });
});

describe('idempotentProductId', () => {
  it('is a stable version 8 UUID for one company, actor and key', () => {
    const a = idempotentProductId(caller(() => true), 'order-17');
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(idempotentProductId(caller(() => true), 'order-17')).toBe(a);
  });

  it('differs for another key string, another company and another actor', () => {
    const a = idempotentProductId(caller(() => true), 'order-17');
    expect(idempotentProductId(caller(() => true), 'order-18')).not.toBe(a);
    expect(idempotentProductId(caller(() => true, OTHER_COMPANY), 'order-17')).not.toBe(a);
    expect(idempotentProductId(caller(() => true, COMPANY, 'key-2'), 'order-17')).not.toBe(a);
  });
});

describe('stockRequestId', () => {
  it('names the company and the actor and hashes the key, so two companies with one key string never share a ledger entry', () => {
    const a = stockRequestId(caller(() => true), 'delivery-17');
    expect(a).toMatch(new RegExp(`^agent:${COMPANY}:key-key-1:[0-9a-f]{64}$`));
    expect(a).not.toContain('delivery-17');
    expect(stockRequestId(caller(() => true), 'delivery-17')).toBe(a);
    expect(stockRequestId(caller(() => true, OTHER_COMPANY), 'delivery-17')).not.toBe(a);
    expect(stockRequestId(caller(() => true, COMPANY, 'key-2'), 'delivery-17')).not.toBe(a);
  });
});

describe('withStoredIds', () => {
  const stored: OptionView[] = [
    { id: 'o-size', title: 'Size', values: [{ id: 'v-52', value: '52' }, { id: 'v-54', value: '54' }] },
    { id: 'o-metal', title: 'Metal', values: [{ id: 'v-gold', value: 'Gold' }] },
  ];

  it('fills option and value ids by name without regard to letter case, and leaves new ones without', () => {
    expect(
      withStoredIds(stored, [
        { title: 'size', values: ['52', { value: '56' }] },
        { title: 'METAL', values: ['gold', 'Silver'] },
        { title: 'Finish', values: ['Matte'] },
      ]),
    ).toEqual([
      { id: 'o-size', title: 'size', values: [{ id: 'v-52', value: '52' }, { value: '56' }] },
      { id: 'o-metal', title: 'METAL', values: [{ id: 'v-gold', value: 'gold' }, { value: 'Silver' }] },
      { title: 'Finish', values: [{ value: 'Matte' }] },
    ]);
  });

  it('keeps the ids the agent sent, a renamed option included', () => {
    expect(withStoredIds(stored, [{ id: 'o-size', title: 'Ring size', values: [{ id: 'v-54', value: '54' }, '52'] }])).toEqual([
      { id: 'o-size', title: 'Ring size', values: [{ id: 'v-54', value: '54' }, { id: 'v-52', value: '52' }] },
    ]);
  });
});

describe('recordCatalogWrite', () => {
  it('writes ids only: company, workspace, group, site, actor, tool, product and variant', async () => {
    audits.rows = [];
    audits.fail = false;
    await recordCatalogWrite(caller(() => true), { siteId: 'site-1', tool: 'update_variant', productId: 'p-1', variantId: 'v-1' });
    expect(audits.rows).toEqual([
      {
        data: {
          companyId: COMPANY,
          workspaceId: 'ws-1',
          tenantGroupId: GROUP,
          siteId: 'site-1',
          actorKind: 'key',
          actorId: 'key-1',
          tool: 'update_variant',
          productId: 'p-1',
          variantId: 'v-1',
        },
      },
    ]);
  });

  it('a failing insert is logged and never thrown, so a committed write still answers its result', async () => {
    audits.fail = true;
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(recordCatalogWrite(caller(() => true), { siteId: 'site-1', tool: 'create_product', productId: 'p-1' })).resolves.toBeUndefined();
    expect(quiet).toHaveBeenCalledWith(expect.stringContaining('audit row for create_product'), 'audit table gone');
    quiet.mockRestore();
    audits.fail = false;
  });
});

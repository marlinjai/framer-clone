// src/server/customCode/__tests__/proposals.itest.ts
//
// Custom code proposals against a REAL Postgres: plan docs/plans/2026-11-02-sandboxed-custom-code.md, D7 and
// D120 to D125. Through the four paths of the stateful flow standard:
//
//   forward      a proposal is written for the main site, read for the panel, accepted into a blob with a
//                `proposal-accept` line, and never reaches the box before that;
//   backtrack    a row an erase rewrote after the person read it is refused (proposal_changed), the node naming
//                another proposal is refused (proposal_mismatch);
//   resume       a proposal written from a branch belongs to the main site and is read from either id;
//   re-entry     a second Accept answers the stored hash and records itself, counted by the hourly limit; a site
//                switched off refuses new proposals; pruning clears only rows nothing names after a day.
//
// Runs only under `pnpm test:integration` (Docker).

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { getPrismaClient } from '@/server/db';
import type { TenantScope } from '@/server/sites';
import { customCodeHash, type CustomCodeDeclaration } from '@/lib/customCode/contract';
import { checkCustomCodeInput, CUSTOM_CODE_WRITES_PER_HOUR, type CheckedCustomCode } from '@/lib/customCode/authoring';
import { writeCustomCodeBlob } from '../authoring';
import {
  PROPOSALS_PER_SITE,
  UNNAMED_PROPOSAL_GRACE_MS,
  createCustomCodeProposal,
  readCustomCodeProposal,
  removeCustomCodeProposal,
} from '../proposals';
import { latestVersionRepository } from '@/server/sites/__tests__/latestVersionRepository';

const SCOPE: TenantScope = {
  workspaceId: `ws_cc_prop_${randomUUID().slice(0, 8)}`,
  tenantGroupId: '018f9c10-0000-7000-8000-0000000c5b01',
};
const OTHER_SCOPE: TenantScope = { workspaceId: `ws_cc_prop_other_${randomUUID().slice(0, 8)}`, tenantGroupId: SCOPE.tenantGroupId };
const SITE_ID = randomUUID();
const BRANCH_ID = randomUUID();
const OTHER_SITE_ID = randomUUID();
const ACTOR = 'user_cc_prop';
const DECLARATION: CustomCodeDeclaration = { reads: ['open'], writes: [], emits: [], sizing: 'fixed', interactive: true };
const STATES = [{ id: 'open', name: 'Open', type: 'boolean', initial: false }];

let prisma: PrismaClient;

function code(document = '<p>proposed</p>', title = 'Proposed clock'): CheckedCustomCode {
  const checked = checkCustomCodeInput({ title, document, declaration: DECLARATION });
  if (!checked.ok) throw new Error(checked.refusal.message);
  return checked.value;
}

/** A page tree whose block names `customCode`. */
function tree(customCode: unknown) {
  return {
    id: 'root-home', type: 'div', componentType: 'host', props: { behaviour: { state: STATES } }, children: [
      { id: 'block', type: 'div', componentType: 'host', props: { customCode }, children: [
        { id: 'fallback', type: 'p', componentType: 'host', props: { children: 'Fallback' }, children: [] },
      ] },
    ],
  };
}

/** Stores the main site's home page with its block naming `customCode`. */
async function mainNames(customCode: unknown) {
  await prisma.sitePage.updateMany({
    where: { siteId: SITE_ID, pageId: 'home' },
    data: { snapshot: { id: 'home', slug: '', metadata: { title: 'Home' }, appComponentTree: tree(customCode), canvasNodes: {} } as never },
  });
}

async function branchNames(customCode: unknown) {
  await prisma.sitePage.deleteMany({ where: { siteId: BRANCH_ID } });
  await prisma.sitePage.create({
    data: {
      siteId: BRANCH_ID, ...SCOPE, pageId: 'home', slug: '',
      snapshot: { id: 'home', slug: '', metadata: { title: 'Home' }, appComponentTree: tree(customCode), canvasNodes: {} } as never,
    },
  });
}

async function propose(id: string, siteId = SITE_ID, now?: Date, document?: string) {
  const checked = code(document);
  return createCustomCodeProposal(
    { siteId, ...SCOPE, id, source: 'agent', createdBy: 'key:key_1', code: checked },
    undefined,
    now ? () => now : undefined,
  );
}

function accept(proposal: string, document = '<p>proposed</p>') {
  return writeCustomCodeBlob({ siteId: SITE_ID, ...SCOPE, actor: ACTOR, pageId: 'home', nodeId: 'block', code: code(document), proposal });
}

beforeAll(async () => {
  prisma = getPrismaClient();
  const repo = latestVersionRepository();
  const project = (id: string) => ({
    id,
    metadata: { title: 'Proposals site', description: '', createdAt: 1, updatedAt: 2 },
    pages: { home: { id: 'home', slug: '', metadata: { title: 'Home' }, appComponentTree: tree(null), canvasNodes: {} } },
  }) as never;
  await repo.saveProject(SCOPE, project(SITE_ID));
  await repo.saveProject(OTHER_SCOPE, project(OTHER_SITE_ID));
  const now = new Date();
  await prisma.site.create({
    data: { id: BRANCH_ID, ...SCOPE, name: 'Branch', branchOfSiteId: SITE_ID, projectCreatedAt: now, projectUpdatedAt: now },
  });
});

beforeEach(async () => {
  await prisma.customCodeAudit.deleteMany({ where: { siteId: { in: [SITE_ID, OTHER_SITE_ID] } } });
  await prisma.customCodeBlob.deleteMany({ where: { siteId: { in: [SITE_ID, OTHER_SITE_ID] } } });
  await prisma.customCodeProposal.deleteMany({ where: { siteId: { in: [SITE_ID, BRANCH_ID, OTHER_SITE_ID] } } });
  await prisma.sitePage.deleteMany({ where: { siteId: BRANCH_ID } });
  await prisma.site.updateMany({ where: { id: { in: [SITE_ID, OTHER_SITE_ID] } }, data: { customCodeEnabled: true } });
  await mainNames(null);
});

afterAll(async () => {
  await prisma.customCodeAudit.deleteMany({ where: { siteId: { in: [SITE_ID, OTHER_SITE_ID] } } });
  await prisma.site.deleteMany({ where: { id: { in: [BRANCH_ID, SITE_ID, OTHER_SITE_ID] } } });
  await prisma.$disconnect();
});

describe('forward: propose, read, accept', () => {
  it('writes a row for the site, reads it with the hash Accept stores, and nothing reaches the box before Accept', async () => {
    const id = randomUUID();
    expect(await propose(id)).toEqual({ ok: true, mainSiteId: SITE_ID });
    const row = await prisma.customCodeProposal.findUnique({ where: { id } });
    expect(row).toMatchObject({ siteId: SITE_ID, source: 'agent', createdBy: 'key:key_1', document: '<p>proposed</p>', title: 'Proposed clock' });
    const read = await readCustomCodeProposal({ siteId: SITE_ID, workspaceId: SCOPE.workspaceId }, id);
    expect(read).toMatchObject({ id, siteId: SITE_ID, source: 'agent', declaration: DECLARATION, sha256: await customCodeHash('<p>proposed</p>', DECLARATION) });
    // D7: a proposal is never a blob and never in the box's document.
    await mainNames({ proposal: id, title: 'Proposed clock' });
    expect(await prisma.customCodeBlob.count({ where: { siteId: SITE_ID } })).toBe(0);
    const served = await prisma.$queryRaw<unknown[]>`SELECT * FROM public.box_document(${SITE_ID}, ${read!.sha256!})`;
    expect(served).toEqual([]);
  });

  it('accepts the row\'s code into a blob with one proposal-accept line holding no code, and keeps the row', async () => {
    const id = randomUUID();
    await propose(id);
    await mainNames({ proposal: id, title: 'Proposed clock' });
    const sha256 = await customCodeHash('<p>proposed</p>', DECLARATION);
    expect(await accept(id)).toEqual({ ok: true, sha256, created: true });
    expect(await prisma.customCodeBlob.findUnique({ where: { siteId_sha256: { siteId: SITE_ID, sha256 } } })).toMatchObject({ document: '<p>proposed</p>', createdBy: ACTOR });
    const lines = await prisma.customCodeAudit.findMany({ where: { siteId: SITE_ID } });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ action: 'proposal-accept', actor: ACTOR, sha256 });
    expect(lines[0].detail).toEqual({ proposal: id, pageId: 'home', nodeId: 'block', bytes: code().bytes });
    expect(JSON.stringify(lines[0])).not.toContain('proposed</p>');
    // D124: the row stays, so an Accept whose tab closed before the node named the hash can be pressed again.
    expect(await prisma.customCodeProposal.count({ where: { id } })).toBe(1);
  });
});

describe('backtrack: what changed since the person read it', () => {
  it('refuses a row an erase rewrote meanwhile, and a node that names another proposal or a hash', async () => {
    const id = randomUUID();
    await propose(id);
    await mainNames({ proposal: id, title: 'Proposed clock' });
    await prisma.customCodeProposal.update({ where: { id }, data: { document: '<p>proposed [erased]</p>' } });
    const changed = await accept(id);
    expect(changed).toMatchObject({ ok: false, refusal: { code: 'proposal_changed', status: 409 } });

    const other = randomUUID();
    await propose(other);
    expect(await accept(other)).toMatchObject({ ok: false, refusal: { code: 'proposal_mismatch' } });
    await mainNames({ sha256: 'a'.repeat(64), title: 'Stored' });
    expect(await accept(other)).toMatchObject({ ok: false, refusal: { code: 'proposal_mismatch' } });
    await mainNames({ proposal: other, title: 'Proposed clock' });
    await removeCustomCodeProposal(SITE_ID, other);
    expect(await accept(other)).toMatchObject({ ok: false, refusal: { code: 'proposal_not_found', status: 404 } });
    expect(await prisma.customCodeBlob.count({ where: { siteId: SITE_ID } })).toBe(0);
  });
});

describe('resume: from a branch, for the main site', () => {
  it('writes a proposal named on a branch for the main site, and reads it from either id but never from another workspace', async () => {
    const id = randomUUID();
    expect(await propose(id, BRANCH_ID)).toEqual({ ok: true, mainSiteId: SITE_ID });
    expect((await prisma.customCodeProposal.findUnique({ where: { id } }))?.siteId).toBe(SITE_ID);
    expect(await readCustomCodeProposal({ siteId: BRANCH_ID, workspaceId: SCOPE.workspaceId }, id)).toMatchObject({ id, siteId: SITE_ID });
    expect(await readCustomCodeProposal({ siteId: SITE_ID, workspaceId: SCOPE.workspaceId }, id)).toMatchObject({ id });
    expect(await readCustomCodeProposal({ siteId: SITE_ID, workspaceId: OTHER_SCOPE.workspaceId }, id)).toBeNull();
    expect(await readCustomCodeProposal({ siteId: OTHER_SITE_ID, workspaceId: OTHER_SCOPE.workspaceId }, id)).toBeNull();
    // Accept runs on the main site only (D100): from the branch id it is refused.
    const fromBranch = await writeCustomCodeBlob({ siteId: BRANCH_ID, ...SCOPE, actor: ACTOR, pageId: 'home', nodeId: 'block', code: code(), proposal: id });
    expect(fromBranch).toMatchObject({ ok: false, refusal: { code: 'branch_site' } });
  });
});

describe('re-entry: again, off, full, and pruned', () => {
  it('a second Accept answers the stored hash and records itself; the hourly limit counts Accept lines', async () => {
    const id = randomUUID();
    await propose(id);
    await mainNames({ proposal: id, title: 'Proposed clock' });
    const first = await accept(id);
    const second = await accept(id);
    expect(second).toEqual({ ok: true, sha256: first.ok ? first.sha256 : '', created: false });
    expect(await prisma.customCodeAudit.count({ where: { siteId: SITE_ID, action: 'proposal-accept' } })).toBe(2);
    const now = new Date();
    await prisma.customCodeAudit.createMany({
      data: Array.from({ length: CUSTOM_CODE_WRITES_PER_HOUR - 2 }, (_, i) => ({
        siteId: SITE_ID, ...SCOPE, actor: ACTOR, action: 'proposal-accept', sha256: 'c'.repeat(64), detail: { i }, createdAt: new Date(now.getTime() - 60_000 + i),
      })),
    });
    expect(await accept(id)).toMatchObject({ ok: false, refusal: { code: 'rate_limited' } });
  });

  it('refuses hidden characters in the store too, so no caller can skip the operation\'s check', async () => {
    expect(await propose(randomUUID(), SITE_ID, undefined, '<p>a</p>\r// lumitra.write("x", 1)')).toMatchObject({ ok: false, refusal: { code: 'proposal_hidden_characters' } });
    expect(await prisma.customCodeProposal.count({ where: { siteId: SITE_ID } })).toBe(0);
  });

  it('refuses code Lumitra took down before anyone could press Accept', async () => {
    const sha256 = await customCodeHash('<p>taken down</p>', DECLARATION);
    await prisma.customCodeBlockedHash.create({ data: { sha256, reason: 'proposals itest', blockedBy: 'operator' } });
    try {
      expect(await propose(randomUUID(), SITE_ID, undefined, '<p>taken down</p>')).toMatchObject({ ok: false, refusal: { code: 'blocked', status: 410 } });
      expect(await prisma.customCodeProposal.count({ where: { siteId: SITE_ID } })).toBe(0);
    } finally {
      await prisma.customCodeBlockedHash.deleteMany({ where: { sha256 } });
    }
  });

  it('a branch save that names a proposal waits while a proposal is written for its main site (security review 1, L2)', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const hasLock = new Promise<void>((resolve) => { locked = resolve; });
    // Stands in for createCustomCodeProposal's prune: main's row FOR NO KEY UPDATE, held.
    const prune = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM public.sites WHERE id = ${SITE_ID} FOR NO KEY UPDATE`;
      locked();
      await held;
    }, { timeout: 15_000 });
    await hasLock;
    const repo = latestVersionRepository();
    let saved = false;
    const branchProject = {
      id: BRANCH_ID,
      metadata: { title: 'Branch', description: '', createdAt: 1, updatedAt: 3 },
      pages: { home: { id: 'home', slug: '', metadata: { title: 'Home' }, appComponentTree: tree({ proposal: randomUUID(), title: 'Back' }), canvasNodes: {} } },
    } as never;
    const save = repo.saveProject(SCOPE, branchProject).then(() => { saved = true; });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(saved).toBe(false);
    release();
    await prune;
    await save;
    expect(saved).toBe(true);
  });

  it('refuses a new proposal while the site is switched off, and once the site holds the most allowed', async () => {
    await prisma.site.update({ where: { id: SITE_ID }, data: { customCodeEnabled: false } });
    expect(await propose(randomUUID())).toMatchObject({ ok: false, refusal: { code: 'custom_code_off' } });
    expect(await propose(randomUUID(), BRANCH_ID)).toMatchObject({ ok: false, refusal: { code: 'custom_code_off' } });
    await prisma.site.update({ where: { id: SITE_ID }, data: { customCodeEnabled: true } });
    for (let i = 0; i < PROPOSALS_PER_SITE; i += 1) expect((await propose(randomUUID())).ok).toBe(true);
    expect(await propose(randomUUID())).toMatchObject({ ok: false, refusal: { code: 'proposal_limit', status: 409 } });
    expect(await prisma.customCodeProposal.count({ where: { siteId: SITE_ID } })).toBe(PROPOSALS_PER_SITE);
  });

  it('prunes only rows nothing names that are older than a day: a name on the main site or on a branch keeps a row', async () => {
    const old = new Date(Date.now() - UNNAMED_PROPOSAL_GRACE_MS - 60_000);
    const [unnamed, onMain, onBranch, young] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    // Written as of a day ago (each prune then sees nothing older than a day), named, then one more written now.
    for (const id of [unnamed, onMain, onBranch]) await propose(id, SITE_ID, old);
    await mainNames({ proposal: onMain, title: 'Kept' });
    await branchNames({ proposal: onBranch, title: 'Kept' });
    // This one prunes under the lock, and is itself young.
    await propose(young);
    const left = new Set((await prisma.customCodeProposal.findMany({ where: { siteId: SITE_ID }, select: { id: true } })).map((r) => r.id));
    expect(left.has(unnamed)).toBe(false);
    expect(left.has(onMain)).toBe(true);
    expect(left.has(onBranch)).toBe(true);
    expect(left.has(young)).toBe(true);
  });
});

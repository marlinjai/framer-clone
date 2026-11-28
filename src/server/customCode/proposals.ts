import 'server-only';

// src/server/customCode/proposals.ts
//
// Custom code proposals (plan docs/plans/2026-11-02-sandboxed-custom-code.md, D7 and D120 to D125): code an agent
// (later also the React importer) suggests for a block, which a person reads in the custom code panel and accepts
// through the guarded write. A proposal is never served by the box and never rendered: the node naming it shows its
// fallback. This file writes, reads, removes and prunes the rows; Accept itself is writeCustomCodeBlob's
// (src/server/customCode/authoring.ts), which reads the row again under the site's lock.
//
// A row always belongs to the MAIN site (D121), whichever id the agent named: blobs belong to it (D100), Accept runs
// only there, and a branch's deletion after a merge must not cascade a row a merged node still names.
//
// Never logs code or a title.

import { Prisma, type PrismaClient } from '@prisma/client';
import { getPrismaClient } from '@/server/db';
import { canonicalDeclarationJson, customCodeHash, parseDeclaration, type CustomCodeDeclaration } from '@/lib/customCode/contract';
import { proposalTextRefusal, refusal, type CheckedCustomCode, type CustomCodeRefusal } from '@/lib/customCode/authoring';

type Tx = Prisma.TransactionClient;

/** The most proposal rows a site holds (D123). */
export const PROPOSALS_PER_SITE = 20;

/** Unnamed proposal rows younger than this are kept (D124): a crash between the row and the save, an editor's undo. */
export const UNNAMED_PROPOSAL_GRACE_MS = 24 * 60 * 60 * 1000;

/** What a proposal's id may be: what the proposals table writes, as the renderers read it (customCode.ts). */
const PROPOSAL_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type ProposalSource = 'agent' | 'import';

export interface CustomCodeProposalInput {
  /** The id the caller named: the main site or one of its branches. */
  siteId: string;
  workspaceId: string;
  tenantGroupId: string;
  /** The row's id, chosen by the caller so the node can name it before the row is written. */
  id: string;
  source: ProposalSource;
  /** `key:<id>` for an agent's key, else the auth-brain user. */
  createdBy: string;
  code: CheckedCustomCode;
}

export type CustomCodeProposalWriteResult =
  | { ok: true; mainSiteId: string }
  | { ok: false; refusal: CustomCodeRefusal }
  | { ok: false; notFound: true };

/** The store the propose operation uses, injectable for unit tests (src/server/siteOps). */
export interface ProposalStore {
  create(input: CustomCodeProposalInput): Promise<CustomCodeProposalWriteResult>;
  remove(mainSiteId: string, id: string): Promise<void>;
}

const TX_OPTIONS = { maxWait: 5_000, timeout: 15_000 };

/**
 * Deletes the main site's proposal rows that nothing names and that are older than a day (D124). Named means held
 * under a `customCode.proposal` key by the working copy of the site or of any of its branches, or by a copy a branch
 * record keeps (base, merge draft, the copy for "Undo this merge"). Kept revisions do not count: a revision never
 * shows a proposal. The caller holds the main site's row lock. Returns how many went, for the log line.
 */
export async function pruneUnnamedProposals(tx: Tx, mainSiteId: string, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - UNNAMED_PROPOSAL_GRACE_MS);
  const candidates = await tx.customCodeProposal.findMany({
    where: { siteId: mainSiteId, createdAt: { lt: cutoff } },
    select: { id: true },
  });
  if (candidates.length === 0) return 0;
  const rows = await tx.$queryRaw<{ id: unknown }[]>`
    SELECT pg_catalog.jsonb_path_query(p.snapshot, 'lax $.**.customCode.proposal') #>> '{}' AS id
      FROM public.site_pages p JOIN public.sites s ON s.id = p.site_id
     WHERE s.id = ${mainSiteId} OR s.branch_of_site_id = ${mainSiteId}
    UNION ALL
    SELECT pg_catalog.jsonb_path_query(s.components, 'lax $.**.customCode.proposal') #>> '{}'
      FROM public.sites s WHERE s.id = ${mainSiteId} OR s.branch_of_site_id = ${mainSiteId}
    UNION ALL
    SELECT pg_catalog.jsonb_path_query(pg_catalog.jsonb_build_array(r.base_document, r.merge_draft, r.main_before_document), 'lax $.**.customCode.proposal') #>> '{}'
      FROM public.site_branches r WHERE r.site_id = ${mainSiteId}`;
  const named = new Set(rows.map((row) => row.id).filter((id): id is string => typeof id === 'string'));
  const doomed = candidates.map((row) => row.id).filter((id) => !named.has(id));
  if (doomed.length === 0) return 0;
  const deleted = await tx.customCodeProposal.deleteMany({ where: { siteId: mainSiteId, id: { in: doomed }, createdAt: { lt: cutoff } } });
  if (deleted.count > 0) console.info(`[custom code] site ${mainSiteId}: pruned ${deleted.count} unnamed proposal(s) older than a day`);
  return deleted.count;
}

/**
 * Writes one proposal row for the main site of `siteId`, or says why not (D121 to D123): the main site's switch must
 * be on (an operator's disable turns it off, D118), and the site may hold at most PROPOSALS_PER_SITE rows after
 * pruning. Under the main site's row lock, the guarded write's lock, so the count cannot be passed by two writes.
 */
export async function createCustomCodeProposal(
  input: CustomCodeProposalInput,
  prisma: Pick<PrismaClient, '$transaction'> = getPrismaClient(),
  now: () => Date = () => new Date(),
): Promise<CustomCodeProposalWriteResult> {
  if (!PROPOSAL_ID.test(input.id)) throw new Error('a proposal id is 1 to 64 letters, digits, _ or -');
  // Here as well as in the operation, so no caller (the importer's dialog later) can store text a person cannot read.
  const hidden = proposalTextRefusal(input.code);
  if (hidden) return { ok: false, refusal: hidden };
  // The hash Accept would store, computed here so no caller can pass another: a hash Lumitra took down is refused.
  const sha256 = await customCodeHash(input.code.document, input.code.declaration);
  return prisma.$transaction(async (tx) => {
    // The named row only tells which site is main and is not locked: one row lock, the main site's, as the guarded
    // write takes, so this transaction never holds two site locks and cannot deadlock against a save or a merge.
    // A branch's main never changes, so the unlocked read cannot go stale.
    const named = await tx.$queryRaw<{ branch_of_site_id: string | null }[]>`
      SELECT s.branch_of_site_id FROM public.sites s
       WHERE s.id = ${input.siteId} AND s.workspace_id = ${input.workspaceId} AND s.tenant_group_id = ${input.tenantGroupId}`;
    if (named.length === 0) return { ok: false, notFound: true } as const;
    const mainSiteId = named[0].branch_of_site_id ?? input.siteId;
    const main = await tx.$queryRaw<{ custom_code_enabled: boolean }[]>`
      SELECT s.custom_code_enabled FROM public.sites s
       WHERE s.id = ${mainSiteId} AND s.workspace_id = ${input.workspaceId} AND s.tenant_group_id = ${input.tenantGroupId}
         FOR NO KEY UPDATE`;
    if (main.length === 0) return { ok: false, notFound: true } as const;
    if (!main[0].custom_code_enabled) {
      return { ok: false, refusal: refusal('custom_code_off', 'Custom code is not switched on for this site, so nothing can be proposed. A workspace admin switches it on in Site settings first.') } as const;
    }
    // Taken down already (D3, D32): Accept would be refused, so the proposal is refused now, with the reason.
    const blocked = await tx.$queryRaw<{ found: number }[]>`
      SELECT 1 AS found FROM public.custom_code_blocked_hashes h WHERE h.sha256 = ${sha256}
      UNION ALL
      SELECT 1 FROM public.custom_code_blobs b WHERE b.sha256 = ${sha256} AND b.blocked_at IS NOT NULL
      LIMIT 1`;
    if (blocked.length > 0) {
      return { ok: false, refusal: refusal('blocked', 'This code was taken down by Lumitra and cannot be proposed or saved. Write different code.') } as const;
    }
    const at = now();
    await pruneUnnamedProposals(tx, mainSiteId, at);
    const held = await tx.customCodeProposal.count({ where: { siteId: mainSiteId } });
    if (held >= PROPOSALS_PER_SITE) {
      return {
        ok: false,
        refusal: refusal('proposal_limit', `This site holds ${PROPOSALS_PER_SITE} custom code proposals, the most allowed. A person accepts them in the editor's custom code panel, or removes their blocks; a removed block's proposal is cleared a day later.`),
      } as const;
    }
    await tx.customCodeProposal.create({
      data: {
        id: input.id,
        siteId: mainSiteId,
        workspaceId: input.workspaceId,
        tenantGroupId: input.tenantGroupId,
        source: input.source,
        document: input.code.document,
        declaration: JSON.parse(canonicalDeclarationJson(input.code.declaration)) as Prisma.InputJsonValue,
        title: input.code.title,
        createdBy: input.createdBy,
        createdAt: at,
      },
    });
    return { ok: true, mainSiteId } as const;
  }, TX_OPTIONS);
}

/** Takes a row back after the save that should have named it failed (D122). */
export async function removeCustomCodeProposal(
  mainSiteId: string,
  id: string,
  prisma: Pick<PrismaClient, 'customCodeProposal'> = getPrismaClient(),
): Promise<void> {
  await prisma.customCodeProposal.deleteMany({ where: { siteId: mainSiteId, id } });
}

export const proposalStore: ProposalStore = {
  create: (input) => createCustomCodeProposal(input),
  remove: (mainSiteId, id) => removeCustomCodeProposal(mainSiteId, id),
};

export interface CustomCodeProposalView {
  id: string;
  /** The main site the row belongs to. */
  siteId: string;
  source: ProposalSource;
  title: string;
  document: string;
  declaration: CustomCodeDeclaration | null;
  /** The hash Accept would store: of the code and declaration as read here. Null when the declaration is unreadable. */
  sha256: string | null;
  createdAt: string;
}

/**
 * One proposal of the site `siteId` (the main site or one of its branches, whose proposals are the main site's), for
 * the panel and for Accept. Null when the id is malformed or no row of that main site has it, so a proposal of
 * another site or workspace is never read.
 */
export async function readCustomCodeProposal(
  site: { siteId: string; workspaceId: string },
  id: string,
  prisma: Pick<PrismaClient, 'site' | 'customCodeProposal'> = getPrismaClient(),
): Promise<CustomCodeProposalView | null> {
  if (!PROPOSAL_ID.test(id)) return null;
  const named = await prisma.site.findFirst({ where: { id: site.siteId, workspaceId: site.workspaceId }, select: { branchOfSiteId: true } });
  if (!named) return null;
  const mainSiteId = named.branchOfSiteId ?? site.siteId;
  const row = await prisma.customCodeProposal.findFirst({
    where: { id, siteId: mainSiteId, workspaceId: site.workspaceId },
    select: { id: true, siteId: true, source: true, title: true, document: true, declaration: true, createdAt: true },
  });
  if (!row) return null;
  const parsed = parseDeclaration(row.declaration);
  return {
    id: row.id,
    siteId: row.siteId,
    source: row.source === 'import' ? 'import' : 'agent',
    title: row.title,
    document: row.document,
    declaration: parsed.ok ? parsed.declaration : null,
    sha256: parsed.ok ? await customCodeHash(row.document, parsed.declaration) : null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Whether the proposal row `id` of `siteId` still holds exactly `code` (Accept's check under the lock, D125): an erase
 * may rewrite a proposal's code between the person's read and the press.
 */
export async function proposalHolds(tx: Tx, siteId: string, id: string, code: CheckedCustomCode): Promise<'same' | 'changed' | 'gone'> {
  const row = await tx.customCodeProposal.findFirst({ where: { id, siteId }, select: { title: true, document: true, declaration: true } });
  if (!row) return 'gone';
  const parsed = parseDeclaration(row.declaration);
  if (!parsed.ok) return 'changed';
  const same = row.document === code.document
    && row.title === code.title
    && canonicalDeclarationJson(parsed.declaration) === canonicalDeclarationJson(code.declaration);
  return same ? 'same' : 'changed';
}

// @vitest-environment node
//
// The custom code proposal operation (plan docs/plans/2026-11-02-sandboxed-custom-code.md, D7 and D120 to D123),
// with the repository, the proposal store and the audit table faked: the permission comes first, a server or site
// without custom code refuses before anything is written, the row is written before the copy and taken back when
// the save fails, the block names the proposal (never a hash) and shows its fallback, and neither the audit row nor
// the live event holds the code or the title.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getSnapshot, isStateTreeNode } from 'mobx-state-tree';

const audits = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));
vi.mock('@/server/db', () => ({
  getPrismaClient: () => ({
    siteOperationAudit: { create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => audits.rows.push(data)) },
  }),
}));

import ProjectModel, { type ProjectModelType } from '@/models/ProjectModel';
import { createIntrinsicComponent, type ComponentInstance } from '@/models/ComponentModel';
import { defaultViewportSnapshots } from '@/lib/canvas/defaultViewports';
import { SiteChangedError, SiteNotFoundError, type SiteRepository } from '@/server/sites';
import type { SiteOpsCaller } from '@/lib/siteOps/types';
import type { CustomCodeProposalInput, ProposalStore } from '@/server/customCode/proposals';
import { refusal } from '@/lib/customCode/authoring';
import { proposeCustomCode } from '..';

const scope = { workspaceId: 'ws_a', tenantGroupId: 'tg_a' };
const DOCUMENT = '<div id="app"></div><script>document.getElementById("app").textContent = "Hi"</script>';
const TITLE = 'Greeting widget';

function caller(allowed: string[] = ['viewSite', 'editSite']): SiteOpsCaller {
  return { scope, companyId: 'tenant-a', actor: { kind: 'key', id: 'key_1' }, can: (action) => allowed.includes(action) };
}

function storedProject(): ProjectModelType {
  return ProjectModel.create({
    id: 'site-1',
    metadata: { title: 'Bakery', description: '', createdAt: 1, updatedAt: 1 },
    pages: {
      home: {
        id: 'home',
        slug: '',
        metadata: { title: 'Home', description: '' },
        appComponentTree: {
          id: 'root', type: 'div', componentType: 'host', props: {}, children: [
            { id: 'title', type: 'h1', componentType: 'host', parentId: 'root', props: { children: 'Fresh bread' }, children: [] },
          ],
        },
        canvasNodes: defaultViewportSnapshots(),
      },
    },
  });
}

function fakeRepository(version = 3, failSave?: Error) {
  const state = { version, saved: [] as Array<{ snapshot: unknown; options: Record<string, unknown> }> };
  const repository = {
    loadProjectWithVersion: vi.fn(async (_scope: unknown, siteId: string) => {
      if (siteId !== 'site-1') throw new SiteNotFoundError(siteId);
      return { project: storedProject(), version: state.version, mainSiteId: null };
    }),
    saveProject: vi.fn(async (_scope: unknown, project: ProjectModelType, options: Record<string, unknown>) => {
      if (failSave) throw failSave;
      if (options.expectedVersion !== state.version) throw new SiteChangedError(state.version);
      state.saved.push({ snapshot: isStateTreeNode(project) ? getSnapshot(project) : project, options });
      state.version += 1;
      return { version: state.version };
    }),
  };
  return { repository: repository as unknown as SiteRepository, state };
}

function fakeStore(answer?: Awaited<ReturnType<ProposalStore['create']>>) {
  const calls = { created: [] as CustomCodeProposalInput[], removed: [] as Array<[string, string]> };
  const store: ProposalStore = {
    create: vi.fn(async (input) => {
      calls.created.push(input);
      return answer ?? ({ ok: true, mainSiteId: 'site-1' } as const);
    }),
    remove: vi.fn(async (mainSiteId, id) => {
      calls.removed.push([mainSiteId, id]);
    }),
  };
  return { store, calls };
}

const proposal = (extra: Record<string, unknown> = {}) => ({ siteId: 'site-1', expectedVersion: 3, pageId: 'home', title: TITLE, document: DOCUMENT, ...extra });

/** The node with this id in a saved page snapshot. */
function nodeIn(snapshot: unknown, id: string): Record<string, unknown> | null {
  const stack: unknown[] = [(snapshot as { pages: Record<string, { appComponentTree: unknown }> }).pages.home.appComponentTree];
  while (stack.length) {
    const node = stack.pop() as Record<string, unknown>;
    if (node.id === id) return node;
    stack.push(...((node.children as unknown[]) ?? []));
  }
  return null;
}

beforeEach(() => {
  audits.rows = [];
});

describe('proposeCustomCode', () => {
  it('needs editSite, and a server and a site that offer custom code, before anything is written', async () => {
    const { repository } = fakeRepository();
    const { store, calls } = fakeStore();
    const denied = await proposeCustomCode(caller(['viewSite']), proposal(), { repository, proposals: store, customCodeAvailable: true });
    expect(denied).toMatchObject({ ok: false, error: { code: 'forbidden' } });

    const offServer = await proposeCustomCode(caller(), proposal(), { repository, proposals: store, customCodeAvailable: false });
    expect(offServer).toMatchObject({ ok: false, error: { code: 'custom_code_refused', reason: 'custom_code_off' } });
    expect(calls.created).toHaveLength(0);

    const offSite = fakeStore({ ok: false, refusal: refusal('custom_code_off', 'off') });
    const refused = await proposeCustomCode(caller(), proposal(), { repository, proposals: offSite.store, customCodeAvailable: true });
    expect(refused).toMatchObject({ ok: false, error: { code: 'custom_code_refused', reason: 'custom_code_off' } });
    expect(repository.saveProject).not.toHaveBeenCalled();
    expect(audits.rows).toHaveLength(0);
  });

  it('writes the row, then a block naming it with its fallback, saved on the version read, and audits ids only', async () => {
    const { repository, state } = fakeRepository();
    const { store, calls } = fakeStore();
    const result = await proposeCustomCode(caller(), proposal({ parentId: 'root', index: 0 }), { repository, proposals: store, customCodeAvailable: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ siteId: 'site-1', version: 4 });

    // The row: the caller's own id and the agent source, never the input's word.
    expect(calls.created).toHaveLength(1);
    expect(calls.created[0]).toMatchObject({ siteId: 'site-1', workspaceId: 'ws_a', tenantGroupId: 'tg_a', source: 'agent', createdBy: 'key:key_1', id: result.value.proposalId });
    expect(calls.created[0].code).toMatchObject({ title: TITLE, document: DOCUMENT });

    // The block: first child of root, naming the proposal and holding a fallback paragraph.
    const saved = state.saved[0];
    expect(saved.options.expectedVersion).toBe(3);
    const block = nodeIn(saved.snapshot, result.value.nodeId);
    expect(block).not.toBeNull();
    expect((block!.props as Record<string, unknown>).customCode).toEqual({ proposal: result.value.proposalId, title: TITLE });
    expect((block!.children as unknown[]).length).toBe(1);
    const root = nodeIn(saved.snapshot, 'root')!;
    expect((root.children as Array<{ id: string }>)[0].id).toBe(result.value.nodeId);

    // Neither the event nor the audit row carries the code or the title (D122).
    const event = JSON.stringify(saved.options.event);
    expect(event).not.toContain(DOCUMENT);
    expect(event).not.toContain(TITLE);
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0]).toMatchObject({ operation: 'propose_custom_code', versionBefore: 3, versionAfter: 4 });
    expect(JSON.stringify(audits.rows[0])).not.toContain('textContent');
    expect(JSON.stringify(audits.rows[0])).not.toContain(TITLE);
  });

  it('takes the row back when the save is refused, and answers site_changed', async () => {
    const { repository } = fakeRepository(3, new SiteChangedError(5));
    const { store, calls } = fakeStore();
    const result = await proposeCustomCode(caller(), proposal(), { repository, proposals: store, customCodeAvailable: true });
    expect(result).toMatchObject({ ok: false, error: { code: 'site_changed', currentVersion: 5 } });
    expect(calls.removed).toEqual([['site-1', calls.created[0].id]]);
    expect(audits.rows).toHaveLength(0);
  });

  it('refuses a stale version, a missing page or parent and a closed parent before writing the row', async () => {
    const { repository } = fakeRepository();
    const { store, calls } = fakeStore();
    const deps = { repository, proposals: store, customCodeAvailable: true };
    expect(await proposeCustomCode(caller(), proposal({ expectedVersion: 2 }), deps)).toMatchObject({ ok: false, error: { code: 'site_changed', currentVersion: 3 } });
    expect(await proposeCustomCode(caller(), proposal({ pageId: 'nope' }), deps)).toMatchObject({ ok: false, error: { code: 'page_not_found' } });
    expect(await proposeCustomCode(caller(), proposal({ parentId: 'gone' }), deps)).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    // The heading holds text: a block cannot go inside it.
    expect(await proposeCustomCode(caller(), proposal({ parentId: 'title' }), deps)).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(calls.created).toHaveLength(0);
  });

  it('checks the code like a write: title, size, declaration and the states in reach', async () => {
    const { repository } = fakeRepository();
    const { store, calls } = fakeStore();
    const deps = { repository, proposals: store, customCodeAvailable: true };
    expect(await proposeCustomCode(caller(), proposal({ title: '   ' }), deps)).toMatchObject({ ok: false, error: { code: 'custom_code_refused', reason: 'title_invalid' } });
    expect(await proposeCustomCode(caller(), proposal({ document: 'x'.repeat(256 * 1024 + 1) }), deps)).toMatchObject({ ok: false, error: { code: 'custom_code_refused', reason: 'too_large' } });
    expect(await proposeCustomCode(caller(), proposal({ declaration: { reads: 'all' } }), deps)).toMatchObject({ ok: false, error: { code: 'custom_code_refused', reason: 'declaration_invalid' } });
    const unknownState = { reads: ['state-nobody-has'], writes: [], emits: [], sizing: 'fixed', interactive: true };
    expect(await proposeCustomCode(caller(), proposal({ declaration: unknownState }), deps)).toMatchObject({ ok: false, error: { code: 'custom_code_refused', reason: 'declaration_state' } });
    // Extra keys are refused by the schema: no way to name a hash or a source.
    expect(await proposeCustomCode(caller(), proposal({ sha256: 'a'.repeat(64) }), deps)).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(await proposeCustomCode(caller(), proposal({ source: 'import' }), deps)).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(calls.created).toHaveLength(0);
  });

  it('refuses invisible characters that make code read differently from how it runs (review 1, L1)', async () => {
    const { repository } = fakeRepository();
    const { store, calls } = fakeStore();
    const deps = { repository, proposals: store, customCodeAvailable: true };
    // Review 2 (R2-L1): a lone carriage return and U+2028 end a comment without a new line in the panel, a Hangul
    // filler or a variation selector after a letter makes two names look alike, the rest hide or reorder text.
    for (const sneaky of ['\u202E', '\u2066', '\u200B', '\uFEFF', '\u200F', '\r', '\u2028', '\u2029', '\u3164', 'a\uFE0F', '\u061C', '\u00AD', '\u{E0041}', '\u0007', 'a\u200Db']) {
      const result = await proposeCustomCode(caller(), proposal({ document: `<p>ok</p>${sneaky}<script></script>` }), deps);
      expect(result).toMatchObject({ ok: false, error: { code: 'custom_code_refused', reason: 'proposal_hidden_characters' } });
    }
    // A title with one is already refused by the title rule (the renderers' printable title).
    expect(await proposeCustomCode(caller(), proposal({ title: 'Clock\u202E' }), deps)).toMatchObject({ ok: false, error: { code: 'custom_code_refused' } });
    expect(calls.created).toHaveLength(0);
    // What shapes visible text stays allowed: an emoji sequence, a presentation selector after a pictograph, a CR LF.
    expect((await proposeCustomCode(caller(), proposal({ document: '<p>\u{1F469}\u200D\u{1F4BB} \u2764\uFE0F</p>\r\n<p>\tok</p>' }), deps)).ok).toBe(true);
  });

  it('refuses a block inside a link or button, or inside another block (review 1)', async () => {
    const { repository } = fakeRepository();
    const { store, calls } = fakeStore();
    const project = storedProject();
    const home = project.pages.get('home')!;
    const root = home.appComponentTree as ComponentInstance;
    root.addChild(createIntrinsicComponent('link', 'a', { href: '/menu' }));
    (root.children.at(-1) as ComponentInstance).addChild(createIntrinsicComponent('link-box', 'div', {}));
    const block = home.insertCustomCodeBlock({ kind: 'parent', parentId: root.id }, { proposal: 'existing', title: 'Old' })!;
    (repository.loadProjectWithVersion as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ project, version: 3, mainSiteId: null }));
    const deps = { repository, proposals: store, customCodeAvailable: true };
    expect(await proposeCustomCode(caller(), proposal({ parentId: 'link-box' }), deps)).toMatchObject({ ok: false, error: { code: 'custom_code_refused', reason: 'proposal_placement' } });
    expect(await proposeCustomCode(caller(), proposal({ parentId: block.id }), deps)).toMatchObject({ ok: false, error: { code: 'custom_code_refused', reason: 'proposal_placement' } });
    expect(calls.created).toHaveLength(0);
    // Beside them, on the page root, it goes in.
    expect((await proposeCustomCode(caller(), proposal(), deps)).ok).toBe(true);
  });

  it('logs a failing store by its name only and answers failed', async () => {
    const { repository } = fakeRepository();
    const store: ProposalStore = { create: vi.fn(async () => { throw new Error(`duplicate row: ${DOCUMENT}`); }), remove: vi.fn() };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await proposeCustomCode(caller(), proposal(), { repository, proposals: store, customCodeAvailable: true });
    expect(result).toMatchObject({ ok: false, error: { code: 'failed' } });
    expect(JSON.stringify(logged.mock.calls)).not.toContain('textContent');
    expect(repository.saveProject).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it('passes the limit refusal on, writing no copy', async () => {
    const { repository } = fakeRepository();
    const { store } = fakeStore({ ok: false, refusal: refusal('proposal_limit', 'This site holds 20 custom code proposals') });
    const result = await proposeCustomCode(caller(), proposal(), { repository, proposals: store, customCodeAvailable: true });
    expect(result).toMatchObject({ ok: false, error: { code: 'custom_code_refused', reason: 'proposal_limit' } });
    expect(repository.saveProject).not.toHaveBeenCalled();
  });
});

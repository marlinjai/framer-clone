// src/lib/siteOps/applyOps.ts
//
// Apply one batch of site operations (./types.ts) to a ProjectModel, all or
// nothing. Every operation maps onto an editor action that already exists
// (ProjectModel.createPage, updatePageSettings, removePage, updateTheme, placeComponent;
// PageModel.moveTreeComponent, deleteComponent; ComponentModel
// updateResponsiveStyle, setRuleStyle, setTextContent, setProps, addRule), so a
// batch can do nothing the editor could not, and each value passes the same rules
// the AI generator and the review pass apply:
//
//   - insertNodes: the generation format through validateGeneration
//     (src/lib/ai/pageGen/validate.ts), then toEditorSnapshot for the page's
//     breakpoint ids. The validator repairs and drops with a warning; here ANY
//     warning refuses the operation (the plan's blocked content contract: a write
//     tool rejects, it never drops silently). The one exception keeps the shape:
//     text beside children becomes a leading text node.
//   - updateStyle and setProps: the value as a one-node generation of the node's
//     own tag (inside its svg or math, where it stands), so a style value or an
//     attribute is accepted exactly when the generator would keep it.
//   - updateText and removeNode: the review pass's checks (src/lib/ai/review/ops.ts).
//   - addRule: the generator's rule checks, then the rule parser inside addRule.
//
// Then the render gate (./gate.ts) over every node the batch created or changed,
// a refused component edit (ProjectModel's size middleware takes it back) counts
// as a failure, and the result must survive a ProjectModel.create round trip.
// When anything fails, every patch the batch made is taken back, so the project
// is exactly as it was (a fresh load on the server, a live store in the editor).
//
// Pure apart from the injected photo resolver; client-safe.

import { closedAncestorOf } from '@/lib/ai/pageGen/promptSections/behaviour';
import { SHOP_PART_ATTR } from '@/lib/commerce/parts';
import { getRoot, getSnapshot, isAlive, recordPatches } from 'mobx-state-tree';
import ProjectModel, { type ProjectModelType } from '@/models/ProjectModel';
import type { PageModelType, InsertTarget } from '@/models/PageModel';
import ComponentModel, { type ComponentInstance, type ComponentSnapshotIn, type NewRule } from '@/models/ComponentModel';
import type { SiteTheme } from '@/lib/site/theme';
import { referencedIds } from '@/lib/ai/pageGen/generatedTheme';
import { isPlacementType } from '@/lib/components/placement';
import { contentModelRefusal, placedDefinitionIds, type ComponentDefinitions } from '@/lib/components/definition';
import { isTextNodeType, TEXT_NODE_TYPE } from '@/lib/renderer/textNode';
import { isVoidTag } from '@/lib/drag/voidTags';
import { PROJECT_BODY_MAX_BYTES } from '@/lib/api/respond';
import { isProductPageSlug, productPagePath } from '@/lib/pages/slug';
import { BASE_KEY, isAcceptedStyleKey, styleKeyFrom, type BreakpointKey } from '@/lib/ai/pageGen/schema';
import { isUnsplashPhotoUrl, validateGeneration, type GeneratedNodeSnapshot, type ImageRequest } from '@/lib/ai/pageGen/validate';
import { inputExpressionFor, mayBindToSlot, type InputDefinition } from '@/lib/components/inputs';
import { inputDraftFor } from '@/lib/components/makeInput';
import { breakpointKeyMap, toEditorSnapshot } from '@/lib/ai/pageGen/apply';
import { STOCK_CREDIT_ATTRS, isSameUnsplashPhoto } from '@/lib/ai/pageGen/stockCredit';
import { siteAddressOf, siteContextFromSettings } from '@/lib/ai/pageGen/promptSections/siteContext';
import { normalizeSiteSettings } from '@/lib/site/siteSettings';
import { indexReviewTree, validateReviewOps } from '@/lib/ai/review/ops';
import type { ReviewTreeNode } from '@/lib/ai/review/protocol';
import { keyedBreakpoints, type KeyedBreakpoint } from './breakpoints';
import { foreignContentOf, renderGateProblem, type GateNode } from './gate';
import { countLinksToPage } from './pageLinks';
import { MAX_BATCH_OPS, OperationSchema, type Operation, type RejectedOperation } from './types';
import { readGeneratedFx } from '@/lib/fxScene/generation';
import { FX_ATTR, FX_PROP, holdsFxScene, isFxScene, isFxSceneProp } from '@/lib/fxScene/marker';
import { CUSTOM_CODE_PROP } from '@/lib/customCode/customCode';

/** The prefix of a reference to something an earlier operation created. */
export const REF_PREFIX = 'ref:';

/** The validator's one repair that keeps the tree's shape (see the header). */
const SHAPE_KEEPING_WARNING = 'node had text and children, text moved into a leading text node';

/** Props setProps leaves to their own operations (or to nobody). */
const PROPS_NOT_SET_HERE: ReadonlySet<string> = new Set([
  'style', 'children', 'rules', 'behaviour', 'effects', 'query', 'bindings', 'instance', 'component',
  // The 3D scene (src/lib/scene) is written by the scene editor, through parseScene, never here.
  'scene', 'data-scene',
  // The marker of an FX scene box (src/lib/fxScene) makes a box an FX scene; the scene
  // itself is refused per node below, where an SVG gradient's `fx` is told apart.
  FX_ATTR,
  // A shop part's role is the platform's (src/lib/commerce/parts.ts): set by the
  // control, never added, changed or removed by hand.
  SHOP_PART_ATTR,
  // What a custom code block names (src/lib/customCode): written only by a person through the guarded
  // route, or as a proposal by its own operation, never set, changed or removed here, so an agent cannot turn
  // a block into a plain box with `customCode: null` (plan docs/plans/2026-11-02-sandboxed-custom-code.md, D126).
  CUSTOM_CODE_PROP,
]);

export interface ApplyDeps {
  /**
   * Places stock photos for the `imageQuery` requests of inserted nodes (the
   * server's Unsplash search): the nodes with the photos written in, and how many
   * requests found none. Without it an imageQuery is refused.
   */
  placeImages?: (
    nodes: GeneratedNodeSnapshot[],
    requests: ImageRequest[],
  ) => Promise<{ nodes: GeneratedNodeSnapshot[]; missing: number }>;
  /** Node id factory for inserted nodes (tests). */
  newId?: () => string;
}

/** A page a deletePage operation removed: what the audit row keeps of it (never its content). */
export interface DeletedPage {
  /** The operation's index in the batch. */
  index: number;
  pageId: string;
  slug: string;
  title: string;
}

export type ApplyOutcome =
  | {
      ok: true;
      /** Every ref the batch gave, with its id; a page (or a node on a page) a later operation deleted is left out. */
      created: Record<string, string>;
      summary: string[];
      deletedPages: DeletedPage[];
    }
  | { ok: false; rejected: RejectedOperation[] };

class OpRefused extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Where a node lives: its page and the node itself. */
interface Located {
  page: PageModelType;
  node: ComponentInstance;
}

function pagesOf(project: ProjectModelType): PageModelType[] {
  return [
    ...(Array.from(project.pages.values()) as PageModelType[]),
    ...Array.from(project.components.values(), (definition) => definition.page as PageModelType),
  ];
}

function locate(project: ProjectModelType, nodeId: string): Located | undefined {
  for (const page of pagesOf(project)) {
    const node = page.findComponent(nodeId) as ComponentInstance | undefined;
    if (node) return { page, node };
  }
  return undefined;
}

/** The tags from the tree root down to the node's parent, outermost first. */
function ancestorTypes(page: PageModelType, node: ComponentInstance): string[] {
  const out: string[] = [];
  let parentId = node.parentId as string | undefined;
  let guard = 0;
  while (parentId && guard++ < 500) {
    const parent = page.findComponent(parentId) as ComponentInstance | undefined;
    if (!parent) break;
    out.unshift(parent.type as string);
    parentId = parent.parentId as string | undefined;
  }
  return out;
}

const asBreakpointKeys = (keyed: KeyedBreakpoint[]): BreakpointKey[] =>
  keyed.map(({ key, label, minWidth }) => ({ key, label, minWidth }));

/** Why nothing may be put inside this node, for an operation that adds or places one, or null. */
export function containerRefusal(parent: ComponentInstance): string | null {
  if (parent.isViewportNode) return 'a breakpoint frame holds the page, not nodes; insert into the page root';
  if (isVoidTag(parent.type) || isTextNodeType(parent.type) || isPlacementType(parent.type) || parent.props?.['data-component-kind']) {
    return `<${parent.type}> cannot contain other nodes`;
  }
  if (typeof parent.props?.children === 'string') return 'the parent holds text; insert into a container, or replace its text with nodes';
  return null;
}

/**
 * A breakpoint the caller named, as the id to write on: undefined for the largest
 * (desktop-first, it writes the base value) or for none. Keys and labels match
 * without case, as in the review pass.
 */
function breakpointIdFor(keyed: KeyedBreakpoint[], name: string | null | undefined): string | undefined {
  if (name === null || name === undefined || name.trim().toLowerCase() === BASE_KEY) return undefined;
  const wanted = name.trim().toLowerCase();
  const index = keyed.findIndex((b) => b.key.toLowerCase() === wanted || b.label.trim().toLowerCase() === wanted);
  if (index < 0) {
    const known = keyed.map((b) => b.key).join(', ') || 'none (this page has no breakpoint frames)';
    throw new OpRefused(`unknown breakpoint ${JSON.stringify(name)}; this page has ${known}`);
  }
  return index === 0 ? undefined : keyed[index].id;
}

/** The warnings that refuse a write (all but the shape-keeping one), as one reason. */
function refusingWarnings(warnings: readonly string[]): string | null {
  const refusing = warnings.filter((w) => !w.endsWith(SHAPE_KEEPING_WARNING));
  if (refusing.length === 0) return null;
  const shown = refusing.slice(0, 5).join('; ');
  return refusing.length > 5 ? `${shown}; and ${refusing.length - 5} more` : shown;
}

/** A failed validation as one reason: what dropped things first (the cause), then the errors. */
function refusalOf(outcome: { errors: string[]; warnings: string[] }): string {
  return [refusingWarnings(outcome.warnings), outcome.errors.slice(0, 5).join('; ')].filter(Boolean).join('; ');
}

/**
 * Run one node through the generator's rules as a one-node generation of `type`,
 * inside an svg or math wrapper when that is where the node stands. Returns the
 * cleaned node, or throws the reason when the generator would change anything.
 */
function throughGenerator(
  type: string,
  props: Record<string, unknown>,
  foreign: false | 'svg' | 'math',
  breakpoints: BreakpointKey[],
  tokens?: { theme: SiteTheme; held: ReadonlySet<string> },
): GeneratedNodeSnapshot {
  const node = { type, props };
  const raw = foreign === 'svg' ? { type: 'svg', children: [node] } : foreign === 'math' ? { type: 'math', children: [node] } : node;
  // The site's tokens, so an agent may set a reference, and the ids the node already holds, which stay allowed.
  const outcome = validateGeneration({ nodes: [raw] }, { breakpoints, ...(tokens ? { theme: tokens.theme, heldTokenIds: tokens.held } : {}) });
  if (!outcome.ok) throw new OpRefused(refusalOf(outcome));
  const problem = refusingWarnings(outcome.result.warnings);
  if (problem) throw new OpRefused(problem);
  if (outcome.result.imageRequests.length > 0) throw new OpRefused('imageQuery is only read by insertNodes');
  const top = outcome.result.nodes[0];
  const cleaned = foreign ? top?.children[0] : top;
  if (!cleaned) throw new OpRefused('nothing usable was left after the checks');
  return cleaned;
}

/** A node's credit attributes, which a photo it shows must keep beside it. */
function creditOf(props: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of [...STOCK_CREDIT_ATTRS, 'title'] as const) {
    if (props && props[key] !== undefined) out[key] = props[key];
  }
  return out;
}

/**
 * The values an agent gives a placement, as `ProjectModel.setPlacementInputs` takes
 * them: null becomes undefined (back to the default), a colour's responsive map is
 * keyed by the holder page's breakpoint ids instead of the agent's keys. Refuses
 * what the model would accept but nothing would read or show rightly: an unknown
 * input, an event, a value on an input bound to data, an Unsplash photo (a
 * placement has nowhere to keep its credit). The model checks each value itself.
 */
function placementChanges(
  definition: { name: string; inputs: readonly InputDefinition[] },
  holder: PageModelType,
  values: Readonly<Record<string, unknown>>,
  bindings: Readonly<Record<string, unknown>> = {},
  allowReset = true,
): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  for (const [inputId, value] of Object.entries(values)) {
    const input = definition.inputs.find((candidate) => candidate.id === inputId);
    if (!input) {
      const known = definition.inputs.map((candidate) => `${candidate.id} (${candidate.name})`).join(', ') || 'none';
      throw new OpRefused(`${definition.name} has no input ${JSON.stringify(inputId)}; its inputs are ${known}`);
    }
    if (value === null) {
      if (!allowReset) throw new OpRefused(`${input.id}: null resets a value, and a new placement has none to reset; leave it out for the default`);
      changes[inputId] = undefined;
      continue;
    }
    if (bindings[`input.${inputId}`] !== undefined) {
      throw new OpRefused(`${input.id} is bound to data on this placement (the value from data wins), so a value set here would never show`);
    }
    changes[inputId] = agentValue(input, value, holder);
  }
  return changes;
}

/**
 * One value an agent gives an input (a placement's value or the input's default), as
 * stored: a colour's map from breakpoint keys to the ids of `page`. Refuses an event
 * and an Unsplash photo; the model checks the value against its type.
 */
function agentValue(input: InputDefinition, value: unknown, page: PageModelType): unknown {
  if (input.type === 'event') throw new OpRefused(`${input.id} is an event input: it holds no value`);
  const sources = input.type === 'image' ? [value] : input.type === 'gallery' && Array.isArray(value) ? value : [];
  for (const entry of sources) {
    const src = typeof entry === 'string' ? entry : isObj(entry) ? entry.src : undefined;
    if (typeof src === 'string' && isUnsplashPhotoUrl(src)) {
      throw new OpRefused(`${input.id}: an Unsplash photo needs its credit beside it, which a component cannot hold; upload the picture, or use an img with setProps`);
    }
  }
  return input.type === 'color' && isObj(value) ? colourMapFor(page, input.id, value) : value;
}

/**
 * The fields of a node inside a component that an input may be connected to, as the
 * editor's Make input offers them: its text, a link's address, a picture's source and
 * description, whether it shows, a style property, and an input of a component placed
 * inside it. Why not, or null.
 */
function connectRefusal(node: ComponentInstance, slot: string): string | null {
  const props = (node.props ?? {}) as Record<string, unknown>;
  if (slot === 'children') {
    return isTextNodeType(node.type) || typeof props.children === 'string' || typeof props.children === 'number'
      ? null
      : 'children: this node holds no text of its own (connect its text node, or a node that holds text)';
  }
  if (slot === 'href') return node.type === 'a' || typeof props.href === 'string' ? null : 'href: this node is no link';
  if (slot === 'src' || slot === 'alt') return node.type === 'img' ? null : `${slot}: this node is no img`;
  if (slot === 'visible') return null;
  if (slot.startsWith('style.')) {
    if (isTextNodeType(node.type)) return 'a text node has no style; connect its parent';
    return isAcceptedStyleKey(styleKeyFrom(slot.slice('style.'.length))) ? null : `${slot}: not a style property the editor supports`;
  }
  if (slot.startsWith('input.')) return isPlacementType(node.type) ? null : `${slot}: only a placed component has inputs`;
  return `${JSON.stringify(slot)} is not a field an input can set: children, href, src, alt, visible, style.<property>, or input.<id> on a placed component`;
}

/** The input types a field takes when an agent connects one (a nested placement's input: its own type, checked apart). */
function typesForSlot(slot: string): readonly string[] | undefined {
  if (slot === 'children') return ['text', 'number', 'richtext', 'date', 'choice'];
  if (slot === 'href') return ['link', 'file'];
  if (slot === 'src' || slot === 'alt') return ['image'];
  if (slot === 'visible') return ['toggle'];
  if (slot.startsWith('style.')) return ['text', 'number', 'color', 'choice', 'border', 'shadow', 'transition', 'cursor'];
  return undefined;
}

/** A free input id from a name ("Opening hours" -> "opening-hours", "-2" when taken). */
function inputIdFrom(name: string, taken: readonly InputDefinition[]): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'input';
  const ids = new Set(taken.map((input) => input.id));
  let id = base;
  for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
  return id;
}

/** A colour per breakpoint key, as the stored map per breakpoint id of the page the placement is on. */
function colourMapFor(page: PageModelType, inputId: string, value: Record<string, unknown>): Record<string, unknown> {
  const keyed = keyedBreakpoints(page);
  const out: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(value)) {
    const wanted = name.trim().toLowerCase();
    // A key first (what getPage shows), a frame's label only when no key matches.
    const breakpoint = keyed.find((b) => b.key.toLowerCase() === wanted) ?? keyed.find((b) => b.label.trim().toLowerCase() === wanted);
    if (!breakpoint) {
      const known = keyed.map((b) => b.key).join(', ') || 'none';
      throw new OpRefused(`${inputId}: unknown breakpoint ${JSON.stringify(name)}; this page has ${known}`);
    }
    out[breakpoint.id] = entry;
  }
  return out;
}

// ---------- refs ----------

interface RefSite {
  ref: string;
  /** Child indexes from the top-level node list down to the node. */
  path: number[];
}

/** Take every `ref` out of the input nodes (the validator would warn on it), remembering where it was. */
function stripRefs(nodes: unknown[]): { nodes: unknown[]; refs: RefSite[] } {
  const refs: RefSite[] = [];
  const walk = (raw: unknown, path: number[]): unknown => {
    if (!isObj(raw)) return raw;
    const { ref, ...rest } = raw;
    if (ref !== undefined) {
      if (typeof ref !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(ref)) {
        throw new OpRefused(`nodes${path.map((i) => `[${i}]`).join('.children')}: a ref is 1 to 64 letters, digits, _ or -`);
      }
      refs.push({ ref, path });
    }
    if (Array.isArray(rest.children)) rest.children = rest.children.map((c, i) => walk(c, [...path, i]));
    return rest;
  };
  return { nodes: nodes.map((n, i) => walk(n, [i])), refs };
}

/**
 * The validated node an input path became. With no refusing warning the shape is
 * the input's, apart from a leading text node where the input had text beside
 * children; that one is stepped over.
 */
function nodeAtPath(input: unknown[], output: GeneratedNodeSnapshot[], path: number[]): GeneratedNodeSnapshot | undefined {
  let inList: unknown[] = input;
  let outList: GeneratedNodeSnapshot[] = output;
  let found: GeneratedNodeSnapshot | undefined;
  for (const index of path) {
    const raw = inList[index];
    found = outList[index];
    if (!found || !isObj(raw)) return undefined;
    const rawChildren = Array.isArray(raw.children) ? raw.children : [];
    const text = isObj(raw.props) ? raw.props.children : undefined;
    const shifted = rawChildren.length > 0 && text !== undefined && found.children[0]?.type === TEXT_NODE_TYPE;
    inList = rawChildren;
    outList = shifted ? found.children.slice(1) : found.children;
  }
  return found;
}

/** Every node id in a tree snapshot, into `into`. */
function collectIds(tree: unknown, into: Set<string>, depth = 0): void {
  if (!isObj(tree) || depth > 500) return;
  if (typeof tree.id === 'string') into.add(tree.id);
  if (Array.isArray(tree.children)) for (const child of tree.children) collectIds(child, into, depth + 1);
}

// ---------- the gates over a whole result ----------

/** A node a write created or changed, on its page; without a nodeId, a node taken off the page. */
export interface TouchedNode {
  page: PageModelType;
  nodeId?: string;
}

/**
 * Why a place that draws one of the `edited` definitions, directly or through another
 * component, could no longer take it, or null. An edit inside a definition is judged on
 * the definition's own page, which says nothing about where the component is used.
 */
function definitionUseProblem(project: ProjectModelType, definitions: ComponentDefinitions, edited: ReadonlySet<string>): string | null {
  const drawing = new Set(edited);
  for (let size = 0; size !== drawing.size; ) {
    size = drawing.size;
    for (const [id, definition] of Object.entries(definitions)) {
      if (placedDefinitionIds(definition.page?.appComponentTree).some((placed) => drawing.has(placed))) drawing.add(id);
    }
  }
  const visit = (node: GateNode, ancestors: readonly string[], on: PageModelType): string | null => {
    const id = isPlacementType(node.type) ? node.props?.component : undefined;
    if (typeof id === 'string' && drawing.has(id)) {
      const problem = renderGateProblem(node, foreignContentOf(ancestors), definitions) ?? contentModelRefusal(definitions, id, ancestors);
      // The batch edited the component, so say where the use is that cannot take the edit.
      return problem && `the placement ${node.id} on page "${on.metadata.title}" (${on.id}) cannot take this change: ${problem}`;
    }
    for (const child of node.children ?? []) {
      const problem = visit(child, [...ancestors, node.type], on);
      if (problem) return problem;
    }
    return null;
  };
  for (const page of pagesOf(project)) {
    for (const root of [page.appComponentTree as ComponentInstance, ...(page.canvasNodes.values() as Iterable<ComponentInstance>)]) {
      const problem = visit(getSnapshot(root) as unknown as GateNode, [], page);
      if (problem) return problem;
    }
  }
  return null;
}

/**
 * Why a written project must not be stored, or null: a touched node a renderer
 * would drop something of (checked in the namespace it stands in), an edit inside
 * a definition (a removal included) that a use of it cannot take, a site over
 * the save size limit, or a snapshot the editor model refuses to read back.
 * Shared by a batch and by a generated page (src/lib/siteOps/generated.ts).
 */
export function projectGateProblem(project: ProjectModelType, touched: readonly TouchedNode[]): string | null {
  const { definitions } = project;
  const edited = new Set<string>();
  for (const { page, nodeId } of touched) {
    if (!isAlive(page)) continue; // its page was deleted by a later operation of the batch
    // A removal leaves nothing new to render, and what stays on the page was not written.
    if (nodeId !== undefined) {
      const node = page.findComponent(nodeId) as ComponentInstance | undefined;
      if (!node) continue; // removed by a later operation of the batch
      const problem = renderGateProblem(getSnapshot(node) as unknown as GateNode, foreignContentOf(ancestorTypes(page, node)), definitions);
      if (problem) return problem;
    }
    const owner = Array.from(project.components.values()).find((definition) => definition.page === page);
    if (owner) edited.add(owner.id as string);
  }
  const broken = edited.size > 0 ? definitionUseProblem(project, definitions, edited) : null;
  if (broken) return broken;
  const snapshot = getSnapshot(project);
  const bytes = JSON.stringify(snapshot).length;
  if (bytes > PROJECT_BODY_MAX_BYTES) return `the site would be ${bytes} bytes, over the limit of ${PROJECT_BODY_MAX_BYTES}`;
  try {
    ProjectModel.create(snapshot);
  } catch (err) {
    return `the editor model could not read the result (${err instanceof Error ? err.message.split('\n')[0] : 'invalid snapshot'})`;
  }
  return null;
}

// ---------- the batch ----------

/**
 * Apply `rawOps` to `project`. On success the project holds the change and the
 * caller saves it; on failure nothing of it is left on the project.
 */
export async function applyOperations(
  project: ProjectModelType,
  rawOps: unknown[],
  deps: ApplyDeps = {},
): Promise<ApplyOutcome> {
  // 1. The shape of every operation, before anything is applied.
  if (rawOps.length > MAX_BATCH_OPS) {
    return { ok: false, rejected: [{ index: MAX_BATCH_OPS, op: 'batch', reason: `at most ${MAX_BATCH_OPS} operations in one batch` }] };
  }
  const ops: Operation[] = [];
  const shapeRefusals: RejectedOperation[] = [];
  rawOps.forEach((raw, index) => {
    const parsed = OperationSchema.safeParse(raw);
    if (parsed.success) ops.push(parsed.data);
    else {
      const op = isObj(raw) && typeof raw.op === 'string' ? raw.op : 'unknown';
      const reason = parsed.error.issues
        .slice(0, 4)
        .map((issue) => `${issue.path.join('.') || 'operation'}: ${issue.message}`)
        .join('; ');
      shapeRefusals.push({ index, op, reason });
    }
  });
  if (shapeRefusals.length > 0) return { ok: false, rejected: shapeRefusals };

  // 2. Apply in order, each against the state the earlier ones left.
  const created: Record<string, string> = {};
  const summary: string[] = [];
  const touched: TouchedNode[] = [];
  const recorder = recordPatches(project);
  const refusedEdits = () => project.refusedComponents.filter((entry) => entry.edit).length;
  // The pages in the order the Pages panel lists them. Taking back a deletePage puts the
  // page back at the end of the map, so a refused batch restores this order too, on a
  // project loaded for the batch (the server's). On a project inside an editor's store
  // the reorder would clear the references the editor holds to the moved pages (the
  // page on screen, the selection), so there the order is left as the take-back puts it.
  const pageOrder = Array.from(project.pages.keys());
  const restoreOrder = (): void => {
    if (getRoot(project) === project) project.restorePageOrder(pageOrder);
  };
  const undo = (): void => {
    recorder.stop();
    recorder.undo();
    restoreOrder();
  };
  // Pages a deletePage removed, and every id that stood on them (left out of `created`).
  const deletedPages: DeletedPage[] = [];
  const goneIds = new Set<string>();

  // A shop part that leaves its control lands under a new id; the id it had stays good for
  // the rest of the batch, so a later operation need not know the new one.
  const renewed: Record<string, string> = {};
  const resolveId = (raw: string): string => {
    if (!raw.startsWith(REF_PREFIX)) return renewed[raw] ?? raw;
    const name = raw.slice(REF_PREFIX.length);
    const id = created[name];
    if (!id) throw new OpRefused(`${JSON.stringify(raw)} names no ref an earlier operation of this batch created`);
    return renewed[id] ?? id;
  };
  const claimRef = (ref: string | undefined, id: string): void => {
    if (ref === undefined) return;
    if (created[ref] !== undefined) throw new OpRefused(`the ref ${JSON.stringify(ref)} is used twice in this batch`);
    created[ref] = id;
  };
  /** The site's tokens and the ids a node already holds, which a style or rule an agent sets may refer to. */
  const tokensOf = (node: ComponentInstance): { theme: SiteTheme; held: ReadonlySet<string> } => ({
    theme: normalizeSiteSettings(project.siteSettings).theme,
    held: referencedIds(getSnapshot(node)),
  });
  const nodeFor = (rawId: string): Located => {
    const id = resolveId(rawId);
    const found = locate(project, id);
    if (!found) throw new OpRefused(`unknown node id ${JSON.stringify(rawId)}`);
    if (found.node.isViewportNode) throw new OpRefused(`${JSON.stringify(rawId)} is a breakpoint frame, not a node of the page`);
    return found;
  };
  const pageFor = (rawId: string): PageModelType => {
    const id = resolveId(rawId);
    const page = pagesOf(project).find((p) => p.id === id);
    if (!page) throw new OpRefused(`unknown page id ${JSON.stringify(rawId)}`);
    return page;
  };
  const definitionFor = (rawId: string) => {
    const definition = project.components.get(resolveId(rawId));
    if (!definition) throw new OpRefused(`unknown component id ${JSON.stringify(rawId)}; getSite lists the site's components`);
    return definition;
  };
  const placementsOfDefinition = (definitionId: string): Located[] => {
    const out: Located[] = [];
    const walk = (page: PageModelType, node: ComponentInstance) => {
      if (isPlacementType(node.type) && (node.props as { component?: unknown }).component === definitionId) out.push({ page, node });
      for (const child of node.children as ComponentInstance[]) walk(page, child);
    };
    for (const page of pagesOf(project)) {
      walk(page, page.appComponentTree as ComponentInstance);
      for (const floating of page.canvasNodes.values() as Iterable<ComponentInstance>) if (!floating.isViewportNode) walk(page, floating);
    }
    return out;
  };
  const targetFor = (page: PageModelType, to: { parentId: string; index?: number } | { siblingId: string; position: 'before' | 'after' }): InsertTarget => {
    if ('parentId' in to) {
      const parentId = resolveId(to.parentId);
      if (!page.findComponent(parentId)) throw new OpRefused(`unknown parent ${JSON.stringify(to.parentId)} on this page`);
      return { kind: 'parent', parentId, ...(to.index !== undefined ? { index: to.index } : {}) };
    }
    const siblingId = resolveId(to.siblingId);
    if (!page.findComponent(siblingId)) throw new OpRefused(`unknown sibling ${JSON.stringify(to.siblingId)} on this page`);
    return { kind: 'sibling', siblingId, position: to.position };
  };

  let currentIndex = 0;
  for (let index = 0; index < ops.length; index++) {
    const op = ops[index];
    currentIndex = index;
    const before = refusedEdits();
    try {
      summary.push(await applyOne(op));
      if (refusedEdits() > before) {
        const last = project.refusedComponents[project.refusedComponents.length - 1];
        throw new OpRefused(last?.reason ?? 'the editor took this edit back');
      }
    } catch (err) {
      undo();
      if (err instanceof OpRefused) {
        const skipped = ops.length - index - 1;
        const rejected: RejectedOperation[] = [{ index, op: op.op, reason: err.message }];
        if (skipped > 0) rejected.push({ index: index + 1, op: 'batch', reason: `${skipped} later operation(s) not applied: the batch stopped at operation ${index}` });
        return { ok: false, rejected };
      }
      throw err;
    }
  }

  // 3. The gates over the whole result.
  const problem = projectGateProblem(project, touched);
  recorder.stop();
  if (problem) {
    recorder.undo();
    restoreOrder();
    return { ok: false, rejected: [{ index: -1, op: 'batch', reason: problem }] };
  }
  // A shop part that left its control lives on under a renewed id: check that one.
  const kept = Object.fromEntries(Object.entries(created).filter(([, id]) => !goneIds.has(renewed[id] ?? id)));
  return { ok: true, created: kept, summary, deletedPages };

  // ---------- one operation ----------

  async function applyOne(op: Operation): Promise<string> {
    switch (op.op) {
      case 'createPage': {
        const page = project.createPage(op.title);
        if (op.slug !== undefined || op.description !== undefined) {
          const result = project.updatePageSettings(page.id, {
            title: op.title,
            slug: op.slug ?? page.slug,
            description: op.description ?? '',
          });
          if (!result.ok) throw new OpRefused(Object.values(result.errors).filter(Boolean).join(' '));
        }
        claimRef(op.ref, page.id);
        return `created page "${page.metadata.title}" at /${page.slug} (${page.id})`;
      }

      case 'updatePageSettings': {
        const page = project.pages.get(resolveId(op.pageId)) as PageModelType | undefined;
        if (!page) throw new OpRefused(`unknown page id ${JSON.stringify(op.pageId)}`);
        const result = project.updatePageSettings(page.id, {
          title: op.title ?? page.metadata.title,
          slug: op.slug ?? page.slug,
          description: op.description ?? page.metadata.description,
          ...(op.ogImage !== undefined ? { ogImage: op.ogImage } : {}),
          ...(op.noIndex !== undefined ? { noIndex: op.noIndex } : {}),
          ...(op.notFoundPage !== undefined ? { notFoundPage: op.notFoundPage } : {}),
        });
        if (!result.ok) throw new OpRefused(Object.values(result.errors).filter(Boolean).join(' '));
        return `updated the settings of page "${page.metadata.title}" (/${page.slug})`;
      }

      case 'deletePage': {
        // Only a page of the site: a component definition's page is never one (pageFor would find it).
        const pageId = resolveId(op.pageId);
        const page = project.pages.get(pageId) as PageModelType | undefined;
        if (!page) throw new OpRefused(`unknown page id ${JSON.stringify(op.pageId)}`);
        const refusal = project.pageDeleteRefusal(page.id);
        if (refusal === 'last_page') throw new OpRefused('the last page of a site cannot be deleted; create another page first');
        if (refusal === 'home_page') {
          throw new OpRefused('the home page cannot be deleted: the site serves it at its root address. Make another page the home page in the editor first, or change its content instead');
        }
        if (refusal) throw new OpRefused(`unknown page id ${JSON.stringify(op.pageId)}`);
        const { title } = page.metadata;
        const { slug } = page;
        const wasNotFoundPage = project.site.notFoundPageId === page.id;
        const pagesBefore = Array.from(project.pages.values(), (p) => p.slug);
        // The page shop links open (the first product page by slug, productPagePath).
        const wasProductPage = isProductPageSlug(slug) && productPagePath(pagesBefore) === `/${slug.slice(0, slug.lastIndexOf('/'))}`;
        goneIds.add(page.id);
        collectIds(getSnapshot(page.appComponentTree), goneIds);
        // removePage also clears the 404 page setting when it named this page, as in the editor.
        project.removePage(page.id);
        const trees = pagesOf(project).map((p) => getSnapshot(p.appComponentTree));
        const links = countLinksToPage(trees, { pageId, slug });
        const parts = [`deleted page "${title}" (/${slug}, ${pageId})`];
        if (wasNotFoundPage) parts.push('it was the page for unknown addresses, which now show the default not-found page');
        if (wasProductPage) {
          const next = productPagePath(Array.from(project.pages.values(), (p) => p.slug));
          parts.push(
            next
              ? `it was the product page; product links now open ${next}/<handle>`
              : 'it was the product page: product links on the site (shop grids, product cards) no longer open a product until a product page exists again',
          );
        }
        deletedPages.push({ index: currentIndex, pageId, slug, title });
        parts.push(
          links === 0
            ? wasProductPage
              ? 'no other link (a page link or a form) leads to it'
              : 'no link on the site leads to it'
            : `${links} link(s) on the site still lead to it (a link to its address now finds no page, a form sending visitors there shows its message instead): change or remove them`,
        );
        return parts.join('; ');
      }

      case 'insertNodes': {
        const page = pageFor(op.pageId);
        const parent = (op.parentId
          ? page.findComponent(resolveId(op.parentId))
          : page.appComponentTree) as ComponentInstance | undefined;
        if (!parent) throw new OpRefused(`unknown parent ${JSON.stringify(op.parentId)} on this page`);
        const closed = containerRefusal(parent);
        if (closed) throw new OpRefused(closed);

        const keyed = keyedBreakpoints(page);
        const { nodes: input, refs } = stripRefs(op.nodes);
        const site = siteContextFromSettings(project.site, project.metadata.title);
        const address = siteAddressOf(site);
        const outcome = validateGeneration(
          { nodes: input },
          {
            breakpoints: asBreakpointKeys(keyed),
            ...(deps.newId ? { newId: deps.newId } : {}),
            mapAddress: address || null,
            // An agent may use the site's tokens by reference, and no other --fc- name.
            theme: normalizeSiteSettings(project.siteSettings).theme,
            // A page draws one FX scene (src/lib/fxScene): none is inserted beside one.
            pageHasFxScene: holdsFxScene([page.appComponentTree as ComponentInstance]),
            // No preset under a button, link or the like the parent stands in (validate.ts).
            closedAncestor: closedAncestorOf(
              [page.appComponentTree as ComponentInstance, ...(page.canvasNodes.values() as Iterable<ComponentInstance>)],
              parent.id,
              'insert',
            ),
          },
        );
        if (!outcome.ok) throw new OpRefused(refusalOf(outcome));
        const problem = refusingWarnings(outcome.result.warnings);
        if (problem) throw new OpRefused(problem);

        let nodes = outcome.result.nodes;
        if (outcome.result.imageRequests.length > 0) {
          if (!deps.placeImages) throw new OpRefused('imageQuery cannot be resolved here; use findImages and set src with its credit');
          const placed = await deps.placeImages(nodes, outcome.result.imageRequests);
          if (placed.missing > 0) {
            throw new OpRefused(`${placed.missing} imageQuery photo(s) could not be found; use findImages and set src with its credit`);
          }
          nodes = placed.nodes;
        }

        for (const site of refs) {
          const node = nodeAtPath(input, nodes, site.path);
          if (!node) throw new OpRefused(`the ref ${JSON.stringify(site.ref)} could not be matched to an inserted node`);
          claimRef(site.ref, node.id);
        }

        const keyMap = breakpointKeyMap(keyed.map(({ id, label, minWidth }) => ({ id, label, minWidth })));
        const snapshots: ComponentSnapshotIn[] = nodes.map((n) => toEditorSnapshot(n, keyMap));
        snapshots.forEach((snapshot, i) => {
          const child = ComponentModel.create({ ...snapshot, parentId: parent.id }) as ComponentInstance;
          parent.addChild(child, op.index === undefined ? undefined : op.index + i);
          if (!parent.children.some((c: ComponentInstance) => c.id === child.id)) {
            throw new OpRefused(`<${parent.type}> refused node ${i} (${child.type})`);
          }
          touched.push({ page, nodeId: child.id });
        });
        return `inserted ${outcome.result.stats.nodeCount} node(s) into ${parent.id} on page "${page.metadata.title}"`;
      }

      case 'updateStyle': {
        const { page, node } = nodeFor(op.nodeId);
        if (isTextNodeType(node.type)) throw new OpRefused('a text node has no element to style; style its parent');
        if (isPlacementType(node.type)) throw new OpRefused('a component is styled in its definition, not on a placement');
        const property = styleKeyFrom(op.property.trim());
        if (!isAcceptedStyleKey(property)) throw new OpRefused(`style key ${JSON.stringify(op.property)} is not supported by the editor`);
        const keyed = keyedBreakpoints(page);
        const breakpointId = breakpointIdFor(keyed, op.breakpoint);
        let value: string | number | undefined;
        if (op.value === null || (typeof op.value === 'string' && op.value.trim() === '')) value = undefined;
        else {
          const cleaned = throughGenerator(
            node.type,
            { ...creditOf(node.props), style: { [property]: op.value } },
            foreignContentOf(ancestorTypes(page, node)),
            asBreakpointKeys(keyed),
            tokensOf(node),
          );
          const kept = (cleaned.props.style as Record<string, unknown> | undefined)?.[property];
          if (kept === undefined || isObj(kept)) throw new OpRefused(`the value of ${property} was not kept by the style rules`);
          value = kept as string | number;
        }
        if (op.state) {
          const result = node.setRuleStyle(op.state, property, value, breakpointId);
          if (!result.ok) throw new OpRefused(result.reason);
        } else {
          node.updateResponsiveStyle(property, value, breakpointId);
        }
        touched.push({ page, nodeId: node.id });
        const where = [op.breakpoint ? `on ${op.breakpoint}` : '', op.state ? `while ${op.state}` : ''].filter(Boolean).join(' ');
        return `${value === undefined ? 'removed' : 'set'} ${property} of ${node.id}${where ? ` ${where}` : ''}`;
      }

      case 'updateText': {
        const { page, node } = nodeFor(op.nodeId);
        const verdict = validateReviewOps([{ op: 'update_text', nodeId: node.id, text: op.text }], {
          breakpointKeys: keyedBreakpoints(page).map((b) => b.key),
          nodes: indexReviewTree(getSnapshot(node) as unknown as ReviewTreeNode),
        });
        const accepted = verdict.ops[0];
        if (!accepted || accepted.op !== 'update_text') throw new OpRefused(verdict.rejected[0]?.reason ?? 'the text was refused');
        node.setTextContent(accepted.text);
        touched.push({ page, nodeId: node.id });
        return `set the text of ${node.id}`;
      }

      case 'setProps': {
        const { page, node } = nodeFor(op.nodeId);
        if (isTextNodeType(node.type)) throw new OpRefused('a text node holds only its text');
        if (isPlacementType(node.type)) throw new OpRefused('a placement passes its values through the component definition');
        const setting: Record<string, unknown> = {};
        const removing: string[] = [];
        for (const [key, value] of Object.entries(op.props)) {
          // An FX scene is stored only after its own check, never as a loose prop.
          if (isFxSceneProp(key, node.type)) throw new OpRefused('fx is not set through setProps: setFxScene replaces the scene of an FX scene box, after its own check');
          if (key === CUSTOM_CODE_PROP) {
            throw new OpRefused('customCode is never set, changed or removed through setProps: a person saves custom code in the editor, and propose_custom_code writes a proposal for them to accept');
          }
          if (PROPS_NOT_SET_HERE.has(key)) throw new OpRefused(`${key} is not set through setProps`);
          if (value === null) removing.push(key);
          else setting[key] = value;
        }
        const patch: Record<string, unknown> = {};
        if (Object.keys(setting).length > 0) {
          // The photo's credit stays beside a photo source it does not replace.
          const keepsPhoto = setting.src === undefined || isSameUnsplashPhoto(setting.src, node.props?.src);
          const context = keepsPhoto ? creditOf(node.props) : {};
          const cleaned = throughGenerator(
            node.type,
            { ...context, ...setting },
            foreignContentOf(ancestorTypes(page, node)),
            asBreakpointKeys(keyedBreakpoints(page)),
            tokensOf(node),
          );
          for (const key of Object.keys(setting)) {
            if (cleaned.props[key] === undefined) throw new OpRefused(`the prop ${JSON.stringify(key)} was not kept by the attribute rules`);
            patch[key] = cleaned.props[key];
          }
          if (!keepsPhoto) {
            for (const key of [...STOCK_CREDIT_ATTRS, 'title'] as const) {
              if (setting[key] === undefined && node.props?.[key] !== undefined) patch[key] = undefined;
            }
          }
        }
        for (const key of removing) patch[key] = undefined;
        node.setProps(patch);
        touched.push({ page, nodeId: node.id });
        return `set ${Object.keys(setting).length} and removed ${removing.length} prop(s) of ${node.id}`;
      }

      case 'setFxScene': {
        const { page, node } = nodeFor(op.nodeId);
        if (!isFxScene(node.props, node.type)) {
          throw new OpRefused('this node is not an FX scene box; insertNodes places one ({"type":"div","preset":"fxScene","props":{"fx":{"preset":"..."}}})');
        }
        // The one reader the generator uses. What it would repair or leave out refuses the
        // operation: an agent is never handed a scene other than the one it wrote.
        const scene = readGeneratedFx(op.fx);
        if (!scene.ok) throw new OpRefused(scene.message);
        if (scene.notes.length > 0) throw new OpRefused(scene.notes.join(' '));
        node.setProps({ [FX_PROP]: scene.stored });
        touched.push({ page, nodeId: node.id });
        const layers = scene.stored.scene.layers.length;
        return `set the FX scene of ${node.id} (${layers} layer${layers === 1 ? '' : 's'}); the box's own background, shown where the scene is not drawn, is unchanged (updateStyle sets it)`;
      }

      case 'moveNode': {
        const { page, node } = nodeFor(op.nodeId);
        const target = targetFor(page, op.to);
        const refusal = page.dropRefusal(node.id, target);
        if (refusal) throw new OpRefused(refusal);
        const moved = page.moveTreeComponent(node.id, target);
        // The model lets a node move into an element a browser gives no children.
        const into = moved?.parentId ? (page.findComponent(moved.parentId) as ComponentInstance | undefined) : undefined;
        if (into && isVoidTag(into.type)) throw new OpRefused(`<${into.type}> cannot contain other nodes`);
        if (!moved) throw new OpRefused('the node cannot move there (the page root, a frame, or into itself)');
        // A shop part leaving its control lands renewed, under a new id: the old id (and every id that led to it) now names the new node.
        if (moved.id !== node.id) {
          for (const [from, to] of Object.entries(renewed)) if (to === node.id) renewed[from] = moved.id;
          renewed[node.id] = moved.id;
        }
        touched.push({ page, nodeId: moved.id });
        return moved.id === node.id ? `moved ${node.id}` : `moved ${node.id}, now a plain node ${moved.id} outside its shop control`;
      }

      case 'removeNode': {
        const { page, node } = nodeFor(op.nodeId);
        if (node.id === (page.appComponentTree as ComponentInstance).id) throw new OpRefused('the page root cannot be removed');
        const { id } = node; // read before the node is destroyed
        if (!page.deleteComponent(id)) throw new OpRefused('the node could not be removed');
        touched.push({ page });
        return `removed ${id}`;
      }

      case 'addRule': {
        const { page, node } = nodeFor(op.nodeId);
        if (isTextNodeType(node.type) || isPlacementType(node.type)) throw new OpRefused('this node holds no rules');
        const keyed = keyedBreakpoints(page);
        const known = new Set([BASE_KEY, ...keyed.map((b) => b.key.toLowerCase())]);
        for (const [property, value] of Object.entries(op.rule.style)) {
          if (!isObj(value)) continue;
          const unknown = Object.keys(value).find((k) => !known.has(k.toLowerCase()));
          if (unknown) throw new OpRefused(`${property}: unknown breakpoint ${JSON.stringify(unknown)}`);
        }
        // The validator needs an id to keep a rule; addRule mints the stored one.
        const draft = { id: 'draft', ...op.rule };
        const cleaned = throughGenerator(
          node.type,
          { ...creditOf(node.props), rules: [draft] },
          foreignContentOf(ancestorTypes(page, node)),
          asBreakpointKeys(keyed),
          tokensOf(node),
        );
        const keyMap = breakpointKeyMap(keyed.map(({ id, label, minWidth }) => ({ id, label, minWidth })));
        const rules = toEditorSnapshot(cleaned, keyMap).props?.rules;
        if (!Array.isArray(rules) || rules.length === 0) throw new OpRefused('the rule was not kept by the rule checks');
        for (const rule of rules as NewRule[]) {
          // The draft's id goes: addRule mints the stored one.
          const result = node.addRule({ ...rule, id: undefined } as NewRule);
          if (!result.ok) throw new OpRefused(result.reason);
        }
        touched.push({ page, nodeId: node.id });
        return `added the rule ${op.rule.selector} to ${node.id}`;
      }

      case 'setTheme': {
        const result = project.updateTheme(op.theme as unknown as SiteTheme);
        if (!result.ok) throw new OpRefused(result.errors.slice(0, 5).join('; '));
        return `replaced the theme (${op.theme.tokens.length} token(s))`;
      }

      case 'placeComponent': {
        const page = pageFor(op.pageId);
        const target: InsertTarget = op.to ? targetFor(page, op.to) : { kind: 'appTree' };
        const definitionId = resolveId(op.definitionId);
        if (!project.components.has(definitionId)) {
          throw new OpRefused(`unknown component id ${JSON.stringify(op.definitionId)}; getSite lists the site's components`);
        }
        // The model would put a target without a parent at the page root, and takes parents insertNodes refuses.
        // Not in the model's own refusal: an editor drop may turn a parent's text into a text node.
        const parentId = target.kind === 'sibling'
          ? (page.findComponent(target.siblingId) as ComponentInstance).parentId
          : target.kind === 'parent' ? target.parentId : (page.appComponentTree as ComponentInstance).id;
        const parent = parentId ? (page.findComponent(parentId) as ComponentInstance | undefined) : undefined;
        if (!parent) throw new OpRefused('that node has no parent to place beside it in; name a parent, or a node inside the page');
        const closed = containerRefusal(parent);
        if (closed) throw new OpRefused(closed);
        const definition = project.components.get(definitionId);
        if (!definition) throw new OpRefused(`unknown component id ${JSON.stringify(op.definitionId)}; getSite lists the site's components`);
        const changes = op.inputs ? placementChanges(definition, page, op.inputs, {}, false) : {};
        const result = project.placeComponent(page.id, definitionId, target);
        if (!result.ok) throw new OpRefused(result.message);
        if (Object.keys(changes).length > 0) {
          const set = project.setPlacementInputs(result.placement.id, changes);
          if (!set.ok) throw new OpRefused(set.message);
        }
        claimRef(op.ref, result.placement.id);
        touched.push({ page, nodeId: result.placement.id });
        const valued = Object.keys(changes).length;
        return `placed component ${op.definitionId} on page "${page.metadata.title}" (${result.placement.id})${valued > 0 ? ` with ${valued} value(s) of its own` : ''}`;
      }

      case 'createComponent': {
        const page = pageFor(op.pageId);
        const nodeIds = op.nodeIds.map((raw) => {
          const id = resolveId(raw);
          if (!page.findComponent(id)) throw new OpRefused(`unknown node id ${JSON.stringify(raw)} on this page`);
          return id;
        });
        const result = project.createComponentFromSelection(page.id, nodeIds, op.name);
        if (!result.ok) throw new OpRefused(result.message);
        claimRef(op.ref, result.definitionId);
        claimRef(op.placementRef, result.placement.id);
        touched.push({ page, nodeId: result.placement.id });
        const definitionPage = project.components.get(result.definitionId)!.page as PageModelType;
        return `made component "${op.name.trim()}" (${result.definitionId}, its page ${definitionPage.id}) from ${nodeIds.length} node(s); placement ${result.placement.id} takes their place, and the nodes keep their ids inside the component`;
      }

      case 'renameComponent': {
        const definition = definitionFor(op.definitionId);
        const before = definition.name;
        const result = project.renameDefinition(definition.id as string, op.name);
        if (!result.ok) throw new OpRefused(result.message);
        return `renamed component "${before}" to "${definition.name}"`;
      }

      case 'addComponentInput': {
        const definition = definitionFor(op.definitionId);
        const definitionId = definition.id as string;
        const page = definition.page as PageModelType;
        const { id: wantedId, default: wantedDefault, ...rest } = op.input;
        const id = wantedId ?? inputIdFrom(rest.name, definition.inputs);
        const input = { ...rest, id } as InputDefinition;
        if (wantedDefault !== undefined && wantedDefault !== null) input.default = agentValue(input, wantedDefault, page);
        if (!op.connect) {
          const result = project.addInput(definitionId, input);
          if (!result.ok) throw new OpRefused(result.message);
          touched.push({ page });
          return `added input ${id} (${input.type}) to "${definition.name}", connected to no field yet`;
        }
        const nodeId = resolveId(op.connect.nodeId);
        const node = page.findComponent(nodeId) as ComponentInstance | undefined;
        if (!node || node.isViewportNode) throw new OpRefused(`unknown node ${JSON.stringify(op.connect.nodeId)} inside "${definition.name}" (getPage with its pageId ${page.id} lists them)`);
        const slot = op.connect.slot;
        const refused = connectRefusal(node, slot);
        if (refused) throw new OpRefused(refused);
        if (!mayBindToSlot(input.type, slot)) throw new OpRefused(`a ${input.type} input cannot set ${slot}: an address takes an image, link or file input`);
        const fits = typesForSlot(slot);
        if (fits && !fits.includes(input.type)) throw new OpRefused(`${slot} takes a ${fits.join(', ')} input, not ${input.type}`);
        let inner: InputDefinition | undefined;
        if (slot.startsWith('input.')) {
          const innerDefinition = project.components.get(String(node.props?.component ?? ''));
          inner = innerDefinition?.inputs.find((candidate) => candidate.id === slot.slice('input.'.length));
          if (!inner) throw new OpRefused(`${slot}: the placed component has no such input`);
          if (inner.type !== input.type) throw new OpRefused(`${slot} is a ${inner.type} input, so the new input must be one too`);
        }
        // As the editor does: the field's current value becomes the default, unless one was given or it is null.
        if (wantedDefault === undefined) {
          const draft = inputDraftFor({ type: node.type, props: ((getSnapshot(node) as { props?: Record<string, unknown> }).props ?? {}), ...(inner ? { inner } : {}) }, slot, input.name, definition.inputs);
          if (draft.input.type === input.type && draft.input.default !== undefined) input.default = draft.input.default;
        }
        const result = project.makeInput(definitionId, node.id, slot, input, inputExpressionFor(input, slot));
        if (!result.ok) throw new OpRefused(result.message);
        touched.push({ page, nodeId: node.id });
        return `added input ${id} (${input.type}) to "${definition.name}", read by ${slot} of ${node.id}`;
      }

      case 'renameComponentInput': {
        const definition = definitionFor(op.definitionId);
        const result = project.renameInput(definition.id as string, op.inputId, op.name);
        if (!result.ok) throw new OpRefused(result.message);
        return `renamed input ${op.inputId} of "${definition.name}" to "${op.name.trim()}" (its id, values and connections stay)`;
      }

      case 'removeComponentInput': {
        const definition = definitionFor(op.definitionId);
        const definitionId = definition.id as string;
        if (!definition.inputs.some((input) => input.id === op.inputId)) throw new OpRefused(`"${definition.name}" has no input ${JSON.stringify(op.inputId)}`);
        const connections = project.inputConnectionCount(definitionId, op.inputId);
        const values = placementsOfDefinition(definitionId).filter(({ node }) => {
          const own = (node.props as { inputs?: Record<string, unknown> }).inputs;
          return (own !== undefined && own[op.inputId] !== undefined) || node.bindings?.[`input.${op.inputId}`] !== undefined;
        });
        const result = project.removeInput(definitionId, op.inputId);
        if (!result.ok) throw new OpRefused(result.message);
        touched.push({ page: definition.page as PageModelType });
        for (const { page } of values) touched.push({ page });
        const pages = new Set(values.map(({ page }) => page.id)).size;
        return `removed input ${op.inputId} of "${definition.name}" with ${connections} connection(s) inside it and the values of ${values.length} placement(s) on ${pages} page(s)`;
      }

      case 'setComponentInputDefault': {
        const definition = definitionFor(op.definitionId);
        const input = definition.inputs.find((candidate) => candidate.id === op.inputId);
        if (!input) throw new OpRefused(`"${definition.name}" has no input ${JSON.stringify(op.inputId)}`);
        const page = definition.page as PageModelType;
        const value = op.default === null ? undefined : agentValue(input, op.default, page);
        const result = project.setInputDefault(definition.id as string, input.id, value);
        if (!result.ok) throw new OpRefused(result.message);
        // Every use without its own value shows the new default: the gate judges them all.
        touched.push({ page });
        const showing = placementsOfDefinition(definition.id as string).filter(({ node }) => {
          const own = (node.props as { inputs?: Record<string, unknown> }).inputs;
          return (own === undefined || own[input.id] === undefined) && node.bindings?.[`input.${input.id}`] === undefined;
        }).length;
        return `${value === undefined ? 'removed the default of' : 'set the default of'} input ${input.id} of "${definition.name}"; ${showing} placement(s) show it`;
      }

      case 'setComponentInputs': {
        const { page, node } = nodeFor(op.nodeId);
        if (!isPlacementType(node.type)) throw new OpRefused('this node is not a component placement; setComponentInputs sets the values of one');
        const definitionId = (node.props as { component?: unknown }).component;
        const definition = typeof definitionId === 'string' ? project.components.get(definitionId) : undefined;
        if (!definition) throw new OpRefused('the component this placement shows no longer exists');
        const changes = placementChanges(definition, page, op.values, (node.bindings ?? {}) as Record<string, unknown>);
        const result = project.setPlacementInputs(node.id, changes);
        if (!result.ok) throw new OpRefused(result.message);
        touched.push({ page, nodeId: node.id });
        const reset = Object.values(changes).filter((value) => value === undefined).length;
        return `set ${Object.keys(changes).length - reset} and reset ${reset} value(s) of ${node.id}`;
      }
    }
  }
}

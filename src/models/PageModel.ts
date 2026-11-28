// src/models/PageModel.ts
import { defaultViewportSnapshots, hasViewport, repairBreakpointIds } from '@/lib/canvas/defaultViewports';
import {
  types,
  Instance,
  SnapshotIn,
  SnapshotOut,
  IAnyModelType,
  detach,
  getRoot,
  getParent,
  getSnapshot,
  hasParent,
} from 'mobx-state-tree';
import { v4 as uuidv4 } from 'uuid';
import ComponentModel, {
  ComponentInstance,
  ComponentSnapshotIn,
  CanvasNodeType,
  ComponentTypeEnum,
  type PropsRecord,
  createIntrinsicComponent,
  createFloatingCanvasComponent,
} from './ComponentModel';
import { isStickyCta } from '@/lib/stickyCta/stickyCta';
import { remapBehaviourRefs } from '@/lib/behaviour/format';
import { PRESETS, type PresetNode } from '@/lib/behaviour/presets';
import { renewCopyIds } from '@/lib/renderer/idRefs';
import {
  contentModelRefusal,
  definitionHoldsCustomCode,
  placedDefinitionIds,
  placementRefusal,
  type ComponentDefinitions,
} from '@/lib/components/definition';
import { PLACEMENT_TYPE, isPlacementType } from '@/lib/components/placement';
import type { InputDefinition } from '@/lib/components/inputs';
import { expandPage, literalPageRoots, type PageExpansion } from '@/lib/components/pageExpansion';
import { extractBreakpoints, type ComponentSnapshotLike } from '@/lib/renderer/server/componentSnapshot';
import type { ComponentNode } from '@/lib/renderer/publish/hydrateBindings';
import { getComponentEntry } from '@/lib/componentRegistry';
import { CUSTOM_CODE_PROP, hasCustomCode, parseCustomCode } from '@/lib/customCode/customCode';
import { CUSTOM_CODE_FALLBACK_TEXT } from '@/lib/customCode/fallbackText';
import { CLOSED_SHOP_PART_MESSAGE, INTERACTIVE_SHOP_PART_MESSAGE, LABEL_SHOP_PART_MESSAGE, REQUIRED_SHOP_PART_MESSAGE, buildShopParts, shopPartRefusal, holdsOutsidePart, holdsRequiredShopPart, nearestShopControlId, shopControlKindOf, withoutOutsideRoles, shopLocaleOf, withShopParts, type ShopTreeNode } from '@/lib/commerce/parts';
import type { ApplyOutcome, GenerationUndoRecord } from '@/lib/ai/pageGen/apply';
import { isVoidTag } from '@/lib/drag/voidTags';
import { DEFAULT_OG_TYPE, HEAD_LIMITS, parseOgType, storeHeadItems, type StoredHeadItem } from '@/lib/site/headItems';
import { bareTextRefusal, isTextNodeType } from '@/lib/renderer/textNode';

export type InsertTarget =
  | { kind: 'appTree' }
  // `index` (optional) inserts at a specific position in parent.children.
  // Omitted => append. Out-of-range => clamped.
  | { kind: 'parent'; parentId: string; index?: number }
  // Sibling-relative insertion. Resolves to the sibling's parent + sibling's
  // index (+1 for after). Keeps call sites that only know "put me next to X"
  // from having to look up the parent themselves.
  | { kind: 'sibling'; siblingId: string; position: 'before' | 'after' }
  | { kind: 'floating'; x: number; y: number };

// Walk a component tree to find a node by id.
function findComponentById(
  root: ComponentInstance | undefined,
  id: string,
): ComponentInstance | undefined {
  if (!root) return undefined;
  if (root.id === id) return root;
  for (const child of root.children) {
    const found = findComponentById(child as ComponentInstance, id);
    if (found) return found;
  }
  return undefined;
}

// Returns true if `candidateId` equals `node.id` or is the id of any descendant of `node`.
// Used to reject moves that would create a cycle (dropping a parent into its own child).
function isSelfOrDescendant(node: ComponentInstance, candidateId: string): boolean {
  if (node.id === candidateId) return true;
  for (const child of node.children) {
    if (isSelfOrDescendant(child as ComponentInstance, candidateId)) return true;
  }
  return false;
}

// Find a component anywhere on the page: the app tree, any floating element subtree,
// or a top-level canvasNodes entry (viewport / floating). Floating containers must be
// searchable as drop targets for nested-into-floating behaviour.
type PageLike = {
  appComponentTree: ComponentInstance;
  canvasNodes: { values: () => Iterable<ComponentInstance> };
};
function findComponentInPage(page: PageLike, id: string): ComponentInstance | undefined {
  const fromAppTree = findComponentById(page.appComponentTree, id);
  if (fromAppTree) return fromAppTree;
  for (const node of page.canvasNodes.values()) {
    const hit = findComponentById(node, id);
    if (hit) return hit;
  }
  return undefined;
}

/** The project around a page, whichever of its pages or definitions this is. */
/** A page that places a definition, as it expands now and as it would with the definition edited. */
export interface PlacingExpansion {
  pageId: string;
  /** What a person calls the page: its title, or a definition's name. */
  name: string;
  /** The name of the definition being edited, for naming an element inside a placement of it. */
  definition: string;
  before: PageExpansion;
  after: PageExpansion;
  /** A node of that page by id, for naming what an edit would stop. */
  findComponent(id: string): { displayName?: string } | undefined;
}

/**
 * A stored tree with the node of `subtree`'s id replaced by it whole, copying only the
 * path to it, or null when no node of the tree has the id.
 */
export function spliceSnapshot(node: ComponentSnapshotLike, subtree: { id: string }): ComponentSnapshotLike | null {
  if (node.id === subtree.id) return subtree as unknown as ComponentSnapshotLike;
  const children = (node.children ?? []) as ComponentSnapshotLike[];
  for (let index = 0; index < children.length; index++) {
    const next = spliceSnapshot(children[index], subtree);
    if (next) return { ...node, children: children.map((child, i) => (i === index ? next : child)) } as ComponentSnapshotLike;
  }
  return null;
}

function projectOf(page: object): { definitions: ComponentDefinitions } | undefined {
  let node: object = page;
  while (hasParent(node)) {
    node = getParent(node);
    if ('definitions' in node) return node as { definitions: ComponentDefinitions };
  }
  return undefined;
}

/** Reads a reusable component's tree by its id, for the shop part refusals that look inside a placement. */
function definitionTreeOf(page: object): (definitionId: string) => unknown {
  return (definitionId) => projectOf(page)?.definitions?.[definitionId]?.page?.appComponentTree;
}

/** The site language of the project around a page ('en' when it has none, such as a page on its own). */
function siteLanguageOf(page: object): string | undefined {
  let node: object = page;
  while (hasParent(node)) {
    node = getParent(node);
    if ('siteSettings' in node) return (node as { siteSettings?: { language?: string } }).siteSettings?.language;
  }
  return undefined;
}

/**
 * A shop control's parts (src/lib/commerce/parts.ts) as child nodes, in the site
 * language: a checkout arrives with its button, payment step and messages, every
 * one of them a node the designer styles. Nothing for any other node.
 */
function addShopParts(page: object, control: ComponentInstance): void {
  const kind = shopControlKindOf(control.props);
  if (!kind) return;
  for (const part of buildShopParts(kind, control.id, shopLocaleOf(siteLanguageOf(page)), 'snapshot')) {
    control.addChild(ComponentModel.create(part as ComponentSnapshotIn) as ComponentInstance);
  }
}

/**
 * moveTreeComponent's path for a node that has to be renewed as it moves (a shop
 * part leaving its control): the old node goes, its renewed snapshot lands at the
 * target. Returns the new node.
 */
function replaceAndMove(
  page: PageLike & { canvasNodes: { has(id: string): boolean; delete(id: string): boolean; set(id: string, node: ComponentInstance): unknown; get(id: string): ComponentInstance | undefined }; appComponentTree: unknown; updatedAt: Date },
  component: ComponentInstance,
  snapshot: ComponentSnapshotIn,
  target: InsertTarget,
  resolvedParentId: string | undefined,
  resolvedIndex: number | undefined,
): ComponentInstance | undefined {
  const appTree = page.appComponentTree as ComponentInstance;
  const previousParentId = component.parentId as string | undefined;
  const newParent = target.kind === 'appTree' ? appTree : resolvedParentId ? findComponentInPage(page, resolvedParentId) : undefined;
  if (target.kind !== 'floating' && !newParent) return undefined;
  // Within the same parent, the index was already adjusted for the node leaving.
  let index = resolvedIndex;
  if (newParent && typeof index === 'number' && previousParentId === newParent.id) {
    const at = newParent.children.findIndex((c: ComponentInstance) => c.id === component.id);
    if (at !== -1 && at < index) index -= 1;
  }
  const previousParent = previousParentId ? findComponentInPage(page, previousParentId) : undefined;
  if (previousParent) previousParent.removeChild(component.id);
  else if (page.canvasNodes.has(component.id)) page.canvasNodes.delete(component.id);
  if (target.kind === 'floating') {
    const floating = ComponentModel.create({
      ...snapshot,
      parentId: undefined,
      canvasNodeType: CanvasNodeType.FLOATING_ELEMENT,
      canvasX: Math.round(target.x),
      canvasY: Math.round(target.y),
    } as ComponentSnapshotIn);
    page.canvasNodes.set(floating.id, floating);
    previousParent?.collapseTextChild();
    page.updatedAt = new Date();
    return page.canvasNodes.get(floating.id);
  }
  const node = ComponentModel.create({ ...snapshot, parentId: newParent!.id, canvasNodeType: CanvasNodeType.COMPONENT } as ComponentSnapshotIn);
  newParent!.addChild(node as ComponentInstance, index);
  if (previousParent && previousParent.id !== newParent!.id) previousParent.collapseTextChild();
  page.updatedAt = new Date();
  return node as ComponentInstance;
}

/** The id of the definition this page belongs to, when it is one's. */
function owningDefinition(page: object): string | undefined {
  if (!hasParent(page)) return undefined;
  const parent: object = getParent(page);
  return 'page' in parent && parent.page === page ? (parent as unknown as { id: string }).id : undefined;
}

/** The tags from `parent` up to the root, the parent's first. */
function tagsUpFrom(page: PageLike, parent: ComponentInstance): string[] {
  const tags: string[] = [];
  let node: ComponentInstance | undefined = parent;
  while (node) {
    tags.push(node.type);
    node = node.parentId ? findComponentInPage(page, node.parentId) : undefined;
  }
  return tags;
}

/** Why a placement of this definition may not land inside `parent` on this page. */
function placementDropRefusal(page: PageLike, definitionId: string, parent: ComponentInstance): string | undefined {
  const definitions = projectOf(page)?.definitions;
  if (!definitions) return undefined;
  return placementRefusal(definitions, owningDefinition(page), definitionId)
    ?? contentModelRefusal(definitions, definitionId, tagsUpFrom(page, parent))
    // A component holding a custom code block follows the block's own placement rule (D123).
    ?? (definitionHoldsCustomCode(definitions, definitionId) ? customCodeParentRefusal(page, parent) : undefined)
    ?? undefined;
}

/** Where an insert lands, the app tree when the target is gone. */
function insertPlace(page: PageLike, target: InsertTarget): { parent: ComponentInstance; index?: number } {
  let parent: ComponentInstance | undefined;
  let index: number | undefined;
  if (target.kind === 'appTree') {
    parent = page.appComponentTree;
  } else if (target.kind === 'parent') {
    parent = findComponentInPage(page, target.parentId);
    index = target.index;
  } else if (target.kind === 'sibling') {
    const sibling = findComponentInPage(page, target.siblingId);
    if (sibling?.parentId) {
      parent = findComponentInPage(page, sibling.parentId);
      if (parent) {
        const siblingIdx = parent.children.findIndex((c: ComponentInstance) => c.id === sibling.id);
        index = target.position === 'before' ? siblingIdx : siblingIdx + 1;
      }
    }
  }
  if (parent) return { parent, index };
  console.warn('[PageModel] Insert target parent not found, falling back to appTree');
  return { parent: page.appComponentTree };
}

/** The element `target` would place a node inside; undefined for the canvas or a target that is gone. */
function targetParent(page: PageLike, target: InsertTarget): ComponentInstance | undefined {
  if (target.kind === 'appTree') return page.appComponentTree;
  if (target.kind === 'parent') return findComponentInPage(page, target.parentId);
  if (target.kind === 'sibling') {
    const parentId = findComponentInPage(page, target.siblingId)?.parentId;
    return parentId ? findComponentInPage(page, parentId) : undefined;
  }
  return undefined;
}

/** Elements whose clicks a custom code block's frame would take, or that hold only phrasing content. */
const CUSTOM_CODE_CLOSED_TAGS: ReadonlySet<string> = new Set(['a', 'button', 'label', 'summary', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

/** Whether this stored subtree holds a custom code block (a node with a `customCode` key), at any depth. */
function holdsCustomCodeBlock(node: unknown): boolean {
  const stack: unknown[] = [node];
  while (stack.length > 0) {
    const current = stack.pop() as { props?: unknown; children?: unknown } | null;
    if (!current || typeof current !== 'object') continue;
    if (hasCustomCode(current.props)) return true;
    if (Array.isArray(current.children)) stack.push(...current.children);
  }
  return false;
}

/**
 * Why a node holding a custom code block may not go into `parent` (plan D123, security review 2 R2-L2): never under a
 * link, a button or the like, whose clicks its frame would take, and never inside another block, whose elements are
 * that block's fallback. Checked for every move and drop, so a block proposed in a good place cannot be moved to a
 * bad one afterwards, by an agent's moveNode or a person's drag.
 */
function customCodeDropRefusal(page: PageLike, component: ComponentInstance, parent: ComponentInstance): string | undefined {
  if (!holdsCustomCodeBlock(getSnapshot(component))) return undefined;
  return customCodeParentRefusal(page, parent);
}

/** Why a custom code block may not stand inside `parent` (see customCodeDropRefusal), or undefined. */
export function customCodeParentRefusal(page: PageLike, parent: ComponentInstance): string | undefined {
  for (let node: ComponentInstance | undefined = parent; node; node = node.parentId ? findComponentInPage(page, node.parentId) : undefined) {
    const tag = String(node.type).toLowerCase();
    if (CUSTOM_CODE_CLOSED_TAGS.has(tag)) return `A custom code block cannot go inside <${tag}>: its frame would take the clicks meant for it. Drop it outside.`;
    if (hasCustomCode(node.props)) return 'A custom code block cannot go inside another custom code block, whose elements are its fallback. Drop it outside.';
  }
  return undefined;
}

/** Why `component` may not go to `target`, in words for the person dragging it. */
function dropRefusalFor(page: PageLike, component: ComponentInstance, target: InsertTarget): string | undefined {
  const isText = isTextNodeType(component.type);
  if (isText && target.kind === 'floating') return 'Text stays inside an element. Drop it next to other content.';
  const parent = targetParent(page, target);
  if (!parent) return undefined;
  if (isTextNodeType(parent.type)) return 'Text cannot hold other elements. Drop this next to it instead.';
  if (isPlacementType(parent.type)) return 'A component holds no children. Edit it, or drop this next to it instead.';
  if (isText) return bareTextRefusal(parent.type);
  const codeRefusal = customCodeDropRefusal(page, component, parent);
  if (codeRefusal) return codeRefusal;
  for (const definitionId of placedDefinitionIds(getSnapshot(component))) {
    const refusal = placementDropRefusal(page, definitionId, parent);
    if (refusal) return refusal;
  }
  return undefined;
}


// SEO and metadata model
const PageMetadataModel = types.model('PageMetadata', {
  title: types.string,
  description: types.optional(types.string, ''),
  keywords: types.optional(types.array(types.string), []),
  ogTitle: types.optional(types.string, ''),
  ogDescription: types.optional(types.string, ''),
  ogImage: types.optional(types.string, ''),
  canonicalUrl: types.optional(types.string, ''),
  // Keep this page out of search engines: a robots noindex meta tag on the
  // published page, and left out of the site's sitemap.xml.
  noIndex: types.optional(types.boolean, false),
  // The Open Graph content type (`og:type`): website, article, book or profile. Stored as
  // text so a value a later build adds never stops a page loading; parseOgType reads it
  // and anything else is `website`.
  ogType: types.optional(types.string, DEFAULT_OG_TYPE),
  // The page's own head items (src/lib/site/headItems.ts): a frozen list, replaced as a whole,
  // kept as stored whether valid or not and read only through parseHeadItem. Nothing is
  // emitted from it until slice H2.
  head: types.optional(types.frozen<StoredHeadItem[]>(), []),
  // Set when the page was created from a legal page template
  // (src/lib/legal/templates.ts): 'impressum', 'privacy' or 'terms'. The
  // editor then shows a "template, not legal advice" banner above it (never
  // published), and the Site settings, the publish warning and the consent
  // banner find the page by it. Empty for every other page.
  legalTemplate: types.optional(types.enumeration('LegalTemplate', ['', 'impressum', 'privacy', 'terms']), ''),
});

// Stage 1 (base) – fields without circular references
const PageBase = types.model('Page', {
  // Identity
  id: types.identifier,
  slug: "",

  // Metadata
  metadata: PageMetadataModel,

  // Timestamps
  createdAt: types.optional(types.Date, () => new Date()),
  updatedAt: types.optional(types.Date, () => new Date()),
});

// Stage 2 – add late-bound / potentially circular fields
// Framer-style unified node architecture
const PageWithComponents = PageBase.props({
  // Single responsive app component tree (deployable)
  appComponentTree: types.late((): IAnyModelType => ComponentModel),
  
  // All canvas nodes - unified collection (Framer-style)
  // Includes viewport nodes, floating elements, etc.
  canvasNodes: types.optional(types.map(ComponentModel), {}),
});


/** Tells the editor, when there is one, why a shop edit was refused. */
function refuseShopEdit(self: unknown, message: string): void {
  try {
    getRoot<{ editorUI?: { setEditorNotice?: (notice: { kind: 'refused'; message: string }) => void } }>(self as never).editorUI?.setEditorNotice?.({ kind: 'refused', message });
  } catch {
    // No editor around this tree: the refusal is the answer.
  }
}

/** The node and its ancestors, nearest first. */
function ancestorChain(self: unknown, start: ComponentInstance | undefined): ComponentInstance[] {
  const out: ComponentInstance[] = [];
  for (let node = start; node && !out.includes(node); ) {
    out.push(node);
    const parentId = node.parentId as string | undefined;
    node = parentId ? findComponentInPage(self as never, parentId) : undefined;
  }
  return out;
}

/**
 * The registry entry's default children (a Form arrives with its fields and
 * submit button), created fresh with their own ids, one level deep per entry
 * and recursively for entries that declare their own.
 */
function addRegistryDefaultChildren(parent: ComponentInstance, ids: readonly string[] | undefined, depth = 0): void {
  if (!ids || depth > 4) return;
  for (const childId of ids) {
    const childEntry = getComponentEntry(childId);
    if (!childEntry) continue;
    const child = createIntrinsicComponent(`${childEntry.id}-${uuidv4()}`, childEntry.htmlType, childEntry.defaultProps);
    child.setLabel(childEntry.label);
    addRegistryDefaultChildren(child, childEntry.defaultChildren, depth + 1);
    parent.addChild(child);
  }
}

/** A preset's nodes as one snapshot, each child knowing its parent: a subtree created whole bypasses addChild. */
function presetSnapshot(node: PresetNode, parentId?: string): ComponentSnapshotIn {
  return {
    id: node.id,
    type: node.type as ComponentSnapshotIn['type'],
    componentType: ComponentTypeEnum.HOST,
    props: node.props as PropsRecord,
    ...(node.label ? { label: node.label } : {}),
    ...(parentId ? { parentId } : {}),
    ...(node.children ? { children: node.children.map((child) => presetSnapshot(child, node.id)) } : {}),
  };
}

/**
 * A fresh use of a preset, named after its palette entry. The seed is short because it
 * starts every id the preset writes, and lower case because it starts state ids.
 */
const presetSeed = (entryId: string): string => `${entryId.toLowerCase()}-${uuidv4().slice(0, 8)}`;

/** The page's sticky call to action bar, if it has one (depth first). */
function findStickyCta(node: ComponentInstance): ComponentInstance | undefined {
  if (isStickyCta(node.props)) return node;
  for (const child of node.children as ComponentInstance[]) {
    const found = findStickyCta(child);
    if (found) return found;
  }
  return undefined;
}

const PageModel = PageWithComponents
  .views(self => ({
  /** True for a definition's page, which is never a document of its own. */
  get isDefinitionPage(): boolean {
    return owningDefinition(self) !== undefined;
  },

  /** Why a moved node may not land on `target`, or undefined when it may. */
  dropRefusal(componentId: string, target: InsertTarget): string | undefined {
    const component = findComponentInPage(self, componentId);
    return component ? dropRefusalFor(self, component, target) : undefined;
  },

  /** Why a new custom code block may not go to `target` (the placement rule of D123), or undefined; for the reason. */
  customCodeInsertRefusal(target: InsertTarget): string | undefined {
    if (target.kind === 'floating') return 'A custom code block goes inside the page, not on the canvas.';
    const parent = targetParent(self, target);
    return parent ? customCodeParentRefusal(self, parent) : undefined;
  },

  /** Why a placement of this definition may not go to `target`, or undefined. */
  placementRefusal(definitionId: string, target: InsertTarget): string | undefined {
    const parent = targetParent(self, target);
    if (parent && (isTextNodeType(parent.type) || isPlacementType(parent.type))) {
      return 'Text and components hold no children. Drop this next to them instead.';
    }
    const page: PageLike = self as unknown as PageLike;
    return placementDropRefusal(page, definitionId, parent ?? page.appComponentTree);
  },
  }))
  .actions(self => ({
  // Update page metadata
  //
  // Field by field from the model's own keys, never Object.assign: that would treat a
  // `__proto__` key of the update as the prototype setter. `head` is copied safely and capped
  // (HEAD_LIMITS.pageItems), `ogType` is read through parseOgType. Returns what the cap dropped.
  updateMetadata(metadata: Partial<SnapshotIn<typeof PageMetadataModel>>): { headDropped: number } {
    let headDropped = 0;
    for (const key of Object.keys(PageMetadataModel.properties) as Array<keyof typeof PageMetadataModel.properties>) {
      if (!Object.hasOwn(metadata, key)) continue;
      const value = (metadata as Record<string, unknown>)[key];
      if (key === 'head') {
        const written = storeHeadItems(value, HEAD_LIMITS.pageItems);
        headDropped = written.overCap + written.unreadable;
        self.metadata.head = written.items;
      } else if (key === 'ogType') {
        self.metadata.ogType = parseOgType(value);
      } else {
        (self.metadata as unknown as Record<string, unknown>)[key] = value;
      }
    }
    self.updatedAt = new Date();
    return { headDropped };
  },

  // Set the URL slug. Caller is responsible for the slug rules and collision
  // checks within the project: ProjectModel.setPageSlug and
  // ProjectModel.updatePageSettings wrap this with that guarantee.
  setSlug(slug: string) {
    self.slug = slug;
    self.updatedAt = new Date();
  },
  
  // Set app component tree (deployable responsive app)
  setAppComponentTree(component: ComponentInstance | SnapshotIn<typeof ComponentModel>) {
    // A failed placement at the root would leave the page with no root at all.
    if (String(component.type).startsWith('#')) {
      console.warn('[PageModel] a page or definition root is an element');
      return;
    }
    self.appComponentTree = component;
    self.updatedAt = new Date();
  },
  
  // Unified canvas node management (Framer-style)
  /**
   * Give a page without breakpoint frames the three default ones
   * (src/lib/canvas/defaultViewports.ts). No-op when it has any frame.
   * Returns true when frames were added.
   */
  ensureDefaultViewports(): boolean {
    if (hasViewport(self.canvasNodes.values() as Iterable<{ canvasNodeType?: unknown }>)) return false;
    for (const [id, node] of Object.entries(defaultViewportSnapshots(repairBreakpointIds(self.id)))) {
      self.canvasNodes.set(id, node);
    }
    self.updatedAt = new Date();
    return true;
  },

  addCanvasNode(node: ComponentInstance | ComponentSnapshotIn) {
    self.canvasNodes.set(node.id, node);
    self.updatedAt = new Date();
    return self.canvasNodes.get(node.id)!;
  },
  
  removeCanvasNode(nodeId: string) {
    self.canvasNodes.delete(nodeId);
    self.updatedAt = new Date();
  },
  
  updateCanvasNode(nodeId: string, updates: Partial<ComponentSnapshotIn>) {
    const node = self.canvasNodes.get(nodeId);
    if (node) {
      Object.assign(node, updates);
      self.updatedAt = new Date();
    }
  },

  // Create a new component from the registry and insert it at the requested target.
  // Returns the created component so callers can select it.
  insertRegistryComponent(componentId: string, target: InsertTarget): ComponentInstance | undefined {
    const entry = getComponentEntry(componentId);
    if (!entry) {
      console.warn(`[PageModel] Unknown component id: ${componentId}`);
      return undefined;
    }

    // The sticky call to action is a page-level bar (src/lib/stickyCta): at
    // most one per page, always at the end of the page, wherever it was
    // dropped. A second drop selects the existing bar instead.
    if (isStickyCta(entry.defaultProps)) {
      if (owningDefinition(self)) {
        console.warn('[PageModel] a sticky bar is one per page, so a definition cannot hold it');
        return undefined;
      }
      const appTree = self.appComponentTree as ComponentInstance | undefined;
      if (!appTree) return undefined;
      const existing = findStickyCta(appTree);
      if (existing) return existing;
      const bar = createIntrinsicComponent(`${entry.id}-${uuidv4()}`, entry.htmlType, entry.defaultProps);
      bar.setLabel(entry.label);
      appTree.addChild(bar);
      self.updatedAt = new Date();
      return bar;
    }

    const preset = entry.preset ? presetSnapshot(PRESETS[entry.preset](presetSeed(entry.id))) : undefined;

    if (preset && target.kind === 'floating') {
      const floating = ComponentModel.create({
        ...preset,
        label: entry.label,
        canvasNodeType: CanvasNodeType.FLOATING_ELEMENT,
        canvasX: Math.round(target.x),
        canvasY: Math.round(target.y),
        canvasScale: 1,
      });
      self.canvasNodes.set(floating.id, floating);
      self.updatedAt = new Date();
      return self.canvasNodes.get(floating.id);
    }

    if (target.kind === 'floating') {
      const floating = createFloatingCanvasComponent(
        `${entry.id}-${uuidv4()}`,
        entry.htmlType,
        entry.defaultProps,
        Math.round(target.x),
        Math.round(target.y),
      );
      floating.setLabel(entry.label);
      addRegistryDefaultChildren(floating, entry.defaultChildren);
      addShopParts(self, floating);
      self.canvasNodes.set(floating.id, floating);
      self.updatedAt = new Date();
      return self.canvasNodes.get(floating.id);
    }

    const child = preset
      ? ComponentModel.create({ ...preset, label: entry.label })
      : createIntrinsicComponent(`${entry.id}-${uuidv4()}`, entry.htmlType, entry.defaultProps);
    if (!preset) {
      child.setLabel(entry.label);
      addRegistryDefaultChildren(child, entry.defaultChildren);
      addShopParts(self, child);
    }

    const { parent, index } = insertPlace(self, target);
    if (isTextNodeType(parent.type) || isPlacementType(parent.type)) {
      console.warn('[PageModel] Insert target is a text node or a placement, which hold no children');
      return undefined;
    }
    const refusal = shopPartRefusal(getSnapshot(child) as never, ancestorChain(self, parent), definitionTreeOf(self));
    if (refusal) {
      refuseShopEdit(self, refusal);
      return undefined;
    }

    parent.addChild(child, index);
    self.updatedAt = new Date();
    return child;
  },

  // A sandboxed custom code block (docs/plans/2026-11-02-sandboxed-custom-code.md, slice C4,
  // D101 and D102): a `div` whose `customCode` is null until its code is saved through the
  // guarded route, holding one paragraph of fallback in the site language. One action, so one
  // undo step. In the page's tree only, inside or after the selection: never floating, and never
  // where a shop control would refuse it. Returns the block so the caller can select it.
  // `proposal` (the agent's propose operation, D7 and D122) makes it a proposal block: it names
  // a proposal row instead of null, which every renderer reads as "no hash", so the fallback shows.
  insertCustomCodeBlock(target: InsertTarget, proposal?: { proposal: string; title: string }): ComponentInstance | undefined {
    if (target.kind === 'floating') return undefined;
    let value: { proposal: string; title: string } | null = null;
    if (proposal) {
      const parsed = parseCustomCode({ proposal: proposal.proposal, title: proposal.title });
      if (!parsed.ok || parsed.value.kind !== 'proposal') return undefined;
      value = { proposal: parsed.value.proposal, title: parsed.value.title };
    }
    const { parent, index } = insertPlace(self, target);
    if (isTextNodeType(parent.type) || isPlacementType(parent.type) || isVoidTag(String(parent.type))) {
      console.warn('[PageModel] a custom code block needs a parent that holds children');
      return undefined;
    }
    const placement = customCodeParentRefusal(self, parent);
    if (placement) {
      console.warn(`[PageModel] ${placement}`);
      return undefined;
    }
    const locale = shopLocaleOf(siteLanguageOf(self));
    const id = uuidv4();
    const block = createIntrinsicComponent(`custom-code-${id}`, 'div', {
      [CUSTOM_CODE_PROP]: value,
      style: { width: '100%', minHeight: '240px', position: 'relative' },
    });
    block.setLabel('Custom code');
    block.addChild(createIntrinsicComponent(`custom-code-fallback-${id}`, 'p', { children: CUSTOM_CODE_FALLBACK_TEXT[locale] }));
    const refusal = shopPartRefusal(getSnapshot(block) as never, ancestorChain(self, parent), definitionTreeOf(self));
    if (refusal) {
      refuseShopEdit(self, refusal);
      return undefined;
    }
    parent.addChild(block, index);
    self.updatedAt = new Date();
    return block;
  },

  // Place a reusable component. The caller, ProjectModel.placeComponent, has the
  // definition and gives the reason for a refusal; this writes the node.
  insertPlacement(definitionId: string, target: InsertTarget): ComponentInstance | undefined {
    const id = `component-${uuidv4()}`;
    if (target.kind === 'floating') {
      const floating = createFloatingCanvasComponent(id, PLACEMENT_TYPE as never, { component: definitionId }, Math.round(target.x), Math.round(target.y));
      self.canvasNodes.set(floating.id, floating);
      self.updatedAt = new Date();
      return self.canvasNodes.get(floating.id);
    }
    const { parent, index } = insertPlace(self, target);
    const placement = createIntrinsicComponent(id, PLACEMENT_TYPE as never, { component: definitionId });
    const refusal = shopPartRefusal(getSnapshot(placement) as never, ancestorChain(self, parent), definitionTreeOf(self));
    if (refusal) {
      refuseShopEdit(self, refusal);
      return undefined;
    }
    parent.addChild(placement, index);
    self.updatedAt = new Date();
    return placement;
  },

  // ---------- AI PAGE GENERATION (one action = one history entry) ----------
  //
  // Apply validated, breakpoint-id-keyed snapshots from /api/ai/generate-page.
  // `replace` swaps the target for the generated nodes at the same position
  // (the app-tree root keeps itself and swaps its children instead); `insert`
  // appends them inside the target. Returns the record revertGeneration needs.
  // Fails without mutating anything when the target is gone or unsuitable,
  // so a selection that changed while the model was working can never
  // receive nodes meant for another component.
  applyGeneratedNodes(
    mode: 'replace' | 'insert',
    targetId: string,
    snapshots: ComponentSnapshotIn[],
    generationId: string,
  ): ApplyOutcome<GenerationUndoRecord> {
    if (snapshots.length === 0) return { ok: false, reason: 'Nothing to insert.' };
    const target = findComponentInPage(self, targetId);
    if (!target) {
      return { ok: false, reason: 'The selected component no longer exists on this page.' };
    }
    if (target.isViewportNode) {
      return { ok: false, reason: 'Select a component inside the page, not a breakpoint frame.' };
    }
    const appTree = self.appComponentTree as ComponentInstance;
    const insertedIds = snapshots.map(s => s.id as string);

    // A generated shop control gets its parts like a dropped one (src/lib/commerce/parts.ts).
    const locale = shopLocaleOf(siteLanguageOf(self));
    const createAll = (parentId: string) =>
      snapshots.map(s => ComponentModel.create(withShopParts({ ...s, parentId } as ShopTreeNode, locale, 'snapshot') as ComponentSnapshotIn) as ComponentInstance);

    if (mode === 'insert') {
      if (isVoidTag(target.type) || isTextNodeType(target.type) || target.props?.['data-component-kind']) {
        return { ok: false, reason: 'The selected component cannot contain other components.' };
      }
      if (typeof target.props?.children === 'string') {
        return { ok: false, reason: 'The selected component holds text; select a container instead.' };
      }
      const closed = snapshots.map((snapshot) => shopPartRefusal(snapshot as never, ancestorChain(self, target), definitionTreeOf(self))).find(Boolean);
      if (closed) return { ok: false, reason: closed };
      createAll(target.id).forEach(child => target.addChild(child));
      self.updatedAt = new Date();
      return { ok: true, value: { kind: 'insert', generationId, pageId: self.id, parentId: target.id, insertedIds } };
    }

    if (target.id === appTree.id) {
      const previousChildren = appTree.children.map(
        (c: ComponentInstance) => getSnapshot(c) as ComponentSnapshotIn,
      );
      appTree.clearChildren();
      createAll(appTree.id).forEach(child => appTree.addChild(child));
      self.updatedAt = new Date();
      return {
        ok: true,
        value: { kind: 'replaceRootChildren', generationId, pageId: self.id, rootId: appTree.id, previousChildren, insertedIds },
      };
    }

    const parent = target.parentId ? findComponentInPage(self, target.parentId) : undefined;
    if (!parent) {
      return { ok: false, reason: 'Only components inside the page can be replaced; select one in a breakpoint frame.' };
    }
    // Replacing a required shop part (or a wrapper holding one) would remove it.
    const targetAncestors: ComponentInstance[] = [];
    for (let id: string | undefined = parent.id; id; ) {
      const node = findComponentInPage(self, id);
      if (!node || targetAncestors.includes(node)) break;
      targetAncestors.push(node);
      id = node.parentId as string | undefined;
    }
    if (holdsRequiredShopPart(target, targetAncestors)) return { ok: false, reason: REQUIRED_SHOP_PART_MESSAGE };
    // The same placement check insert mode runs, against the parent the replacement lands in.
    const misplaced = snapshots.map((snapshot) => shopPartRefusal(snapshot as never, targetAncestors, definitionTreeOf(self))).find(Boolean);
    if (misplaced) return { ok: false, reason: misplaced };
    const index = parent.children.findIndex((c: ComponentInstance) => c.id === target.id);
    const previous = getSnapshot(target) as ComponentSnapshotIn;
    parent.removeChild(target.id);
    createAll(parent.id).forEach((child, i) => parent.addChild(child, index + i));
    self.updatedAt = new Date();
    return {
      ok: true,
      value: { kind: 'replace', generationId, pageId: self.id, parentId: parent.id, index, previous, insertedIds },
    };
  },

  // Reverse applyGeneratedNodes. Refuses (and changes nothing) when the
  // generated nodes are no longer where they were put, e.g. after Cmd+Z or a
  // manual move: guessing would destroy the user's later work.
  revertGeneration(record: GenerationUndoRecord): ApplyOutcome<null> {
    if (record.kind === 'newPage') return { ok: false, reason: 'Use the project to remove a generated page.' };
    const parentId = record.kind === 'replaceRootChildren' ? record.rootId : record.parentId;
    const parent = findComponentInPage(self, parentId);
    if (!parent) return { ok: false, reason: 'The generated components were already removed.' };
    const childIds = parent.children.map((c: ComponentInstance) => c.id);
    const missing = record.insertedIds.filter(id => !childIds.includes(id));
    if (missing.length === record.insertedIds.length) {
      return { ok: false, reason: 'This generation was already undone.' };
    }
    if (missing.length > 0) {
      return { ok: false, reason: 'Some generated components were moved or deleted since; undo them by hand or with Cmd+Z.' };
    }
    if (record.kind === 'replaceRootChildren') {
      const others = childIds.filter((id: string) => !record.insertedIds.includes(id));
      if (others.length > 0) {
        return { ok: false, reason: 'Components were added to the page since; undo them first or use Cmd+Z.' };
      }
    }
    const insertAt = record.kind === 'replace'
      ? parent.children.findIndex((c: ComponentInstance) => c.id === record.insertedIds[0])
      : -1;
    for (const id of record.insertedIds) parent.removeChild(id);
    if (record.kind === 'replace') {
      parent.addChild(ComponentModel.create({ ...record.previous, parentId: parent.id }), insertAt);
    } else if (record.kind === 'replaceRootChildren') {
      record.previousChildren.forEach(c => parent.addChild(ComponentModel.create({ ...c, parentId: parent.id })));
    }
    self.updatedAt = new Date();
    return { ok: true, value: null };
  },

  // Delete any component on the page — tree child (removeChild on its parent) or
  // floating / viewport node (removeCanvasNode). Clears editorUI selections so no
  // safeReference is left dangling on a destroyed node. Viewport nodes are skipped:
  // we don't want Backspace to nuke entire breakpoint frames.
  /**
   * Duplicate a node and its whole subtree as one history entry. Every id in
   * the copy is fresh and every child's parentId follows it, and so does
   * behaviour: a reference to a node in the copy takes its new id, a reference
   * to one outside stays. The same goes for an element `id` and what points at
   * it, so a duplicated tab list does not point at the first one's panels. A tree child is inserted right after the original; a
   * floating element is placed 24px down and right of it on the canvas. The page
   * root and breakpoint frames are not duplicable. Returns the copy, or undefined
   * when nothing was duplicated.
   */
  duplicateComponent(componentId: string): ComponentInstance | undefined {
    const component = findComponentInPage(self, componentId);
    if (!component) {
      console.warn(`[PageModel] duplicateComponent: ${componentId} not found`);
      return undefined;
    }
    const appTree = self.appComponentTree as ComponentInstance;
    if (component.id === appTree.id || component.isViewportNode) return undefined;

    const freshIds = new Map<string, string>();
    const renewIds = (snap: ComponentSnapshotIn, parentId: string | undefined): ComponentSnapshotIn => {
      const id = uuidv4();
      freshIds.set(snap.id, id);
      return {
        ...snap,
        id,
        parentId,
        children: (snap.children ?? []).map((c: ComponentSnapshotIn) => renewIds(c, id)),
      };
    };
    // A second pass, because a reference can point at a node later in the walk. An
    // element `id` something in the copy points at moves too: it would repeat otherwise.
    // A copied part is a plain node: a second pay button that also pays, under the
    // first one's role, would be two parts with one role (src/lib/commerce/parts.ts).
    // A copied control keeps its parts.
    const withFreshIds = (snap: ComponentSnapshotIn, parentId: string | undefined): ComponentSnapshotIn =>
      withoutOutsideRoles(
        renewCopyIds(remapBehaviourRefs(renewIds(snap, parentId), freshIds), uuidv4().slice(0, 8)) as ShopTreeNode,
        (id) => id,
      ) as ComponentSnapshotIn;

    if (component.hasParent && component.parentId) {
      const parent = findComponentInPage(self, component.parentId);
      if (!parent) return undefined;
      const index = parent.children.findIndex((c: ComponentInstance) => c.id === component.id);
      const copySnapshot = withFreshIds(getSnapshot(component) as ComponentSnapshotIn, parent.id);
      // A copy inside the pay button or a notice would be dropped on the next load: say so now.
      const refusal = shopPartRefusal(copySnapshot as never, ancestorChain(self, parent), definitionTreeOf(self));
      if (refusal) {
        refuseShopEdit(self, refusal);
        return undefined;
      }
      const copy = ComponentModel.create(copySnapshot);
      parent.addChild(copy, index + 1);
      self.updatedAt = new Date();
      return copy;
    }

    if (self.canvasNodes.has(component.id)) {
      const snap = withFreshIds(getSnapshot(component) as ComponentSnapshotIn, undefined);
      const copy = ComponentModel.create({
        ...snap,
        canvasX: (component.canvasX ?? 0) + 24,
        canvasY: (component.canvasY ?? 0) + 24,
      });
      self.canvasNodes.set(copy.id, copy);
      self.updatedAt = new Date();
      return self.canvasNodes.get(copy.id);
    }

    console.warn(`[PageModel] duplicateComponent: could not locate owner for ${componentId}`);
    return undefined;
  },

  deleteComponent(componentId: string): boolean {
    const component = findComponentInPage(self, componentId);
    if (!component) {
      console.warn(`[PageModel] deleteComponent: ${componentId} not found`);
      return false;
    }

    // Never destroy the app tree root or a viewport node via this action.
    const appTree = self.appComponentTree as ComponentInstance;
    if (component.id === appTree.id || component.isViewportNode) {
      return false;
    }

    // A required part of a shop control (or a wrapper holding one) stays: the
    // control cannot work without it. It can be restyled, or the whole control deleted.
    const ancestors: ComponentInstance[] = [];
    for (let parentId = component.parentId as string | undefined; parentId; ) {
      const ancestor = findComponentInPage(self, parentId);
      if (!ancestor || ancestors.includes(ancestor)) break;
      ancestors.push(ancestor);
      parentId = ancestor.parentId as string | undefined;
    }
    if (holdsRequiredShopPart(component, ancestors)) {
      try {
        getRoot<{ editorUI?: { setEditorNotice?: (notice: { kind: 'refused'; message: string }) => void } }>(self).editorUI?.setEditorNotice?.({
          kind: 'refused',
          message: REQUIRED_SHOP_PART_MESSAGE,
        });
      } catch {
        // No editor around this tree: the refusal is the answer.
      }
      return false;
    }

    // Clear editor-UI selections pointing at this node before destroying it.
    try {
      const root = getRoot<{ editorUI?: { selectComponent: (c?: ComponentInstance) => void; setSelectedViewportNode: (n?: ComponentInstance) => void; selectedComponent?: ComponentInstance; selectedViewportNode?: ComponentInstance } }>(self);
      const editorUI = root.editorUI;
      if (editorUI) {
        if (editorUI.selectedComponent?.id === component.id) {
          editorUI.selectComponent(undefined);
        }
        if (editorUI.selectedViewportNode?.id === component.id) {
          editorUI.setSelectedViewportNode(undefined);
        }
      }
    } catch {
      // No root / editorUI in this tree — fine, safeReference will null itself.
    }

    // Tree child: tell parent to remove it. Floating / top-level node: remove from map.
    if (component.hasParent && component.parentId) {
      const parent = findComponentInPage(self, component.parentId);
      if (parent) {
        parent.removeChild(component.id);
        parent.collapseTextChild();
        self.updatedAt = new Date();
        return true;
      }
    }

    if (self.canvasNodes.has(component.id)) {
      self.canvasNodes.delete(component.id);
      self.updatedAt = new Date();
      return true;
    }

    console.warn(`[PageModel] deleteComponent: could not locate owner for ${componentId}`);
    return false;
  },

  // Move an existing component (tree child OR floating canvas node) to a new target.
  // Rejects cycles (dropping into self/descendant). Returns the moved component.
  moveTreeComponent(componentId: string, target: InsertTarget): ComponentInstance | undefined {
    const appTree = self.appComponentTree as ComponentInstance;
    // Search everywhere the component might live: the app tree, or nested inside any
    // floating element's subtree, or as a top-level canvasNodes entry (viewport / floating).
    const component: ComponentInstance | undefined = findComponentInPage(self, componentId);
    if (!component) {
      console.warn(`[PageModel] moveTreeComponent: component ${componentId} not found`);
      return undefined;
    }

    // Don't move the tree root or any viewport node
    if (component.id === appTree.id || component.isViewportNode) {
      return undefined;
    }

    // Resolve sibling targets to (parent, index) first — so the cycle check
    // can run against the resolved parent and we can use one shared insert path.
    let resolvedParentId: string | undefined;
    let resolvedIndex: number | undefined;
    if (target.kind === 'sibling') {
      const sibling = findComponentInPage(self, target.siblingId);
      if (!sibling || !sibling.parentId) {
        console.warn('[PageModel] moveTreeComponent: sibling has no parent');
        return undefined;
      }
      const siblingParent = findComponentInPage(self, sibling.parentId);
      if (!siblingParent) return undefined;
      resolvedParentId = siblingParent.id;
      const siblingIdx = siblingParent.children.findIndex((c: ComponentInstance) => c.id === sibling.id);
      resolvedIndex = target.position === 'before' ? siblingIdx : siblingIdx + 1;
    } else if (target.kind === 'parent') {
      resolvedParentId = target.parentId;
      resolvedIndex = target.index;
    }

    // Cycle check: can't drop a node onto itself or one of its descendants.
    if (resolvedParentId && isSelfOrDescendant(component, resolvedParentId)) {
      return undefined;
    }

    // Refused before the detach, or the node would be lost.
    const refusal = dropRefusalFor(self, component, target);
    if (refusal) {
      console.warn(`[PageModel] moveTreeComponent: ${refusal}`);
      return undefined;
    }

    // When moving within the same parent and the component sits before the
    // insert index, the detach will shift everything left by one — adjust.
    if (resolvedParentId && typeof resolvedIndex === 'number' && component.parentId === resolvedParentId) {
      const currentParent = findComponentInPage(self, resolvedParentId);
      if (currentParent) {
        const currentIdx = currentParent.children.findIndex((c: ComponentInstance) => c.id === component.id);
        if (currentIdx !== -1 && currentIdx < resolvedIndex) {
          resolvedIndex -= 1;
        }
      }
    }

    // A part moved inside its own control stays in the place its spec gives it (among
    // its siblings, never into another part): the normaliser would take its role away
    // there and put the default back, so the editor refuses the move and says why.
    {
      const chain = (startId: string | undefined): ComponentInstance[] => {
        const out: ComponentInstance[] = [];
        for (let id = startId; id; ) {
          const node = findComponentInPage(self, id);
          if (!node || out.includes(node)) break;
          out.push(node);
          id = node.parentId as string | undefined;
        }
        return out;
      };
      const newParentId = target.kind === 'appTree' ? appTree.id : target.kind === 'floating' ? undefined : resolvedParentId;
      const toAncestors = chain(newParentId);
      const sameControl = nearestShopControlId(chain(component.parentId as string | undefined)) === nearestShopControlId(toAncestors);
      // A plain node dropped into the pay button or a notice is refused the same way,
      // and so is anything a visitor presses dropped into a part they press (a choice).
      const refusal = shopPartRefusal(component, toAncestors, definitionTreeOf(self));
      if (refusal && (sameControl || refusal === CLOSED_SHOP_PART_MESSAGE || refusal === INTERACTIVE_SHOP_PART_MESSAGE || refusal === LABEL_SHOP_PART_MESSAGE)) {
        refuseShopEdit(self, refusal);
        return undefined;
      }
    }

    // A part that lands outside the control it belongs to (out of any control, or in
    // another one) becomes a plain node with a fresh id: its role would mean nothing
    // there, and its id is the one its control gives the part it puts back on the
    // next load (src/lib/commerce/parts.ts).
    if (holdsOutsidePart(component)) {
      const ancestorsOf = (startId: string | undefined): ComponentInstance[] => {
        const out: ComponentInstance[] = [];
        for (let id = startId; id; ) {
          const node = findComponentInPage(self, id);
          if (!node || out.includes(node)) break;
          out.push(node);
          id = node.parentId as string | undefined;
        }
        return out;
      };
      const newParentId = target.kind === 'appTree' ? appTree.id : target.kind === 'floating' ? undefined : resolvedParentId;
      const from = nearestShopControlId(ancestorsOf(component.parentId as string | undefined));
      const to = nearestShopControlId(ancestorsOf(newParentId));
      if (from !== to) {
        const fresh = withoutOutsideRoles(getSnapshot(component) as unknown as ShopTreeNode, (id) => `${id}-${uuidv4().slice(0, 8)}`);
        // The refusal ran above on the node with its roles; what lands is the stripped node, which a
        // part that takes its own parts only (the pay button) refuses like any other plain node.
        const landing = shopPartRefusal(fresh, ancestorsOf(newParentId), definitionTreeOf(self));
        if (landing === CLOSED_SHOP_PART_MESSAGE || landing === INTERACTIVE_SHOP_PART_MESSAGE || landing === LABEL_SHOP_PART_MESSAGE) {
          refuseShopEdit(self, landing);
          return undefined;
        }
        return replaceAndMove(self, component, fresh as unknown as ComponentSnapshotIn, target, resolvedParentId, resolvedIndex);
      }
    }

    // Once the node has landed, the parent it left may be down to one text node.
    const previousParentId = component.parentId;
    const collapseLeftParent = (newParentId: string | undefined) => {
      if (previousParentId && previousParentId !== newParentId) {
        findComponentInPage(self, previousParentId)?.collapseTextChild();
      }
    };

    // Detach from current location (tree parent, floating subtree parent, or canvasNodes map)
    detach(component);

    if (target.kind === 'floating') {
      component.setCanvasNodeType(CanvasNodeType.FLOATING_ELEMENT);
      component.setCanvasPosition(Math.round(target.x), Math.round(target.y));
      component.clearParent();
      self.canvasNodes.set(component.id, component);
      collapseLeftParent(undefined);
      self.updatedAt = new Date();
      return self.canvasNodes.get(component.id) as ComponentInstance | undefined;
    }

    // Target is a tree parent (appTree root, or a specific container anywhere on the page)
    const newParent = target.kind === 'appTree'
      ? appTree
      : resolvedParentId
        ? findComponentInPage(self, resolvedParentId)
        : undefined;
    if (!newParent) {
      console.warn('[PageModel] moveTreeComponent: target parent not found');
      return undefined;
    }

    // When the component was floating and lands in a tree parent, demote it to a tree
    // component. If the new parent is itself a floating element, the component becomes
    // a nested child of that floating subtree, still categorized as COMPONENT.
    if (component.isFloatingElement) {
      component.setCanvasNodeType(CanvasNodeType.COMPONENT);
    }
    newParent.addChild(component, resolvedIndex);
    collapseLeftParent(newParent.id);
    self.updatedAt = new Date();
    return component;
  },
}))
.views(self => ({

  /** The inputs of the definition this page belongs to, when it is one's. */
  get definitionInputs(): InputDefinition[] | undefined {
    if (!hasParent(self)) return undefined;
    const parent: object = getParent(self);
    return 'page' in parent && parent.page === self ? (parent as unknown as { inputs: InputDefinition[] }).inputs : undefined;
  },

  // Get page URL based on slug
  get url() {
    return `/${self.slug}`;
  },

  // The home page is the page with the empty slug: the published router
  // serves it at the site root, so its slug is never editable.
  get isHome() {
    return self.slug === '';
  },
  
  // Get full page title (with site name if needed)
  getFullTitle(siteName?: string) {
    return siteName ? `${self.metadata.title} | ${siteName}` : self.metadata.title;
  },
  
  // Get OpenGraph data
  get openGraphData() {
    return {
      title: self.metadata.ogTitle || self.metadata.title,
      description: self.metadata.ogDescription || self.metadata.description,
      image: self.metadata.ogImage,
      url: self.metadata.canonicalUrl
    };
  },
  
  // Check if page has app component tree
  get hasAppComponentTree() {
    return !!self.appComponentTree;
  },
  
  // Check if page has canvas nodes
  get hasCanvasNodes(): boolean {
    return self.canvasNodes.size > 0;
  },
  
  // Get all canvas nodes as array
  get canvasNodesArray(): ComponentInstance[] {
    return Array.from(self.canvasNodes.values());
  },
  
  // Get canvas node by ID
  getCanvasNode(nodeId: string): ComponentInstance | undefined {
    return self.canvasNodes.get(nodeId);
  },

  // Any component on the page by id: the app tree, a floating element's
  // subtree, or a top-level canvas node.
  findComponent(componentId: string): ComponentInstance | undefined {
    return findComponentInPage(self, componentId);
  },
  
  // Get viewport nodes (breakpoint viewports)
  get viewportNodes(): ComponentInstance[] {
    return this.canvasNodesArray.filter(node => node.isViewportNode);
  },
  
  // Get floating elements
  get floatingElements(): ComponentInstance[] {
    return this.canvasNodesArray.filter(node => node.isFloatingElement);
  },
  
  // Get visible canvas nodes
  get visibleCanvasNodes(): ComponentInstance[] {
    return this.canvasNodesArray.filter(node => node.canvasVisible);
  },
  
  // Get viewport nodes sorted by minWidth (largest first, like Framer)
  get sortedViewportNodes(): ComponentInstance[] {
    return this.viewportNodes.sort((a, b) => {
      const aMinWidth = a.breakpointMinWidth || 0;
      const bMinWidth = b.breakpointMinWidth || 0;
      return bMinWidth - aMinWidth;
    });
  },
  
  // Get root canvas component by ID (for floating elements)
  getRootCanvasComponent(componentId: string): ComponentInstance | undefined {
    return self.canvasNodes.get(componentId);
  },
  
  // Get exportable page data (only app component tree + breakpoint definitions)
  get exportData() {
    return {
      id: self.id,
      slug: self.slug,
      metadata: self.metadata,
      appComponentTree: self.appComponentTree, // Deployable app tree
      breakpoints: this.viewportNodes.map(viewport => viewport.breakpointInfo), // CSS breakpoint definitions
      createdAt: self.createdAt,
      updatedAt: self.updatedAt
    };
  }
}))
.views(self => {
  const definitions = () => projectOf(self)?.definitions ?? {};
  const breakpoints = () => extractBreakpoints(getSnapshot(self.canvasNodes));
  const stored = (node: unknown) => getSnapshot(node as ComponentInstance) as unknown as ComponentSnapshotLike;
  return {
    // The page as the published path expands it, for the editor surfaces. Computed
    // only for those that read it.
    get expansion(): PageExpansion {
      return expandPage(stored(self.appComponentTree), self.floatingElements.map(stored), definitions(), breakpoints());
    },
    /**
     * The page as `expansion` expands it, but with `definitions` in place of the project's:
     * how this page would read with one definition edited. The same `expandPage` call.
     */
    expansionUnder(definitions: ComponentDefinitions): PageExpansion {
      return expandPage(stored(self.appComponentTree), self.floatingElements.map(stored), definitions, breakpoints());
    },
    /**
     * The page as the published path would expand it with one stored subtree replaced
     * (the node of `subtree`'s id), before anything is written: the same `expandPage`
     * with the same definitions and breakpoints as `expansion`, so a check made on it
     * cannot drift from the page. A placement the subtree holds is expanded to its
     * definition, behaviour included. Null when no node of the page has the id.
     */
    expansionWith(subtree: { id: string }): PageExpansion | null {
      const tree = stored(self.appComponentTree);
      const floating = self.floatingElements.map(stored);
      const page = spliceSnapshot(tree, subtree);
      const floats = floating.map((root) => spliceSnapshot(root, subtree));
      if (!page && floats.every((root) => root === null)) return null;
      return expandPage(page ?? tree, floats.map((root, index) => root ?? floating[index]), definitions(), breakpoints());
    },
    /**
     * When this page is a component definition's, every page and definition that places
     * it (directly or through another component), each expanded now and with `subtree`
     * written into the definition: a definition's behaviour counts on every page that
     * places it, so an edit here is judged there too. Empty for an ordinary page, or when
     * the subtree is not in the definition's tree (ProjectModel.placingExpansionsWith).
     */
    placingExpansionsWith(subtree: { id: string }): PlacingExpansion[] {
      const project = projectOf(self) as (ReturnType<typeof projectOf> & { placingExpansionsWith?: (pageId: string, subtree: { id: string }) => PlacingExpansion[] }) | undefined;
      return project?.placingExpansionsWith?.(self.id, subtree) ?? [];
    },
    // What the font scan reads on the canvas: the page, floating elements included,
    // with literal input values in place.
    get canvasFontRoots(): ComponentNode[] {
      return literalPageRoots([self.appComponentTree, ...self.floatingElements].map(stored), definitions(), breakpoints());
    },
    // The same for the preview, which shows only the page.
    get pageFontRoots(): ComponentNode[] {
      return literalPageRoots([stored(self.appComponentTree)], definitions(), breakpoints());
    },
  };
});

// TypeScript types
export type PageModelType = Instance<typeof PageModel>;
export type PageSnapshotIn = SnapshotIn<typeof PageModel>;
export type PageSnapshotOut = SnapshotOut<typeof PageModel>;

export default PageModel;

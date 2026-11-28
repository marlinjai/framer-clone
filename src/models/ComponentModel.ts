/* eslint-disable @typescript-eslint/no-explicit-any */
import { replaceTokenReferences } from '@/lib/site/theme';
import { isPlacementType } from '@/lib/components/placement';
import { types, Instance, SnapshotIn, SnapshotOut, applySnapshot, getParent, getSnapshot, hasParent as hasMstParent, isStateTreeNode } from 'mobx-state-tree';
import { v4 as uuidv4 } from 'uuid';
import { CSS_PROP_SET } from '@/lib/styles/cssPropSet';
import { contentOf, tagRefusal } from '@/lib/styles/customEditor';
import { TEXT_NODE_TYPE, isTextNodeType, refusesBareText } from '@/lib/renderer/textNode';
import React from 'react';
import type {
  BindingEntry,
  BindingsRecord,
  ReadBinding,
} from '@/lib/bindings/types';
import type { Query } from '@/lib/bindings/dataSource/types';
import { resolveViewportFrameHeight } from '@/lib/canvas/viewportFrame';
import { hasStockCredit, withImageSrc, withoutStockCredit } from '@/lib/ai/pageGen/stockCredit';
import {
  isResponsiveMap,
  largestFirst,
  resetCascade,
  resolveCascade,
  writeCascade,
  type Resolved,
} from '@/lib/responsive/cascade';
import {
  compactEffects,
  isResponsiveGroup,
  resolveEffectGroup,
  storedEffectsOf,
  type EffectGroup,
  type ResolvedEffects,
  type StoredEffects,
} from '@/lib/effects/effects';
import {
  MAX_RULES_PER_NODE,
  isDefinitionRule,
  isLegacyRulesAttribute,
  parseRule,
  refusedRuleValue,
  ROOT_SELECTOR,
  storedRulesOf,
  type DefinitionRule,
  type SelectorRule,
  type StoredRule,
} from '@/lib/rules/rules';
import { isRootStyleKey } from '@/lib/rules/rootProperties';
import { findRuleIndex, moveRuleTo, namedState, namedStateOf, orderRules, stateRuleId } from '@/lib/rules/states';
import type { StateDefinition } from '@/lib/components/definition';
import { compactBehaviour } from '@/lib/behaviour/format';
import { CUSTOM_CODE_PROP, hasCustomCode, parseCustomCode } from '@/lib/customCode/customCode';

export type PropsRecord = Record<string, any>;

export enum ComponentTypeEnum {
  HOST = 'host',
  FUNCTION = 'function',
}

// Framer-style node types - everything on canvas is a node
export enum CanvasNodeType {
  COMPONENT = 'component',           // Regular component in app tree
  VIEWPORT = 'viewport',             // Breakpoint viewport frame
  FLOATING_ELEMENT = 'floating',     // Floating element (image, text, etc.)
}

export type IntrinsicElementType = keyof React.JSX.IntrinsicElements;
export type IntrinsicElementProps<T extends IntrinsicElementType> = React.JSX.IntrinsicElements[T];
export type FunctionComponentType = string;
export type ComponentType = IntrinsicElementType | FunctionComponentType;

// --- helpers ---
function isObject(x: any): x is Record<string, any> {
  return !!x && typeof x === 'object' && !Array.isArray(x);
}

/** A rule as a caller has it: an id is given when it brings none. */
export type NewRule =
  | (Omit<SelectorRule, 'id'> & { id?: string })
  | (Omit<DefinitionRule, 'id'> & { id?: string });

/** What a rule write did. A refusal says why, so the panel can show it. */
export type RuleWrite = { ok: true } | { ok: false; reason: string };

/** A text node has no element, so a rule would have nothing to apply to. */
function refuseRules(type: string): RuleWrite | null {
  if (isPlacementType(type)) return { ok: false, reason: 'A component is styled in its definition, so a placement holds no rules.' };
  return isTextNodeType(type) ? { ok: false, reason: 'Text has no element of its own, so it holds no rules.' } : null;
}

/** The name of the definition a placement names, from the project around it. */
function definitionNameOf(node: object, id: unknown): string | undefined {
  for (let up = node; hasMstParent(up); ) {
    up = getParent(up);
    if ('components' in up) return typeof id === 'string' ? (up as { components: Map<string, { name: string }> }).components.get(id)?.name : undefined;
  }
  return undefined;
}

/**
 * True for the root of a page's tree, the one node that may hold a rule on the
 * document. A definition keeps its tree on a page too, which owns no document.
 */
export function isPageRoot(node: object): boolean {
  if (!hasMstParent(node)) return false;
  const page: object = getParent(node);
  if ((page as { appComponentTree?: unknown }).appComponentTree !== node) return false;
  return !hasMstParent(page) || (getParent(page) as { page?: unknown }).page !== page;
}

/** All a placement binds: its input values and its initial state. */
const isPlacementSlot = (slot: string) => slot === 'state' || slot.startsWith('input.');

/** New props with this list, or with none when it is empty, so saved pages stay unchanged. */
function withRules(props: Record<string, any>, rules: StoredRule[]): Record<string, any> {
  const next = { ...props };
  if (rules.length > 0) next.rules = rules;
  else delete next.rules;
  return next;
}

/** The checks of adding rules to a node, and the write when all of them pass. */
function addStoredRules(node: { type: string; props?: Record<string, any> | null; id: string } & Record<string, any>, added: readonly NewRule[]): RuleWrite {
  const refusal = refuseRules(node.type);
  if (refusal) return refusal;
  const currentProps = node.props || {};
  const list = [...storedRulesOf(currentProps)];
  for (const rule of added) {
    if (list.length >= MAX_RULES_PER_NODE) return { ok: false, reason: `A node holds at most ${MAX_RULES_PER_NODE} rules.` };
    const stored = { ...rule, id: rule.id ?? uuidv4().slice(0, 8) } as StoredRule;
    if (list.some((other) => other.id === stored.id)) return { ok: false, reason: 'Another rule on this node has the same id.' };
    const state = namedStateOf(stored);
    if (state && list.some((other) => namedStateOf(other) === state)) return { ok: false, reason: `${state.label} already exists on this node.` };
    const parsed = parseRule(stored, { pageRoot: isPageRoot(node) });
    if (!parsed.ok) return parsed;
    list.push(stored);
  }
  node.props = withRules(currentProps, orderRules(list, owningDefinitionStates(node).map((state) => state.id)));
  return { ok: true };
}

export { CSS_PROP_SET };

/** A breakpoint of the page a component lives on: a viewport frame's id, min width and label. */
export interface PageBreakpoint {
  id: string;
  minWidth: number;
  label: string;
}

/**
 * Every id on the page (or in the definition) holding `node`, outside `node` itself: the
 * page's tree and every canvas node. Walks up to the page as findPageBreakpoints does.
 */
function idsOutside(node: unknown): Set<string> {
  const out = new Set<string>();
  const walk = (at: any) => {
    if (!at || typeof at !== 'object' || at === node) return;
    if (typeof at.id === 'string') out.add(at.id);
    for (const child of at.children ?? []) walk(child);
  };
  let current: any = node;
  let top: any = node;
  while (current && hasMstParent(current)) {
    current = getParent(current);
    if (current && typeof current === 'object' && 'canvasNodes' in current && 'appComponentTree' in current) {
      walk(current.appComponentTree);
      for (const canvas of current.canvasNodes.values()) walk(canvas);
      return out;
    }
    if (current && typeof current === 'object' && 'children' in current && 'type' in current) top = current;
  }
  walk(top);
  return out;
}

/**
 * The breakpoints of the page holding `node`, largest first, read from the
 * page's viewport frames. Walks up the tree to the first node that has
 * viewport nodes (the page); PageModel cannot be imported here (it imports
 * this file).
 */
function findPageBreakpoints(node: unknown): PageBreakpoint[] {
  let current: any = node;
  while (current && hasMstParent(current)) {
    current = getParent(current);
    if (current && typeof current === 'object' && 'canvasNodes' in current && 'viewportNodes' in current) {
      const frames = (current.viewportNodes as any[]).filter(v => v.breakpointId);
      return largestFirst(
        frames.map(v => ({
          id: v.breakpointId as string,
          minWidth: (v.breakpointMinWidth as number | undefined) ?? 0,
          label: (v.label as string | undefined) || 'Breakpoint',
        })),
      ) as PageBreakpoint[];
    }
  }
  return [];
}

/**
 * The states of the component definition holding `node`, in their order, or an
 * empty list on a page. Duck-typed for the reason above: a definition is the
 * parent of its page, and has `states` and `inputs` beside it.
 */
function owningDefinitionStates(node: unknown): readonly StateDefinition[] {
  let current: any = node;
  while (current && hasMstParent(current)) {
    current = getParent(current);
    if (current && typeof current === 'object' && 'canvasNodes' in current && 'viewportNodes' in current) {
      if (!hasMstParent(current)) return [];
      const owner: any = getParent(current);
      return owner && owner.page === current && Array.isArray(owner.states) && 'inputs' in owner ? owner.states : [];
    }
  }
  return [];
}

/** Form and data components draw their own content from their props, so their text stays there. */
function drawsOwnContent(props: PropsRecord): boolean {
  return !!props['data-form-kind'] || !!props['data-component-kind'];
}

function hasOwnText(props: PropsRecord): boolean {
  return props.children !== undefined && props.children !== null && props.children !== '';
}

/**
 * An element that takes a child while it holds text hands the text (and its
 * binding) to a leading text node, or the text would sit outside the order of
 * the children. Every way a child arrives ends in addChild, so this covers a
 * drop, a tap, a generated insert and a legacy row alike. Call from an action.
 * Returns how many children it added in front.
 */
function moveOwnTextToChild(self: any): number {
  const props = (self.props ?? {}) as PropsRecord;
  const binding = self.bindings?.children;
  if (drawsOwnContent(props) || (!hasOwnText(props) && !binding)) return 0;
  const rest: PropsRecord = { ...props };
  delete rest.children;
  self.props = rest;
  const otherBindings: BindingsRecord = { ...self.bindings };
  delete otherBindings.children;
  self.bindings = otherBindings;
  self.children.unshift({
    ...textNodeSnapshot(self.id, hasOwnText(props) ? props.children : undefined),
    bindings: binding ? { children: binding } : {},
  });
  return 1;
}

/** A fresh text node, ready to go into `parentId`'s children. */
function textNodeSnapshot(parentId: string, text: unknown) {
  return {
    id: `text-${uuidv4()}`,
    type: TEXT_NODE_TYPE,
    componentType: ComponentTypeEnum.HOST,
    props: text === undefined ? {} : { children: text },
    parentId,
  };
}

/** True for a text node whose text can be joined to the text beside it. */
function isPlainRun(node: ComponentInstance | undefined): node is ComponentInstance {
  return !!node && isTextNodeType(node.type) && node.canvasVisible && !node.bindings.children && typeof node.props?.children === 'string';
}

// ---------- BASE MODEL (no recursion) ----------
const ComponentBase = types.model('ComponentBase', {
  id: types.identifier,
  type: types.string,
  componentType: types.enumeration(Object.values(ComponentTypeEnum)),
  props: types.optional(types.frozen<PropsRecord>(), {}),

  // Data-binding map keyed by binding-slot name (e.g. `children`, `src`,
  // `href`, `style.color`). Stored as a frozen record so MST round-trips
  // the entire object on every mutation — this matches the persisted
  // snapshot shape and avoids per-entry MST overhead. See
  // `src/lib/bindings/types.ts` for the discriminated union; Phase 1 only
  // USES `mode: 'read'` but the union reserves `'write'` and `'two-way'`
  // so a future Phase 2 snapshot round-trips through a Phase 1 client.
  bindings: types.optional(types.frozen<BindingsRecord>(), {}),

  // Framer-style: Canvas node type (determines rendering behavior)
  canvasNodeType: types.optional(types.enumeration(Object.values(CanvasNodeType)), CanvasNodeType.COMPONENT),
  
  // Canvas positioning for root-level nodes (Framer-style)
  // Used by viewport nodes and floating elements
  canvasX: types.maybe(types.number),
  canvasY: types.maybe(types.number),
  canvasScale: types.optional(types.number, 1),
  canvasRotation: types.optional(types.number, 0),
  canvasZIndex: types.optional(types.number, 0),
  
  // Universal label for all component types (replaces breakpointLabel)
  label: types.maybe(types.string),               // Display name (e.g., "Desktop", "Hero Image", "Button")
  
  // Viewport-specific properties (only used when canvasNodeType === 'viewport')
  breakpointId: types.maybe(types.string),        // Associated breakpoint ID
  breakpointMinWidth: types.maybe(types.number),  // CSS min-width for this breakpoint
  viewportWidth: types.maybe(types.number),       // Viewport frame width on canvas
  viewportHeight: types.maybe(types.number),      // Viewport frame height on canvas
  
  // Canvas-level properties
  canvasVisible: types.optional(types.boolean, true),
  canvasLocked: types.optional(types.boolean, false),
  
  // Parent relation tracking (for app tree navigation)
  parentId: types.maybe(types.string),
});

// A child's `parentId` repeats what the tree already says, and the editor reads it
// to decide whether a node can be moved, deleted or duplicated (`hasParent`). The
// save route takes page trees as they are, so a tree written by a script can leave
// it out: on the canvas every press then went to the breakpoint frame, and a click
// anywhere selected the whole frame. So the link comes from the tree. Every node
// runs this on its own children, which covers a whole tree. The node on top keeps
// what it was given: one created to be added to a parent names it itself. A child
// given as a live node is left alone, `addChild` and its kin link those.
function withParentLinks<S>(snapshot: S): S {
  const node = snapshot as { id?: unknown; children?: unknown } | null | undefined;
  const id = node?.id;
  const children = node?.children;
  if (typeof id !== 'string' || !Array.isArray(children)) return snapshot;
  let changed = false;
  const linked = children.map((child: unknown) => {
    if (typeof child !== 'object' || child === null || isStateTreeNode(child)) return child;
    if ((child as { parentId?: unknown }).parentId === id) return child;
    changed = true;
    return { ...child, parentId: id };
  });
  return changed ? ({ ...(node as object), children: linked } as S) : snapshot;
}

// ---------- FINAL MODEL (add recursive children + logic) ----------
const ComponentModel: any = ComponentBase
  .props({
    children: types.optional(types.array(types.late((): any => ComponentModel)), []),
  })
  // Editor-only layout state, never persisted, synced or recorded in history
  // (volatile state produces no snapshot and no patch). A viewport frame grows
  // with its page content, Framer-style: viewportHeight is the frame's MINIMUM
  // height and renderedViewportHeight is what the frame actually measures on
  // the canvas, reported by ViewportFrame's ResizeObserver. Each breakpoint
  // frame measures independently, so the phone frame can be taller than the
  // desktop one for the same page.
  .volatile(() => ({
    renderedViewportHeight: undefined as number | undefined,
  }))
  .views(self => ({
    /** The breakpoints of the page this component is on, largest first (empty when not on a page). */
    get pageBreakpoints(): PageBreakpoint[] {
      return findPageBreakpoints(self);
    },

    /** The states of the component definition this node is in, in their order. Empty on a page. */
    get componentStates(): readonly StateDefinition[] {
      return owningDefinitionStates(self);
    },
  }))
  .views(self => ({
    /**
     * The breakpoints the cascade runs over for an edit on `breakpointId`. A
     * node that is not on a page treats that breakpoint as the only (so the
     * largest) one, and writes `base`.
     */
    cascadeBreakpoints(breakpointId?: string): PageBreakpoint[] {
      const page = self.pageBreakpoints;
      if (page.length > 0) return page;
      return breakpointId ? [{ id: breakpointId, minWidth: 0, label: '' }] : [];
    },

    /** True when this node can hold `props.rules`: an element of a page, not a frame, a text run or a placement. */
    get holdsRules(): boolean {
      return self.canvasNodeType !== CanvasNodeType.VIEWPORT && refuseRules(self.type) === null;
    },

    /**
     * True when an edit on `breakpointId` writes the base: the page's largest
     * breakpoint, no breakpoint (floating elements) or one the page does not
     * know. Every other breakpoint writes an override.
     */
    isLargestBreakpoint(breakpointId?: string): boolean {
      if (!breakpointId) return true;
      const page = self.pageBreakpoints;
      return page.length === 0 || page[0].id === breakpointId || !page.some(b => b.id === breakpointId);
    },
  }))
  .actions(self => ({
    // Record the measured canvas height of a viewport frame (layout px, not
    // zoomed screen px). No-op when unchanged so a ResizeObserver tick does
    // not wake observers needlessly.
    setRenderedViewportHeight(height: number | undefined) {
      const next = height === undefined || !Number.isFinite(height) ? undefined : Math.round(height);
      if (self.renderedViewportHeight !== next) self.renderedViewportHeight = next;
    },

    // Swap an image's src. A different picture no longer matches a stock
    // photo's credit, so withImageSrc drops it.
    setImageSrc(nextSrc: string) {
      self.props = withImageSrc((self.props || {}) as Record<string, unknown>, nextSrc);
    },

    // Canvas positioning actions (for root components)
    setCanvasPosition(x: number, y: number) {
      self.canvasX = Math.round(x);
      self.canvasY = Math.round(y);
    },
    
    updateCanvasTransform(updates: {
      x?: number;
      y?: number;
      scale?: number;
      rotation?: number;
      zIndex?: number;
    }) {
      if (updates.x !== undefined) self.canvasX = Math.round(updates.x);
      if (updates.y !== undefined) self.canvasY = Math.round(updates.y);
      if (updates.scale !== undefined) self.canvasScale = Math.max(0.1, Math.min(10, updates.scale));
      if (updates.rotation !== undefined) self.canvasRotation = updates.rotation % 360;
      if (updates.zIndex !== undefined) self.canvasZIndex = updates.zIndex;
    },
    
    // Viewport node actions (for breakpoint viewports)
    setViewportProperties(updates: {
      breakpointId?: string;
      label?: string;
      breakpointMinWidth?: number;
      viewportWidth?: number;
      viewportHeight?: number;
    }) {
      if (updates.breakpointId !== undefined) self.breakpointId = updates.breakpointId;
      if (updates.label !== undefined) self.label = updates.label;
      if (updates.breakpointMinWidth !== undefined) self.breakpointMinWidth = updates.breakpointMinWidth;
      if (updates.viewportWidth !== undefined) self.viewportWidth = updates.viewportWidth;
      if (updates.viewportHeight !== undefined) self.viewportHeight = updates.viewportHeight;
    },
    
    // Put back a frame's stored minimum height exactly as it was, including
    // "none" (undefined); used when a frame resize gesture is cancelled.
    restoreViewportHeight(height: number | undefined) {
      self.viewportHeight = height;
    },

    // Universal label setter for all component types
    setLabel(label: string) {
      self.label = label;
    },
    
    // Set canvas node type
    setCanvasNodeType(nodeType: CanvasNodeType) {
      self.canvasNodeType = nodeType;
    },
    
    // Children management actions with parent tracking
    addChild(child: ComponentInstance, index?: number) {
      if (isTextNodeType(self.type)) {
        console.warn(`[ComponentModel] a text node cannot hold children, ${child.id} not added`);
        return;
      }
      if (isPlacementType(self.type)) {
        console.warn(`[ComponentModel] a placement holds no children, ${child.id} not added`);
        return;
      }
      if (isTextNodeType(child.type) && refusesBareText(self.type)) {
        console.warn(`[ComponentModel] a browser would move text out of <${self.type}>, ${child.id} not added`);
        return;
      }
      const shift = moveOwnTextToChild(self);
      if (typeof index === 'number') {
        const clamped = Math.max(0, Math.min(index + shift, self.children.length));
        self.children.splice(clamped, 0, child);
      } else {
        self.children.push(child);
      }
      // Update parent relation
      child.setParent(self.id);
    },
    
    addChildren(children: ComponentInstance[]) {
      if (isTextNodeType(self.type) || isPlacementType(self.type)) {
        console.warn('[ComponentModel] a text node or a placement cannot hold children, none added');
        return;
      }
      moveOwnTextToChild(self);
      children.forEach(child => {
        if (isTextNodeType(child.type) && refusesBareText(self.type)) {
          console.warn(`[ComponentModel] a browser would move text out of <${self.type}>, ${child.id} not added`);
          return;
        }
        self.children.push(child);
        // Update parent relation
        child.setParent(self.id);
      });
    },
    
    removeChild(childId: string) {
      const index = self.children.findIndex(child => child.id === childId);
      if (index !== -1) {
        const child = self.children[index];
        // Clear parent relation
        child.clearParent();
        self.children.splice(index, 1);
      }
    },
    
    // The reverse of moveOwnTextToChild, once a removal or a move is finished:
    // an element left with one text node is a plain text element again, so
    // inline editing works on it. A hidden text node stays a layer.
    collapseTextChild() {
      if (self.children.length !== 1) return;
      const only = self.children[0] as ComponentInstance;
      if (!isTextNodeType(only.type) || !only.canvasVisible) return;
      const props = (self.props ?? {}) as PropsRecord;
      if (drawsOwnContent(props) || hasOwnText(props) || self.bindings.children) return;
      const text = only.props?.children;
      const binding = only.bindings.children;
      self.children.clear();
      if (text !== undefined) self.props = { ...props, children: text };
      if (binding) self.bindings = { ...self.bindings, children: binding };
    },

    // A string in front of child nodes becomes the text node it renders as. The
    // page looks the same; a node can be opened for editing, a string cannot.
    adoptOwnText() {
      if (self.children.length > 0) moveOwnTextToChild(self);
    },

    // Selected words become their own element, in place: text, element, text.
    // `runId` is a text node of this element, or this element for its own
    // string, and `text` is that text as it stands now, so what was typed so far
    // and the split are one action, one undo step. A bound text is the binding's
    // and stays whole. Returns the new element, or undefined when nothing changed.
    wrapTextRange(
      runId: string,
      text: string,
      start: number,
      end: number,
      element: { tag: string; label: string; props?: PropsRecord },
    ): ComponentInstance | undefined {
      if (start < 0 || start >= end || end > text.length) return undefined;
      if (runId === self.id) {
        if (self.bindings.children || drawsOwnContent((self.props ?? {}) as PropsRecord)) return undefined;
        self.props = { ...self.props, children: text };
        moveOwnTextToChild(self);
      }
      const index = runId === self.id ? 0 : self.children.findIndex(child => child.id === runId);
      const run = self.children[index] as ComponentInstance | undefined;
      if (!run || !isTextNodeType(run.type) || run.bindings.children) return undefined;

      const id = `${element.tag}-${uuidv4()}`;
      const made = {
        id,
        type: element.tag,
        componentType: ComponentTypeEnum.HOST,
        label: element.label,
        props: { ...element.props, children: text.slice(start, end) },
        parentId: self.id,
      };
      const before = text.slice(0, start);
      const after = text.slice(end);
      if (before) {
        run.setTextContent(before);
        self.children.splice(index + 1, 0, made as any, ...(after ? [textNodeSnapshot(self.id, after) as any] : []));
      } else if (after) {
        run.setTextContent(after);
        self.children.splice(index, 0, made as any);
      } else {
        self.children.splice(index, 1, made as any);
      }
      return self.children.find(child => child.id === id) as ComponentInstance | undefined;
    },

    // The reverse: an element child gives its words back as plain text, joined
    // to the plain text on either side, and an element left with one text node
    // is a plain text element again. One action, one undo step.
    unwrapChild(childId: string, text: string) {
      const index = self.children.findIndex(child => child.id === childId);
      if (index === -1) return;
      const previous = self.children[index - 1] as ComponentInstance | undefined;
      const next = self.children[index + 1] as ComponentInstance | undefined;
      if (isPlainRun(previous)) {
        previous.setTextContent(`${previous.props.children}${text}${isPlainRun(next) ? next.props.children : ''}`);
        self.children.splice(index, isPlainRun(next) ? 2 : 1);
      } else if (isPlainRun(next)) {
        next.setTextContent(`${text}${next.props.children}`);
        self.children.splice(index, 1);
      } else {
        self.children.splice(index, 1, textNodeSnapshot(self.id, text) as any);
      }
      (self as unknown as ComponentInstance).collapseTextChild();
    },

    clearChildren() {
      // Clear parent relations for all children
      self.children.forEach(child => child.clearParent());
      self.children.clear();
    },
    
    // Parent relation management
    setParent(parentId: string) {
      self.parentId = parentId;
    },
    
    clearParent() {
      self.parentId = undefined;
    },
    
    // Responsive style writes, desktop-first (src/lib/responsive/cascade.ts):
    // an edit on the largest breakpoint (or without one, for floating
    // elements) writes `base`; a smaller breakpoint writes its own override;
    // an empty value there removes the override, so it inherits again. The
    // frozen props object is replaced whole (MST requirement). One action, so
    // one undo step.
    updateResponsiveStyle(property: string, value: any, breakpointId?: string) {
      const currentProps = self.props || {};
      const style: Record<string, any> = { ...(currentProps.style || {}) };
      const next = writeCascade(style[property], value, breakpointId, self.cascadeBreakpoints(breakpointId));
      if (next === undefined) delete style[property];
      else style[property] = next;
      self.props = { ...currentProps, style };
    },

    // Remove the overrides of `properties` on `breakpointId`, so each inherits
    // from the next larger breakpoint again. No-op on the largest breakpoint.
    // One action for all of them, so one undo step (a W / H row resets both).
    resetResponsiveStyles(properties: readonly string[], breakpointId: string) {
      const currentProps = self.props || {};
      const style: Record<string, any> = { ...(currentProps.style || {}) };
      const breakpoints = self.cascadeBreakpoints(breakpointId);
      let changed = false;
      for (const property of properties) {
        if (!(property in style)) continue;
        const next = resetCascade(style[property], breakpointId, breakpoints);
        if (JSON.stringify(next) === JSON.stringify(style[property])) continue;
        changed = true;
        if (next === undefined) delete style[property];
        else style[property] = next;
      }
      if (changed) self.props = { ...currentProps, style };
    },

    // Motion and effects (src/lib/effects/effects.ts), stored as
    // `props.effects`. Appear and scroll cascade desktop-first like a
    // responsive style (a smaller breakpoint writes its own override, the
    // largest writes `base`); hover is one value everywhere. Groups that end up
    // as none are dropped, so an element without effects stores nothing. One
    // action, so one undo step.
    setEffect<G extends EffectGroup>(group: G, value: ResolvedEffects[G] | undefined, breakpointId?: string) {
      const currentProps = self.props || {};
      const effects: StoredEffects = { ...(storedEffectsOf(currentProps) ?? {}) };
      const next = isResponsiveGroup(group)
        ? writeCascade(effects[group], value, breakpointId, self.cascadeBreakpoints(breakpointId))
        : value;
      if (next === undefined) delete effects[group];
      else effects[group] = next;
      const compact = compactEffects(effects);
      const props: Record<string, any> = { ...currentProps };
      if (compact) props.effects = compact;
      else delete props.effects;
      self.props = props;
    },

    // Remove a breakpoint's own appear or scroll override, so it inherits
    // from the next larger breakpoint again. No-op on the largest breakpoint.
    resetEffect(group: 'appear' | 'scroll', breakpointId: string) {
      const currentProps = self.props || {};
      const effects = storedEffectsOf(currentProps);
      if (!effects || effects[group] === undefined) return;
      const next = resetCascade(effects[group], breakpointId, self.cascadeBreakpoints(breakpointId));
      if (JSON.stringify(next) === JSON.stringify(effects[group])) return;
      const updated: StoredEffects = { ...effects };
      if (next === undefined) delete updated[group];
      else updated[group] = next;
      const compact = compactEffects(updated);
      const props: Record<string, any> = { ...currentProps };
      if (compact) props.effects = compact;
      else delete props.effects;
      self.props = props;
    },

    // Selector-level rules (src/lib/rules/rules.ts), stored as `props.rules`.
    // Each action is one undo step and replaces the frozen props whole. Values
    // cascade like a responsive style. A rule left with no values is removed
    // and an empty list is deleted, so a node without rules stores nothing and
    // clicking through states leaves nothing behind. The result says why when a
    // write was refused, so the panel can show it.
    //
    // `ruleId` may name a state that has no rule yet ('hover'), which the first
    // value creates in its place in the list. Clearing a value there stores nothing.
    // Inside a component definition it may also name one of the component's states
    // (`state-<id>`): that rule stays `selector: '&'` with `componentState`, which
    // the parser refuses until expansion compiles it, and it sorts after every other
    // rule in the order of the component's states.
    setRuleStyle(ruleId: string, property: string, value: any, breakpointId?: string): RuleWrite {
      const refusal = refuseRules(self.type);
      if (refusal) return refusal;
      const currentProps = self.props || {};
      const rules = storedRulesOf(currentProps);
      const index = findRuleIndex(rules, ruleId);
      const existing = rules[index];
      if (existing && isDefinitionRule(existing)) return { ok: false, reason: 'A definition is edited as text.' };
      const componentStates = self.componentStates;
      const componentState = componentStates.find((candidate) => stateRuleId(candidate.id) === ruleId);
      const state = componentState ? undefined : namedState(ruleId);
      if (!existing && !state && !componentState) return { ok: false, reason: 'That rule no longer exists.' };
      if (!existing && rules.length >= MAX_RULES_PER_NODE) return { ok: false, reason: `A node holds at most ${MAX_RULES_PER_NODE} rules.` };
      // A rule that does not parse is dropped whole, so one bad value here would
      // silently take every other value of the state off the page.
      // The document's own list first, so a key it does not hold is named as such.
      if (existing && (existing as SelectorRule).selector === ROOT_SELECTOR && value !== undefined && value !== '' && !isRootStyleKey(property)) {
        return { ok: false, reason: `${property} cannot be set on the document` };
      }
      const valueRefusal = value === undefined || value === '' ? null : refusedRuleValue(property, value);
      if (valueRefusal) return { ok: false, reason: valueRefusal };

      const style: Record<string, unknown> = { ...(existing?.style ?? {}) };
      const next = writeCascade(style[property], value, breakpointId, self.cascadeBreakpoints(breakpointId));
      if (next === undefined) delete style[property];
      else style[property] = next;

      const empty = Object.keys(style).length === 0;
      if (!existing && empty) return { ok: true };
      const updated: SelectorRule | undefined = empty
        ? undefined
        : existing
          ? { ...(existing as SelectorRule), style }
          : componentState
            ? ({ id: ruleId, componentState: componentState.id, selector: '&', style } as SelectorRule)
            : { id: state!.id, selector: state!.selector, ...(state!.at ? { at: [...state!.at] } : {}), style };
      const list = existing ? rules.flatMap((rule, i) => (i !== index ? [rule] : updated ? [updated] : [])) : [...rules, updated!];
      self.props = withRules(currentProps, orderRules(list, componentStates.map((candidate) => candidate.id)));
      return { ok: true };
    },

    // Clear `properties` from a rule: on `breakpointId`, or on every breakpoint
    // without one. One action, so a W / H row's reset is one undo step, and a rule
    // left with no values goes, like a cleared value in setRuleStyle.
    clearRuleStyles(ruleId: string, properties: readonly string[], breakpointId?: string) {
      const currentProps = self.props || {};
      const rules = storedRulesOf(currentProps);
      const index = findRuleIndex(rules, ruleId);
      const existing = rules[index];
      if (!existing || isDefinitionRule(existing)) return;
      const style: Record<string, unknown> = { ...(existing.style ?? {}) };
      const breakpoints = self.cascadeBreakpoints(breakpointId);
      for (const property of properties) {
        const next = breakpointId ? writeCascade(style[property], undefined, breakpointId, breakpoints) : undefined;
        if (next === undefined) delete style[property];
        else style[property] = next;
      }
      const list = Object.keys(style).length === 0 ? rules.filter((_, i) => i !== index) : rules.map((rule, i) => (i === index ? { ...existing, style } : rule));
      self.props = withRules(currentProps, list);
    },

    // Add one rule, as the panel or an import has it. It goes through the parser,
    // so nothing refused is stored. A rule without an id is given one.
    addRule(rule: NewRule): RuleWrite {
      return addStoredRules(self, [rule]);
    },

    // Several rules from one paste: all of them or none, and one undo step.
    addRules(rules: readonly NewRule[]): RuleWrite {
      return addStoredRules(self, rules);
    },

    // Replace a rule with what it was edited into, as text. The id stays, so the
    // rule keeps its place in the switch. A refused edit leaves the rule as it was.
    replaceRule(ruleId: string, rule: NewRule): RuleWrite {
      const currentProps = self.props || {};
      const rules = storedRulesOf(currentProps);
      const index = findRuleIndex(rules, ruleId);
      if (index === -1) return { ok: false, reason: 'That rule no longer exists.' };
      const stored = { ...rule, id: rules[index].id } as StoredRule;
      const parsed = parseRule(stored, { pageRoot: isPageRoot(self) });
      if (!parsed.ok) return parsed;
      self.props = withRules(
        currentProps,
        orderRules(rules.map((existing, i) => (i === index ? stored : existing)), self.componentStates.map((state) => state.id)),
      );
      return { ok: true };
    },

    removeRule(ruleId: string) {
      const currentProps = self.props || {};
      const rules = storedRulesOf(currentProps);
      const index = findRuleIndex(rules, ruleId);
      if (index === -1) return;
      self.props = withRules(currentProps, rules.filter((_, i) => i !== index));
    },

    moveRule(ruleId: string, toIndex: number) {
      const currentProps = self.props || {};
      const rules = storedRulesOf(currentProps);
      const moved = moveRuleTo(rules, ruleId, toIndex);
      if (moved.some((rule, i) => rule !== rules[i])) self.props = withRules(currentProps, moved);
    },

    // Behaviour (src/lib/behaviour/format.ts), stored as `props.behaviour`. One
    // action and one undo step, replacing the frozen props whole, with emptied
    // keys deleted so a saved page stays unchanged. Only the shape is checked:
    // `parseBehaviour` decides at read, against the whole tree, and an entry it
    // refuses stays stored so the panel can show it, editable and deletable.
    setBehaviour(behaviour: Record<string, unknown> | undefined): RuleWrite {
      if (isTextNodeType(self.type)) return { ok: false, reason: 'Text has no element of its own, so it holds no behaviour.' };
      if (behaviour !== undefined && !isObject(behaviour)) return { ok: false, reason: 'Behaviour is an object.' };
      const next = { ...(self.props || {}) };
      const compact = behaviour === undefined ? undefined : compactBehaviour(behaviour);
      if (compact) next.behaviour = compact;
      else delete next.behaviour;
      self.props = next;
      return { ok: true };
    },

    // A preset's items changed in the panel (src/lib/behaviour/presetItems.ts): its
    // whole subtree is written as one action, so one undo step. The root keeps its id,
    // so it stays where it stands; any other id is refused.
    replaceSubtree(snapshot: Record<string, unknown>): RuleWrite {
      if (snapshot.id !== self.id) return { ok: false, reason: 'A subtree keeps the id of the node it replaces.' };
      // An id the new subtree brings may not be one a node outside it already holds: the
      // tree would hold it twice, which MST does not refuse and every reference would misread.
      const inside = new Set<string>();
      const collect = (node: any, into: Set<string>) => {
        if (!node || typeof node !== 'object') return;
        if (typeof node.id === 'string') into.add(node.id);
        if (Array.isArray(node.children)) node.children.forEach((child: unknown) => collect(child, into));
      };
      collect(getSnapshot(self), inside);
      const incoming = new Set<string>();
      collect(snapshot, incoming);
      const outside = idsOutside(self);
      const clash = [...incoming].find((id) => !inside.has(id) && outside.has(id));
      if (clash) return { ok: false, reason: `${clash} is already an element elsewhere on the page.` };
      applySnapshot(self, snapshot as never);
      return { ok: true };
    },

    // A custom code block names the code the guarded route stored (docs/plans/
    // 2026-11-02-sandboxed-custom-code.md, slice C4): its hash and its title, one action so
    // one undo step. Only a node that already is a block (it holds `customCode`, null before
    // its first save) and only a value the renderers read as a block; anything else is refused
    // with the reason and changes nothing.
    setCustomCode(value: { sha256: string; title: string }): RuleWrite {
      if (!hasCustomCode(self.props)) return { ok: false, reason: 'This element is not a custom code block.' };
      const parsed = parseCustomCode({ sha256: value.sha256, title: value.title });
      if (!parsed.ok || parsed.value.kind !== 'block') return { ok: false, reason: parsed.ok ? 'A block names a hash.' : parsed.reason };
      const current = (self.props as Record<string, unknown>)[CUSTOM_CODE_PROP] as { sha256?: unknown; title?: unknown } | null;
      if (current && current.sha256 === parsed.value.sha256 && current.title === parsed.value.title) return { ok: true };
      self.props = { ...(self.props as Record<string, unknown>), [CUSTOM_CODE_PROP]: { sha256: parsed.value.sha256, title: parsed.value.title } };
      return { ok: true };
    },

    // A proposal block whose proposal no longer exists (pruned, or a rollback to a revision that
    // named one, plan D124) becomes an empty block a person can write code into: `customCode`
    // back to null, one undo step. Only a node that names a proposal; anything else is refused.
    clearCustomCodeProposal(): RuleWrite {
      if (!hasCustomCode(self.props)) return { ok: false, reason: 'This element is not a custom code block.' };
      const parsed = parseCustomCode((self.props as Record<string, unknown>)[CUSTOM_CODE_PROP]);
      if (!parsed.ok || parsed.value.kind !== 'proposal') return { ok: false, reason: 'This block does not name a proposal.' };
      self.props = { ...(self.props as Record<string, unknown>), [CUSTOM_CODE_PROP]: null };
      return { ok: true };
    },

    // Remove a stock photo's credit (data-credit-* and the hover title), when
    // the photo it describes was replaced by another picture. An action, so it
    // works on the protected tree and is one undoable step.
    clearStockCredit() {
      if (hasStockCredit(self.props)) self.props = withoutStockCredit(self.props);
    },

    // Replace the string text content of this component. Used for inline
    // editing of text / button / heading nodes. Leaves other props untouched.
    setTextContent(value: string) {
      if (isPlacementType(self.type)) return;
      self.props = { ...self.props, children: value };
    },

    // Every reference to the theme token `fromId` points at `toId` instead, in any
    // prop at any depth: Normal, rules, keyframe blocks and placement overrides alike
    // (the Theme panel's Replace, docs/plans/2026-11-02-theme-and-head.md slice T4).
    // Changes nothing when the props hold no such reference.
    replaceTokenReference(fromId: string, toId: string) {
      const next = replaceTokenReferences(self.props, fromId, toId);
      if (next !== self.props) self.props = next;
    },

    // Merge non-style props (a form field's label, name, required flag...).
    // An `undefined` value removes the key. `style` is never touched here:
    // styles go through updateResponsiveStyle.
    setProps(patch: Record<string, unknown>) {
      const next: Record<string, unknown> = { ...(self.props as Record<string, unknown>) };
      for (const [key, value] of Object.entries(patch)) {
        if (key === 'style') continue;
        // The definition is the one place content lives.
        if (isPlacementType(self.type) && (key === 'children' || key === 'rules')) continue;
        if (value === undefined) delete next[key];
        else next[key] = value;
      }
      self.props = next;
    },

    // The element's tag, from the Custom section's picker. tagRefusal is the
    // whole rule (src/lib/styles/customEditor.ts); the panel shows its message,
    // and a refused tag leaves the node as it was. One action, so one undo step.
    setTag(tag: string) {
      if (isPlacementType(self.type) || tagRefusal(tag, contentOf(self))) return;
      self.type = tag;
    },

    // Remove a style property from every breakpoint. One action, so one undo step.
    removeStyleProperty(property: string) {
      const currentProps = self.props || {};
      if (!currentProps.style || !(property in currentProps.style)) return;
      const style: Record<string, any> = { ...currentProps.style };
      delete style[property];
      self.props = { ...currentProps, style };
    },

    // Canvas-level actions
    toggleCanvasVisibility() {
      self.canvasVisible = !self.canvasVisible;
    },

    toggleCanvasLock() {
      self.canvasLocked = !self.canvasLocked;
    },

    // ---------- BINDINGS (MST-WRITE) ----------
    // These three mutations are direct MST writes today. Once the
    // multiplayer track lands and Yjs becomes canonical for canvas tree
    // mutations, they MUST route through the same Yjs binding-application
    // path as `addChild` / `removeChild`. See spec
    // `data-bindings-binding-shape-on-component-model` and the
    // multiplayer track's MST-projection design.
    setBinding(slot: string, binding: BindingEntry) {
      if (isPlacementType(self.type) && !isPlacementSlot(slot)) return;
      // Replace the entire frozen record (MST requirement for frozen
      // types). Spread keeps every other slot intact.
      self.bindings = { ...self.bindings, [slot]: binding };
      // A bound src shows other pictures: a stock photo's credit no longer fits.
      if (slot === 'src' && hasStockCredit(self.props)) self.props = withoutStockCredit(self.props);
    },

    clearBinding(slot: string) {
      if (!(slot in self.bindings)) return;
      const next: BindingsRecord = { ...self.bindings };
      delete next[slot];
      self.bindings = next;
    },

    clearAllBindings() {
      self.bindings = {};
    },

    // A placement's Reset all: every input value, the initial state and what binds
    // them go, as one step, so it reads as a fresh placement. How it sits on the page
    // (size, position, effects) stays.
    resetPlacementValues() {
      if (!isPlacementType(self.type)) return;
      const { inputs: _inputs, state: _state, ...props } = self.props as Record<string, unknown>;
      void _inputs;
      void _state;
      self.props = props;
      self.bindings = Object.fromEntries(Object.entries(self.bindings).filter(([slot]) => !isPlacementSlot(slot)));
    },

    // ---------- QUERY (MST-WRITE) ----------
    // Structured filter / sort / limit for data components (Collection /
    // TableView). The QueryBuilder picker writes the whole Query object here.
    // This writes into the EXISTING frozen `props` record (NO new `.props()`
    // field on the model) by replacing the entire object, which is the MST
    // requirement for frozen types. Like setBinding / clearBinding above, this
    // is a direct MST write today and MUST route through the same Yjs
    // binding-application path once the multiplayer track lands.
    // MST-WRITE
    setQuery(query: Query) {
      self.props = { ...self.props, query };
    },
  }))
  .actions(self => ({
    /** Remove the override of one style property on `breakpointId` (it inherits again). */
    resetResponsiveStyle(property: string, breakpointId: string) {
      self.resetResponsiveStyles([property], breakpointId);
    },
  }))
  .views(self => ({
    // Views (not actions) so MobX tracks the reads for observer re-renders.

    /**
     * Where the value of a style property on `breakpointId` comes from: its
     * own value, a larger breakpoint, or nowhere (src/lib/responsive/cascade.ts).
     * A plain (non-map) value is the base, so it is the largest breakpoint's
     * own value and inherited from it everywhere smaller.
     */
    getResponsiveStyleSource(property: string, breakpointId?: string): Resolved {
      const stored = (self.props?.style || {})[property];
      const breakpoints = self.cascadeBreakpoints(breakpointId);
      const resolved = resolveCascade(stored, breakpointId, breakpoints);
      if (resolved.source.kind !== 'base') return resolved;
      const primaryId = breakpoints[0]?.id;
      return {
        value: resolved.value,
        source: self.isLargestBreakpoint(breakpointId) || !primaryId
          ? { kind: 'own' }
          : { kind: 'inherited', breakpointId: primaryId },
      };
    },

    /** The value a style property renders with on `breakpointId`: exactly what the canvas shows. */
    getResponsiveStyleValue(property: string, breakpointId?: string): any {
      return this.getResponsiveStyleSource(property, breakpointId).value;
    },

    /**
     * The value set on `breakpointId` itself (its override, or the base on the
     * largest breakpoint); undefined when it is inherited. For code that must
     * restore exactly what was stored, such as a cancelled drag: writing an
     * inherited value back would create an override that never existed.
     */
    getOwnResponsiveStyleValue(property: string, breakpointId?: string): any {
      const resolved = this.getResponsiveStyleSource(property, breakpointId);
      return resolved.source.kind === 'own' ? resolved.value : undefined;
    },

    /** One effect group as it applies on `breakpointId`, normalized (src/lib/effects/effects.ts). */
    getEffect<G extends EffectGroup>(group: G, breakpointId?: string): ResolvedEffects[G] {
      return resolveEffectGroup(storedEffectsOf(self.props), group, breakpointId, self.cascadeBreakpoints(breakpointId));
    },

    /**
     * Where an appear or scroll value on `breakpointId` comes from, with the
     * same meaning as getResponsiveStyleSource (own, inherited, none).
     */
    getEffectSource(group: 'appear' | 'scroll', breakpointId?: string): Resolved {
      const stored = storedEffectsOf(self.props)?.[group];
      const breakpoints = self.cascadeBreakpoints(breakpointId);
      const resolved = resolveCascade(stored, breakpointId, breakpoints);
      if (resolved.source.kind !== 'base') return resolved;
      const primaryId = breakpoints[0]?.id;
      return {
        value: resolved.value,
        source: self.isLargestBreakpoint(breakpointId) || !primaryId
          ? { kind: 'own' }
          : { kind: 'inherited', breakpointId: primaryId },
      };
    },

    /** True when the component has any effect stored, on any breakpoint. */
    get hasEffects(): boolean {
      return storedEffectsOf(self.props) !== undefined;
    },

    get isHostElement() { return self.componentType === ComponentTypeEnum.HOST; },
    get isFunctionComponent() { return self.componentType === ComponentTypeEnum.FUNCTION; },
    
    // Framer-style node type checks
    get isCanvasNode(): boolean {
      return self.canvasNodeType !== CanvasNodeType.COMPONENT;
    },
    
    get isViewportNode(): boolean {
      return self.canvasNodeType === CanvasNodeType.VIEWPORT;
    },
    
    get isFloatingElement(): boolean {
      return self.canvasNodeType === CanvasNodeType.FLOATING_ELEMENT;
    },
    
    get isAppComponent(): boolean {
      return self.canvasNodeType === CanvasNodeType.COMPONENT;
    },
    
    // Check if this is a root canvas node (has canvas positioning)
    get isRootCanvasComponent(): boolean {
      return self.canvasX !== undefined && self.canvasY !== undefined;
    },
    
    // Get CSS transform for canvas positioning
    get canvasTransform(): string {
      if (!this.isRootCanvasComponent) return '';
      return `translate(${self.canvasX}px, ${self.canvasY}px) scale(${self.canvasScale}) rotate(${self.canvasRotation}deg)`;
    },
    
    // Get canvas bounds
    get canvasBounds() {
      if (!this.isRootCanvasComponent) return null;
      
      const width = self.props?.width || self.props?.style?.width || 200;
      const height = self.props?.height || self.props?.style?.height || 100;
      
      return {
        x: self.canvasX!,
        y: self.canvasY!,
        width: typeof width === 'string' ? parseInt(width) : width,
        height: typeof height === 'string' ? parseInt(height) : height,
      };
    },
    
    // Check if component is editable on canvas
    get isCanvasEditable(): boolean {
      return !self.canvasLocked && self.canvasVisible;
    },
    
    // Parent relation views
    get hasParent(): boolean {
      return !!self.parentId;
    },
    
    get isRootComponent(): boolean {
      return !self.parentId;
    },
    
    // Viewport node specific views
    get viewportBounds() {
      if (!this.isViewportNode) return null;
      // Height is the frame's real height on the canvas: at least the
      // configured minimum (viewportHeight), grown to fit the page content.
      return {
        x: self.canvasX!,
        y: self.canvasY!,
        width: self.viewportWidth || 400,
        height: resolveViewportFrameHeight(self.viewportHeight || 600, self.renderedViewportHeight),
      };
    },
    
    get breakpointInfo() {
      if (!this.isViewportNode) return null;
      return {
        id: self.breakpointId!,
        label: self.label || 'Unnamed',
        minWidth: self.breakpointMinWidth || 320,
      };
    },
    
    // Get display name for any component type
    get displayName(): string {
      // A text node reads as its text: a list of "Text" rows says nothing.
      if (isTextNodeType(self.type)) {
        const text = self.props?.children;
        const shown = typeof text === 'string' || typeof text === 'number' ? String(text).trim() : '';
        return (shown.length > 40 ? `${shown.slice(0, 40)}...` : shown) || 'Text';
      }
      if (self.label) return self.label;
      // A placement reads as its definition, so a rename reaches every row.
      if (isPlacementType(self.type)) return definitionNameOf(self, self.props?.component) ?? 'Missing component';
      
      // Fallback based on component type
      switch (self.type) {
        case 'img': return 'Image';
        case 'div': return this.isViewportNode ? 'Viewport' : 'Container';
        case 'header': return 'Header';
        case 'main': return 'Main';
        case 'button': return 'Button';
        case 'p': return 'Paragraph';
        case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': return 'Heading';
        default: return self.type.charAt(0).toUpperCase() + self.type.slice(1);
      }
    },

    // ---------- BINDINGS (read-only views) ----------
    getBinding(slot: string): BindingEntry | undefined {
      return self.bindings[slot];
    },

    get hasBindings(): boolean {
      return Object.keys(self.bindings).length > 0;
    },

    /**
     * Filtered view of bindings restricted to read-mode entries. Phase 1
     * consumers (resolver runtime, render path) only act on read bindings;
     * `'write'` and `'two-way'` entries are ignored until Phase 2 ships.
     */
    get readBindings(): Record<string, ReadBinding> {
      const out: Record<string, ReadBinding> = {};
      for (const [slot, entry] of Object.entries(self.bindings)) {
        if (entry && entry.mode === 'read') {
          out[slot] = entry;
        }
      }
      return out;
    },

    // Resolve every responsive map (top-level props and nested style) for one
    // breakpoint with the desktop-first cascade (src/lib/responsive/cascade.ts).
    // `allBreakpoints` must be all of the page's breakpoints: the primary is
    // derived from their min widths (the largest). Non-map values pass
    // through unchanged. An empty
    // breakpoint id (floating elements) reads as the largest breakpoint.
    getResolvedProps(breakpointId: string, allBreakpoints: { id: string; minWidth: number }[]) {
      const bpIds = new Set(allBreakpoints.map(bp => bp.id));
      // A map with no value at or above this breakpoint (a Tablet-only
      // paddingTop, seen from Desktop) is left out entirely, never emitted as
      // `undefined`: React clears a style key that goes from undefined to
      // absent with `paddingTop: ''`, which also wipes that side of an
      // unchanged `padding` shorthand (seen on undo in the browser).
      const assign = (target: Record<string, any>, key: string, raw: unknown) => {
        if (!isResponsiveMap(raw, bpIds)) {
          target[key] = raw;
          return;
        }
        const value = resolveCascade(raw, breakpointId, allBreakpoints).value;
        if (value !== undefined) target[key] = value;
      };

      const attributes: Record<string, any> = {};
      const style: Record<string, any> = {};

      // resolve top-level props
      for (const [key, raw] of Object.entries(self.props)) {
        // `effects` is data for the effects runtime, never a DOM attribute:
        // the canvas shows the final state, the preview reads it itself.
        // `rules` is the same, unless it is a string, which stays the legacy
        // `<table>` attribute of that name. `behaviour` is data for the
        // behaviour runtime and never an attribute under any value.
        if (key === 'style' || key === 'effects' || key === 'behaviour' || (key === 'rules' && !isLegacyRulesAttribute(raw))) continue;
        assign(CSS_PROP_SET.has(key) ? style : attributes, key, raw);
      }

      // resolve nested style
      const rawStyle = (self.props as any).style;
      if (isObject(rawStyle)) {
        for (const [sKey, sVal] of Object.entries(rawStyle)) assign(style, sKey, sVal);
      }

      return { attributes, style };
    },
  }))
  .preProcessSnapshot(withParentLinks);

export type ComponentInstance = Instance<typeof ComponentModel>;
export type ComponentSnapshotIn = SnapshotIn<typeof ComponentModel>;
export type ComponentSnapshotOut = SnapshotOut<typeof ComponentModel>;

// ---------- HELPERS ----------
export const createIntrinsicComponent = <T extends IntrinsicElementType>(
  id: string,
  type: T,
  props: PropsRecord
): ComponentInstance =>
  ComponentModel.create({
    id,
    type,
    componentType: ComponentTypeEnum.HOST,
    props,
  });

export const createFunctionComponent = (
  id: string,
  type: FunctionComponentType,
  props: PropsRecord
): ComponentInstance =>
  ComponentModel.create({
    id,
    type,
    componentType: ComponentTypeEnum.FUNCTION,
    props,
  });

// Create root canvas component with absolute positioning (Framer-style)
export const createFloatingCanvasComponent = <T extends IntrinsicElementType>(
  id: string,
  type: T,
  props: PropsRecord,
  x: number,
  y: number,
  options: {
    scale?: number;
    rotation?: number;
    zIndex?: number;
    visibleFromBreakpoint?: string;
    visibleUntilBreakpoint?: string;
  } = {}
): ComponentInstance =>
  ComponentModel.create({
    id,
    type,
    componentType: ComponentTypeEnum.HOST,
    canvasNodeType: CanvasNodeType.FLOATING_ELEMENT,
    props,
    canvasX: x,
    canvasY: y,
    canvasScale: options.scale || 1,
    canvasRotation: options.rotation || 0,
    canvasZIndex: options.zIndex || 0,
    visibleFromBreakpoint: options.visibleFromBreakpoint,
    visibleUntilBreakpoint: options.visibleUntilBreakpoint,
  });

// Create viewport node (Framer-style breakpoint viewport)
export const createViewportNode = (
  id: string,
  breakpointId: string,
  label: string,
  breakpointMinWidth: number,
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
  options: {
    scale?: number;
    rotation?: number;
    zIndex?: number;
  } = {}
): ComponentInstance =>
  ComponentModel.create({
    id,
    type: 'div', // Viewport container is always a div
    componentType: ComponentTypeEnum.HOST,
    canvasNodeType: CanvasNodeType.VIEWPORT,
    label, // Universal label property
    props: {
      className: 'viewport-frame',
      style: {
        // Mirrors the canvas frame (ResponsivePageRenderer's ViewportFrame):
        // viewportHeight is a minimum, the frame grows with its content.
        width: `${viewportWidth}px`,
        minHeight: `${viewportHeight}px`,
        backgroundColor: 'white',
        borderRadius: '8px',
        boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
        overflow: 'hidden',
      }
    },
    canvasX: x,
    canvasY: y,
    canvasScale: options.scale || 1,
    canvasRotation: options.rotation || 0,
    canvasZIndex: options.zIndex || 0,
    breakpointId,
    breakpointMinWidth,
    viewportWidth,
    viewportHeight,
  });

export default ComponentModel;
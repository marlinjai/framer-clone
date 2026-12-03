/* eslint-disable @typescript-eslint/no-explicit-any */
// Shared HOST / FUNCTION / void-tag dispatch used by both renderers.
//
// Editor and headless renderers build their own `finalProps` (the editor adds
// event handlers; headless does not) but the actual emit step is identical:
// void tags must not receive children, host elements forward children,
// function components are looked up in the runtime registry.
//
// Identity attributes (`data-component-id`, `data-inner-component-id`) are
// injected here so every renderer (editor, headless preview, future static
// HTML emitter) ships the same DOM identifiers. Lumitra Studio cross-domain
// matching, drag resolution, and selection overlays all key off these.
import React from 'react';
import { getParent, hasParent, isStateTreeNode } from 'mobx-state-tree';
import { ComponentInstance } from '@/models/ComponentModel';
import { isVoidTag } from '@/lib/drag';
import {
  contentBelow,
  type ForeignContent,
  dependsOnSvgContent,
  isBlockedTag,
  withoutBlockedProps,
  withoutClobberingId,
  refuseSubmit,
  withoutEditorSurfaceProps,
} from '@/lib/renderer/blockedNodes';
import { isFormattedText, isTextNodeType, ownTextThenChildren, renderOwnText, runLinksAllowedIn } from '@/lib/renderer/textNode';
import { createRunElement } from '@/lib/renderer/runElements';
import { isComponentPlaceholderType } from '@/lib/components/placement';
import { boundValue } from '@/lib/components/expand';
import { REPEAT_PROP } from '@/lib/components/repeat';
import type { BindingScope } from '@/lib/bindings/resolver/scope';
import { createScope } from '@/lib/bindings/resolver/scope';
import CollectionRenderer, {
  type RenderNode,
} from '@/lib/renderer/data/CollectionRenderer';
import RecordViewRenderer from '@/lib/renderer/data/RecordViewRenderer';
import TableViewRenderer from '@/lib/renderer/data/TableViewRenderer';
import type { DataComponentKind } from '@/lib/componentRegistry';
import ProductListRenderer from '@/lib/renderer/commerce/ProductListRenderer';
import ProductDetailRenderer from '@/lib/renderer/commerce/ProductDetailRenderer';
import VariantSelector from '@/lib/renderer/commerce/VariantSelector';
import AddToCartButton from '@/lib/renderer/commerce/AddToCartButton';
import CartView from '@/lib/renderer/commerce/CartView';
import CheckoutButton from '@/lib/renderer/commerce/CheckoutButton';
import { CommerceErrorBoundary, type CommerceControlKind } from '@/lib/renderer/commerce/CommerceErrorBoundary';
import { createEditorFormElement, formKindOfComponent } from '@/lib/renderer/forms/editorFormElement';
import { isStickyCta } from '@/lib/stickyCta/stickyCta';
import { formKindOf } from '@/lib/forms/definition';
import { createStickyCtaElement } from '@/lib/renderer/stickyCta/stickyCtaElement';
import { isMapEmbed } from '@/lib/mapEmbed/mapEmbed';
import { createMapEmbedElement } from '@/lib/renderer/mapEmbed/mapEmbedElement';
import { hasCustomCode } from '@/lib/customCode/customCode';
import { CustomCodeOnEditorSurface } from '@/lib/renderer/customCode/customCodeSurfaceContext';
import { SiteFileElement, namesSiteFile } from '@/lib/renderer/siteFiles/siteFileElement';
import { shopPartRoleOf } from '@/lib/commerce/parts';
import { ShopPartElement } from '@/lib/commerce/shopRuntime';

// The six Track C commerce kinds. Disjoint from the CMS kinds, so the commerce
// branch in createComponentElement can claim them without touching the CMS path.
const COMMERCE_KINDS: ReadonlySet<DataComponentKind> = new Set<DataComponentKind>([
  'product-list',
  'product-detail',
  'variant-selector',
  'add-to-cart',
  'cart-view',
  'checkout-button',
]);

function isCommerceKind(kind: DataComponentKind): boolean {
  return COMMERCE_KINDS.has(kind);
}

const COMMERCE_KIND_LABELS: Record<string, string> = {
  'product-list': 'Product list',
  'product-detail': 'Product detail',
  'variant-selector': 'Variant selector',
  'add-to-cart': 'Add to cart',
  'cart-view': 'Cart',
  'checkout-button': 'Checkout',
};

function commerceKindLabel(kind: DataComponentKind): string {
  return COMMERCE_KIND_LABELS[kind] ?? 'Commerce component';
}

const COMMERCE_PLACEHOLDER_STYLE: React.CSSProperties = {
  color: '#9ca3af',
  fontSize: '12px',
  fontFamily: 'system-ui, sans-serif',
  pointerEvents: 'none',
  userSelect: 'none',
};

export interface CreateComponentElementOptions {
  // When present, the dispatch attaches `data-component-id` and
  // `data-inner-component-id` to the emitted element. FUNCTION components
  // receive these as props and must spread them onto their root element to
  // make the attributes visible in the DOM (an unwritten contract for entries
  // in `window.__componentRegistry`).
  // `copy`: the node is drawn inside the second or a later copy of a repeated shop
  // part (a cart line), so it keeps its style hook but not its selection identity,
  // which only the first copy carries (ShopRepeatCopyContext).
  identity?: { breakpointId: string; componentId: string; copy?: boolean };

  // Binding scope active for this node. Threaded by both host renderers so
  // BOUND data components (Collection / RecordView) can resolve their source
  // and push row frames. Defaults to an empty scope when omitted.
  scope?: BindingScope;

  // Recursion callback into the active host renderer (editor vs headless).
  // The data renderers use it to render the per-row template against a
  // row-scoped binding chain, which keeps editor and headless output
  // identical. Required for data-component dispatch; ordinary nodes ignore it.
  renderNode?: RenderNode;

  // Rendering surface for the data renderers' error split: 'editor' surfaces
  // an inline error chip with the real message, 'preview' (preview/headless/
  // static emit) renders nothing for an errored slot. Defaults to 'preview'
  // (the safe SSR/published-site behavior).
  mode?: 'editor' | 'preview';

  // False when the node is drawn inside a link or a button, read by the renderer
  // from RunLinksContext. It reaches across a placement, where the MST ancestors of
  // the definition's nodes end at its root.
  runLinksAllowed?: boolean;
}

/**
 * False below a link or a button: formatted text there leaves its addresses out
 * (see renderRuns). Set by createComponentElement around such an element's content,
 * read by the canvas and preview renderers and passed back as `runLinksAllowed`.
 */
export const RunLinksContext = React.createContext(true);

/** The host ancestors of a node, nearest first. MST nodes only; a tree outside MST has no parent to ask. */
function ancestorsOf(component: ComponentInstance): { type?: unknown; props?: unknown }[] {
  const out: { type?: unknown; props?: unknown }[] = [];
  let current: unknown = component;
  for (let i = 0; i < 256 && isStateTreeNode(current as object) && hasParent(current as object); i++) {
    current = getParent(current as object);
    if (!Array.isArray(current)) out.push(current as { type?: unknown; props?: unknown });
  }
  return out;
}

/** The ancestors that make a link inside them nested interactive content. Lower case. */
const CONTROL_HOSTS: ReadonlySet<string> = new Set(['a', 'button', 'label', 'summary']);

/** Whether a node sits inside a link, a button, a label or a summary (its MST ancestors). */
function insideControl(component: ComponentInstance): boolean {
  return ancestorsOf(component).some((node) => typeof node.type === 'string' && CONTROL_HOSTS.has(node.type.toLowerCase()));
}

/** The tag of the element a node stands in: its nearest ancestor with a tag. */
function parentTagOf(component: ComponentInstance): string | null {
  const parent = ancestorsOf(component).find((node) => typeof node.type === 'string');
  return parent ? (parent.type as string) : null;
}

/** What a node stands in for the HTML parser, whatever its tag: its ancestors decide. */
function standsIn(component: ComponentInstance): ForeignContent {
  const types = ancestorsOf(component).map((node) => node.type).filter((type): type is string => typeof type === 'string');
  return types.reduceRight<ForeignContent>((content, type) => contentBelow(type, content), false);
}

/** What this node stands in for the HTML parser, when its tag depends on that. */
function foreignContentOf(component: ComponentInstance): ForeignContent {
  if (!dependsOnSvgContent(String(component.type))) return false;
  const types = ancestorsOf(component).map((node) => node.type).filter((type): type is string => typeof type === 'string');
  return types.reduceRight<ForeignContent>((content, type) => contentBelow(type, content), false);
}

/**
 * Whether formatted text in this node may hold links: not inside a link or a button,
 * its own tag included for an element. `fromRenderer` is what the renderer read
 * from RunLinksContext; without one, the MST ancestors are walked, only for
 * formatted text, so no other node pays for it.
 */
function runLinksAllowedFor(component: ComponentInstance, text: unknown, ownTag: boolean, fromRenderer: boolean | undefined): boolean {
  if (!isFormattedText(text)) return true;
  if (ownTag && !runLinksAllowedIn(component.type)) return false;
  if (fromRenderer !== undefined) return fromRenderer;
  return ancestorsOf(component).every((node) => runLinksAllowedIn(node.type));
}

/** A stored plain form under a live form: the parser drops it, and React would make it, see FormIsland. */
function isFormInLiveForm(component: ComponentInstance): boolean {
  if (String(component.type).toLowerCase() !== 'form') return false;
  return ancestorsOf(component).some((node) => formKindOf(node.props as Record<string, unknown> | undefined) === 'form');
}

export function createComponentElement(
  component: ComponentInstance,
  finalProps: Record<string, unknown>,
  children: React.ReactNode[],
  rawTextChildren?: React.ReactNode,
  options?: CreateComponentElementOptions,
): React.ReactNode {
  // A bound `visible` that resolves to exactly false takes the node out, as on the
  // published page. Anything else keeps it: a binding that fails shows content.
  if (options?.scope && boundValue(component.bindings?.visible, options.scope) === false) return null;

  // A text node emits no element, so it carries no identity attributes either:
  // the canvas selects its parent element (EditorUIStore.selectComponent).
  if (isTextNodeType(component.type)) {
    return renderOwnText(
      rawTextChildren,
      createRunElement,
      runLinksAllowedFor(component, rawTextChildren, false, options?.runLinksAllowed),
    ) as React.ReactNode;
  }

  // A `#` type cannot be a tag, and createElement would throw on it.
  if (isComponentPlaceholderType(component.type)) return null;

  // Only a host's type is a tag: otherwise it names an entry of the registry below.
  if (component.isHostElement && isBlockedTag(component.type, foreignContentOf(component))) return null;

  // Formatted text from a `richtext` input renders as its runs (src/lib/renderer/textNode.ts).
  const own = ownTextThenChildren(
    rawTextChildren,
    children,
    createRunElement,
    runLinksAllowedFor(component, rawTextChildren, true, options?.runLinksAllowed),
  ) as React.ReactNode;
  // Below a link or a button, every descendant drawn by a renderer learns it.
  const content = children.length > 0 && !runLinksAllowedIn(component.type) && options?.runLinksAllowed !== false
    ? <RunLinksContext.Provider value={false}>{own}</RunLinksContext.Provider>
    : own;
  const identity = options?.identity;
  // The repeat marker is the renderer's (repeatChildren.tsx), never an attribute.
  const { [REPEAT_PROP]: _repeat, ...unmarked } = finalProps;
  void _repeat;
  const surfaceProps = withoutEditorSurfaceProps(component.type, withoutClobberingId(component.type, withoutBlockedProps(unmarked)));
  const safeProps =
    String(component.type).toLowerCase() === 'form' ? { ...surfaceProps, onSubmit: refuseSubmit } : surfaceProps;
  const propsWithIdentity: Record<string, unknown> = identity
    ? {
        ...safeProps,
        'data-component-id': `${identity.breakpointId}-${identity.componentId}`,
        ...(identity.copy ? {} : { 'data-inner-component-id': identity.componentId }),
      }
    : safeProps;

  if (component.isHostElement) {
    // The sticky call to action bar draws its own link (src/lib/stickyCta).
    // On the canvas it is a labelled normal block; the preview pins it
    // (HeadlessPageRenderer), the published page through its stylesheet.
    if (isStickyCta(component.props)) {
      return createStickyCtaElement(propsWithIdentity, options?.mode === 'editor' ? 'editor' : 'preview', undefined, finalProps);
    }

    // A Google Maps embed is its placeholder on the canvas and in the preview:
    // both run on the editor's origin, and nothing there contacts Google.
    if (isMapEmbed(component.props)) {
      return createMapEmbedElement(propsWithIdentity, options?.mode === 'editor' ? 'editor' : 'preview', undefined, finalProps);
    }

    // A sandboxed custom code block (src/lib/customCode) never runs on the editor's
    // origin: a tile on the canvas and in the preview over the editor, the box and its
    // fallback in the standalone preview. The stored value, not the resolved props,
    // which could read an object as a responsive map.
    if (hasCustomCode(component.props)) {
      return (
        <CustomCodeOnEditorSurface
          mode={options?.mode === 'editor' ? 'editor' : 'preview'}
          nodeId={component.id}
          tag={String(component.type)}
          domProps={propsWithIdentity}
          config={(component.props as Record<string, unknown>).customCode}
          // Inside svg or math the tile needs an HTML island of its own (customCodeElement.tsx).
          foreign={standsIn(component)}
          parentTag={parentTagOf(component)}
          insideControl={options?.runLinksAllowed === false || insideControl(component)}
        >
          {content}
        </CustomCodeOnEditorSurface>
      );
    }

    // A shop part (src/lib/commerce/parts.ts): drawn as the control around it says,
    // on the canvas in the previewed state with sample data, in the Preview live.
    // Before the void-tag check: an input part is drawn by its role.
    const shopRole = shopPartRoleOf(component.props);
    if (shopRole) {
      return (
        <ShopPartElement
          role={shopRole}
          tag={String(component.type)}
          domProps={propsWithIdentity}
          storedText={rawTextChildren}
          content={children.length > 0 ? children : undefined}
          surface={options?.mode === 'editor' ? 'editor' : 'preview'}
          linksAllowed={options?.runLinksAllowed !== false}
        />
      );
    }

    // Form components (data-form-kind): static on the canvas and in the preview,
    // never submitting. The published page renders them as a client island.
    const formKind = formKindOfComponent(component);
    if (formKind) {
      return createEditorFormElement(formKind, component, propsWithIdentity, content);
    }

    // A video or its still stored with the site: the editor's own address of the file on these surfaces.
    if (namesSiteFile(propsWithIdentity)) {
      return (
        <SiteFileElement tag={String(component.type)} domProps={propsWithIdentity} isVoid={isVoidTag(component.type as string)}>
          {content}
        </SiteFileElement>
      );
    }

    if (isVoidTag(component.type as string)) {
      const props = { ...propsWithIdentity };
      if ('children' in props) delete (props as any).children;
      return React.createElement(component.type as any, props);
    }

    // Data-component dispatch. Registry entries with `dataComponentKind`
    // carry a `data-component-kind` HTML attribute on their default props; we
    // use it here as the dispatch marker.
    const dataKind = propsWithIdentity['data-component-kind'] as
      | DataComponentKind
      | undefined;

    // Commerce (Track C) dispatch. The six storefront kinds route to their own
    // renderers, which OWN their children construction (per-product templates,
    // per-line cart rows). Two kinds are SOURCE components gated on a binding;
    // the other four are context-driven (scope / cart / selection) and render
    // unconditionally. An UNBOUND source component (or a source kind reached
    // without a recursion callback) falls through to the dashed-box placeholder
    // below rather than silently rendering nothing.
    if (dataKind && isCommerceKind(dataKind)) {
      const scope = options?.scope ?? createScope();
      const renderNode = options?.renderNode;
      const mode = options?.mode ?? 'preview';
      const hostType = component.type as string;

      // Context-driven controls: always render (no data-source binding gate).
      // Each sits in its own error boundary, so a control that fails shows a
      // message in its place instead of taking down the canvas (or the
      // preview) around it.
      const guarded = (kind: CommerceControlKind, control: React.ReactNode) => (
        <CommerceErrorBoundary kind={kind} hostType={hostType} hostProps={propsWithIdentity}>
          {control}
        </CommerceErrorBoundary>
      );
      if (dataKind === 'cart-view') {
        return guarded(
          'cart-view',
          <CartView
            node={component}
            scope={scope}
            hostType={hostType}
            hostProps={propsWithIdentity}
            surface={mode === 'editor' ? 'canvas' : 'live'}
          >
            {children}
          </CartView>,
        );
      }
      if (dataKind === 'checkout-button') {
        // Its parts are its child nodes, drawn by this surface's renderer: on the
        // canvas in the state the editor previews, in the Preview live.
        return guarded(
          'checkout-button',
          <CheckoutButton
            node={component}
            scope={scope}
            hostType={hostType}
            hostProps={propsWithIdentity}
            surface={mode === 'editor' ? 'canvas' : 'live'}
          >
            {children}
          </CheckoutButton>,
        );
      }
      if (dataKind === 'add-to-cart') {
        return guarded(
          'add-to-cart',
          <AddToCartButton
            node={component}
            scope={scope}
            hostType={hostType}
            hostProps={propsWithIdentity}
            surface={mode === 'editor' ? 'canvas' : 'live'}
          >
            {children}
          </AddToCartButton>,
        );
      }
      if (dataKind === 'variant-selector' && renderNode) {
        return guarded(
          'variant-selector',
          <VariantSelector
            node={component}
            scope={scope}
            renderNode={renderNode}
            hostType={hostType}
            hostProps={propsWithIdentity}
            surface={mode === 'editor' ? 'canvas' : 'live'}
          />,
        );
      }

      // Source components: dispatch only when BOUND (a `products` / `product`
      // read-binding present) and a recursion callback is available; otherwise
      // fall through to the unbound dashed-box placeholder.
      if (dataKind === 'product-list' && component.hasBindings && renderNode) {
        return (
          <ProductListRenderer
            node={component}
            scope={scope}
            renderNode={renderNode}
            hostType={hostType}
            hostProps={propsWithIdentity}
            mode={mode}
          />
        );
      }
      if (dataKind === 'product-detail' && component.hasBindings && renderNode) {
        return (
          <ProductDetailRenderer
            node={component}
            scope={scope}
            renderNode={renderNode}
            hostType={hostType}
            hostProps={propsWithIdentity}
            mode={mode}
          />
        );
      }

      // UNBOUND (or no renderNode): a dashed-box label so designers see the node
      // exists and needs configuration. Never a silent empty success.
      const wrapperProps = { ...propsWithIdentity };
      delete (wrapperProps as any).children;
      const placeholder = React.createElement(
        'span',
        { style: COMMERCE_PLACEHOLDER_STYLE },
        `${commerceKindLabel(dataKind)} (no binding)`,
      );
      return React.createElement(component.type as any, wrapperProps, placeholder);
    }

    // BOUND data nodes dispatch to the real data renderers, which own their
    // own (per-row) children construction and ignore the generic `children`
    // built by the host renderer. `table-view` now routes to TableViewRenderer
    // (slice2-tableview-renderer): the host wrapper carries identity attrs and
    // container styling while the read-only TableView renders inside it.
    if (dataKind && component.hasBindings) {
      const scope = options?.scope ?? createScope();
      const renderNode = options?.renderNode;
      const mode = options?.mode ?? 'preview';
      if (renderNode && dataKind === 'collection') {
        return (
          <CollectionRenderer
            node={component}
            scope={scope}
            renderNode={renderNode}
            hostType={component.type as string}
            hostProps={propsWithIdentity}
            mode={mode}
          />
        );
      }
      if (renderNode && dataKind === 'record-view') {
        return (
          <RecordViewRenderer
            node={component}
            scope={scope}
            renderNode={renderNode}
            hostType={component.type as string}
            hostProps={propsWithIdentity}
            mode={mode}
          />
        );
      }
      if (dataKind === 'table-view') {
        const wrapperProps = { ...propsWithIdentity };
        delete (wrapperProps as any).children;
        return React.createElement(
          component.type as any,
          wrapperProps,
          <TableViewRenderer node={component} scope={scope} />,
        );
      }
    }

    // Unbound data node: render a dashed-box label (the Wave 1 stub) so
    // designers see immediately that the node exists and needs configuration.
    if (dataKind && !component.hasBindings && children.length === 0) {
      const label =
        dataKind === 'collection'
          ? 'Collection'
          : dataKind === 'record-view'
            ? 'Record view'
            : 'Table view';
      const placeholder = React.createElement(
        'span',
        {
          style: {
            color: '#9ca3af',
            fontSize: '12px',
            fontFamily: 'system-ui, sans-serif',
            pointerEvents: 'none',
            userSelect: 'none',
          },
        },
        `${label} (no binding)`,
      );
      return React.createElement(component.type as any, propsWithIdentity, placeholder);
    }

    return React.createElement((isFormInLiveForm(component) ? 'div' : component.type) as any, propsWithIdentity, content);
  }

  const Impl = (window as any).__componentRegistry?.[component.type];
  if (Impl) {
    return <Impl {...propsWithIdentity}>{content}</Impl>;
  }

  return null;
}

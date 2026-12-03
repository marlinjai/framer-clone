// src/lib/componentRegistry.ts
// Central schema for components the user can drag from the ComponentsPanel
// onto a viewport or the canvas. Each entry defines the underlying HTML type,
// sensible default props (including style), and a default size used when the
// component is dropped as a floating canvas element.
//
// Per-entry `bindableSlots` declare which prop paths can be bound to a data
// source (collection field, row field, page param) and in what mode. Phase 1
// renders only `mode: 'read'` slots; the shape RESERVES `'write'` and the
// `columnTypeFilter` field on `BindableSlotMeta` so the Phase 2 picker UI can
// grow without a registry-format breaking change. See
// `docs/specs/wave-1/data-bindings-component-registry-bindable-slots.md`.

import type { LucideIcon } from 'lucide-react';
import {
  Type,
  Square,
  Image as ImageIcon,
  Container as ContainerIcon,
  Columns,
  Grid as GridIcon,
  AlignVerticalSpaceAround,
  LayoutGrid,
  List as ListIcon,
  FileText as FileTextIcon,
  Table as TableIcon,
  ShoppingBag as ShoppingBagIcon,
  Package as PackageIcon,
  SlidersHorizontal as SlidersIcon,
  CirclePlus as CirclePlusIcon,
  ShoppingCart as ShoppingCartIcon,
  CreditCard as CreditCardIcon,
  ClipboardList as FormIcon,
  TextCursorInput as TextInputIcon,
  Mail as MailIcon,
  Phone as PhoneIcon,
  AlignLeft as TextareaIcon,
  ListChecks as SelectIcon,
  SquareCheck as CheckboxIcon,
  ShieldCheck as ConsentIcon,
  Send as SubmitIcon,
  PanelBottom as StickyCtaIcon,
  MapPin as MapEmbedIcon,
  Sparkles as FxSceneIcon,
  Link as LinkIcon,
  PanelTop as TabsIcon,
  Wrench as ToolbarIcon,
  MessageSquare as TooltipIcon,
  GalleryHorizontal as CarouselIcon,
  Menu as MenuIcon,
  PanelsTopLeft as MenubarIcon,
  TextSearch as ComboboxIcon,
  Columns2 as SplitterIcon,
  Newspaper as FeedIcon,
  Table2 as GridDataIcon,
  FolderTree as TreeIcon,
  ListTree as TreegridIcon,
  Film as VideoIcon,
} from 'lucide-react';
import type { IntrinsicElementType, PropsRecord } from '@/models/ComponentModel';
import type { PresetKind } from '@/lib/behaviour/presets';
import type { BindableSlotMeta } from '@/lib/bindings/types';
import { FORM_KIND_ATTR, DEFAULT_FORM_NAME, DEFAULT_SUCCESS_MESSAGE, type FieldType } from '@/lib/forms/definition';
import { DEFAULT_STICKY_CTA, STICKY_CTA_ATTR, STICKY_CTA_MARKER } from '@/lib/stickyCta/stickyCta';
import { MAP_EMBED_ATTR, MAP_EMBED_MARKER } from '@/lib/mapEmbed/mapEmbed';
import { FX_ATTR, FX_MARKER, FX_PROP } from '@/lib/fxScene/marker';
import { fxFromPreset } from '@/lib/fxScene/edit';

/** What a new FX scene box holds: the default preset and the box background it falls back to. */
const FX_DEFAULT = (() => {
  const made = fxFromPreset();
  if (!made.ok) throw new Error(`the default FX preset does not load: ${made.message}`);
  return { stored: made.stored, background: made.background };
})();
import { ADD_TO_CART_CONTROL_STYLE, CART_CONTROL_STYLE, CHECKOUT_CONTROL_STYLE, VARIANT_CONTROL_STYLE } from '@/lib/commerce/parts';

export type ComponentCategory = 'basic' | 'layout' | 'data' | 'commerce' | 'form' | 'interactive';

/**
 * Data-component variants. The renderer dispatches on this field to the right
 * handler. The CMS kinds (`collection` / `record-view` / `table-view`) drive
 * the Track A data renderers; the commerce kinds drive the Track C storefront
 * renderers (`ProductListRenderer`, `ProductDetailRenderer`, `VariantSelector`,
 * `AddToCartButton`, `CartView`, `CheckoutButton`). An unbound source component
 * (product-list / product-detail) ships a dashed-box placeholder instead.
 */
export type DataComponentKind =
  | 'collection'
  | 'record-view'
  | 'table-view'
  | 'product-list'
  | 'product-detail'
  | 'variant-selector'
  | 'add-to-cart'
  | 'cart-view'
  | 'checkout-button';

export interface ComponentRegistryEntry {
  id: string;
  label: string;
  category: ComponentCategory;
  icon: LucideIcon;
  iconClassName: string;
  htmlType: IntrinsicElementType;
  defaultProps: PropsRecord;
  defaultSize: { width: number; height: number };
  /**
   * Which prop paths on this component can be bound to a data source. Keyed
   * by intrinsic-prop name (`children`, `src`, `href`) — dot-paths supported
   * for style sub-properties (`style.color`). Omit the field for components
   * that cannot be bound (Phase 1 layout primitives, for instance).
   */
  bindableSlots?: Record<string, BindableSlotMeta>;
  /**
   * Marker for Phase 1 read-only data components. The renderer dispatches on
   * this field; the ComponentsPanel surfaces these under the `'Data'`
   * category. Omitted for non-data components.
   */
  dataComponentKind?: DataComponentKind;
  /**
   * Registry ids inserted as children when this entry is dropped (in order),
   * so a component that is only useful with content arrives with it: the Form
   * comes with name, email, message, consent and a submit button.
   */
  defaultChildren?: string[];
  /**
   * False keeps the entry out of what the AI generator and the serialized registry
   * are taught (src/lib/ai/pageGen/schema.ts, src/lib/ai/serializers/registry.ts):
   * for a component the generator has no checked way to write yet.
   */
  generation?: false;
  /**
   * A behaviour preset: dropping this entry places the nodes its function returns
   * (src/lib/behaviour/presets) instead of one element. `htmlType` and `defaultProps`
   * then only describe the drag ghost.
   */
  preset?: PresetKind;
}

// ---------- interactive components (the behaviour model's presets) ----------
// Ordinary nodes with stored behaviour, so what lands on the page edits like anything
// else. Accordion, dialog and the other patterns plain HTML already brings stay out of
// here until a palette slice offers them.

const presetEntry = (id: string, preset: PresetKind, label: string, icon: LucideIcon): ComponentRegistryEntry => ({
  id,
  label,
  category: 'interactive',
  preset,
  icon,
  iconClassName: 'bg-amber-100 text-amber-700',
  htmlType: 'div',
  defaultProps: {},
  defaultSize: { width: 400, height: 240 },
});

const INTERACTIVE_COMPONENTS: Record<string, ComponentRegistryEntry> = {
  tabs: presetEntry('tabs', 'tabs', 'Tabs', TabsIcon),
  toolbar: presetEntry('toolbar', 'toolbar', 'Toolbar', ToolbarIcon),
  tooltip: presetEntry('tooltip', 'tooltip', 'Tooltip', TooltipIcon),
  carousel: presetEntry('carousel', 'carousel', 'Carousel', CarouselIcon),
  'menu-button': presetEntry('menu-button', 'menu-button', 'Menu button', MenuIcon),
  menubar: presetEntry('menubar', 'menubar', 'Menu bar', MenubarIcon),
  combobox: presetEntry('combobox', 'combobox', 'Combobox', ComboboxIcon),
  'slider-multithumb': presetEntry('slider-multithumb', 'slider-multithumb', 'Range slider', SlidersIcon),
  windowsplitter: presetEntry('windowsplitter', 'windowsplitter', 'Split view', SplitterIcon),
  feed: presetEntry('feed', 'feed', 'Feed', FeedIcon),
  dataGrid: presetEntry('dataGrid', 'grid', 'Data grid', GridDataIcon),
  treeview: presetEntry('treeview', 'treeview', 'Tree', TreeIcon),
  treegrid: presetEntry('treegrid', 'treegrid', 'Tree grid', TreegridIcon),
};

// ---------- form components (published site essentials, decision 4) ----------
// Marked with `data-form-kind` (src/lib/forms/definition.ts), never with
// `data-component-kind`: the CMS and commerce renderers would turn an unbound
// marked node into a "(no binding)" placeholder. The container and the fields
// are divs in the editor (so they get the layout and spacing controls); the
// published page renders the container as a real <form> island
// (src/lib/renderer/forms/FormIsland.tsx).

const FIELD_STYLE = {
  display: 'block',
  width: '100%',
  fontFamily: 'inherit',
  fontSize: '15px',
  color: '#111827',
} as const;

function formField(
  id: string,
  label: string,
  icon: LucideIcon,
  fieldType: FieldType,
  props: Record<string, unknown>,
): ComponentRegistryEntry {
  return {
    id,
    label,
    category: 'form',
    icon,
    iconClassName: 'bg-teal-100 text-teal-700',
    htmlType: 'div',
    defaultProps: {
      [FORM_KIND_ATTR]: 'form-field',
      fieldType,
      ...props,
      style: { ...FIELD_STYLE },
    },
    defaultSize: { width: 320, height: fieldType === 'textarea' ? 170 : 72 },
  };
}

export const FORM_COMPONENTS: Record<string, ComponentRegistryEntry> = {
  form: {
    id: 'form',
    label: 'Form',
    category: 'form',
    icon: FormIcon,
    iconClassName: 'bg-teal-100 text-teal-700',
    htmlType: 'div',
    defaultProps: {
      [FORM_KIND_ATTR]: 'form',
      formName: DEFAULT_FORM_NAME,
      successBehavior: 'message',
      successMessage: DEFAULT_SUCCESS_MESSAGE,
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: '16px',
        width: '100%',
        maxWidth: '560px',
        padding: '24px',
        backgroundColor: '#ffffff',
        border: '1px solid #e5e7eb',
        borderRadius: '12px',
        fontFamily: 'inherit',
        color: '#111827',
      },
    },
    defaultSize: { width: 480, height: 520 },
    defaultChildren: ['formText', 'formEmail', 'formTextarea', 'formConsent', 'formSubmit'],
  },
  formText: formField('formText', 'Text input', TextInputIcon, 'text', {
    label: 'Name',
    name: 'name',
    placeholder: 'Your name',
    required: true,
  }),
  formEmail: formField('formEmail', 'Email input', MailIcon, 'email', {
    label: 'Email',
    name: 'email',
    placeholder: 'you@example.com',
    required: true,
  }),
  formPhone: formField('formPhone', 'Phone input', PhoneIcon, 'tel', {
    label: 'Phone',
    name: 'phone',
    placeholder: '+49 30 1234567',
    required: false,
  }),
  formTextarea: formField('formTextarea', 'Textarea', TextareaIcon, 'textarea', {
    label: 'Message',
    name: 'message',
    placeholder: 'How can we help?',
    required: true,
  }),
  formSelect: formField('formSelect', 'Select', SelectIcon, 'select', {
    label: 'Topic',
    name: 'topic',
    placeholder: 'Please choose',
    options: ['General question', 'Booking', 'Feedback'],
    required: false,
  }),
  formCheckbox: formField('formCheckbox', 'Checkbox', CheckboxIcon, 'checkbox', {
    label: 'Send me the newsletter',
    name: 'newsletter',
    required: false,
  }),
  formConsent: formField('formConsent', 'Consent checkbox', ConsentIcon, 'consent', {
    label: 'I agree that my details are stored and used to answer my request.',
    name: 'consent',
    required: true,
  }),
  formSubmit: {
    id: 'formSubmit',
    label: 'Submit button',
    category: 'form',
    icon: SubmitIcon,
    iconClassName: 'bg-teal-100 text-teal-700',
    htmlType: 'button',
    defaultProps: {
      [FORM_KIND_ATTR]: 'form-submit',
      children: 'Send',
      loadingLabel: 'Sending...',
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        alignSelf: 'flex-start',
        padding: '12px 20px',
        backgroundColor: '#111827',
        color: '#ffffff',
        fontFamily: 'inherit',
        fontSize: '15px',
        fontWeight: 600,
        border: 'none',
        borderRadius: '8px',
        cursor: 'pointer',
      },
    },
    defaultSize: { width: 120, height: 44 },
  },
};

export const COMPONENT_REGISTRY: Record<string, ComponentRegistryEntry> = {
  text: {
    id: 'text',
    label: 'Text',
    category: 'basic',
    icon: Type,
    iconClassName: 'bg-purple-100 text-purple-600',
    htmlType: 'p',
    defaultProps: {
      children: 'Text',
      style: {
        fontSize: '16px',
        fontFamily: 'inherit',
        color: '#111827',
        margin: 0,
        padding: '8px',
      },
    },
    defaultSize: { width: 200, height: 40 },
    bindableSlots: {
      children: { label: 'Text', allowedModes: ['read'], scopeHint: 'any' },
    },
  },
  button: {
    id: 'button',
    label: 'Button',
    category: 'basic',
    icon: Square,
    iconClassName: 'bg-green-100 text-green-600',
    htmlType: 'button',
    defaultProps: {
      children: 'Button',
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '8px 16px',
        backgroundColor: '#111827',
        color: 'white',
        fontFamily: 'inherit',
        fontSize: '14px',
        fontWeight: 500,
        border: 'none',
        borderRadius: '6px',
        cursor: 'pointer',
      },
    },
    defaultSize: { width: 120, height: 40 },
    bindableSlots: {
      children: { label: 'Label', allowedModes: ['read'], scopeHint: 'any' },
    },
  },
  // A text link. Its target is a page path, an anchor, https, mailto or tel
  // (src/lib/links/safeHref.ts), set in the Link section or bound: inside a
  // product list `{{product.href}}` links each product to its product page.
  link: {
    id: 'link',
    label: 'Link',
    category: 'basic',
    icon: LinkIcon,
    iconClassName: 'bg-sky-100 text-sky-600',
    htmlType: 'a',
    defaultProps: {
      children: 'Link',
      href: '/',
      style: {
        display: 'inline-block',
        fontSize: '16px',
        fontFamily: 'inherit',
        color: '#111827',
        textDecoration: 'underline',
        padding: '4px',
      },
    },
    defaultSize: { width: 120, height: 32 },
    bindableSlots: {
      children: { label: 'Text', allowedModes: ['read'], scopeHint: 'any' },
      href: { label: 'Link', allowedModes: ['read'], scopeHint: 'any' },
    },
  },
  // The sticky mobile call to action (published site essentials, decision 7,
  // src/lib/stickyCta/stickyCta.ts): a bar with one link, pinned to the bottom
  // of the screen on the smallest breakpoint of the published page and the
  // preview, a normal block on the canvas. The bar is the node (styled like
  // any div); its link is drawn from the cta* and button* props. At most one
  // per page (PageModel.insertRegistryComponent).
  stickyCta: {
    id: 'stickyCta',
    label: 'Sticky call to action',
    category: 'basic',
    icon: StickyCtaIcon,
    iconClassName: 'bg-green-100 text-green-600',
    htmlType: 'div',
    defaultProps: {
      [STICKY_CTA_ATTR]: STICKY_CTA_MARKER,
      ...DEFAULT_STICKY_CTA,
      style: {
        padding: '12px 16px',
        backgroundColor: '#ffffff',
        borderTop: '1px solid rgba(17, 24, 39, 0.08)',
        boxShadow: '0 -6px 20px rgba(17, 24, 39, 0.08)',
        fontFamily: 'inherit',
      },
    },
    defaultSize: { width: 390, height: 72 },
  },
  // A Google Maps embed (src/lib/mapEmbed/mapEmbed.ts): a box whose map is
  // described by props (mapUrl, mapAddress, mapTitle) and drawn by the renderers.
  // The published page shows a placeholder until the visitor consents to maps;
  // the canvas and the preview never load the map.
  mapEmbed: {
    id: 'mapEmbed',
    label: 'Google Map',
    category: 'basic',
    icon: MapEmbedIcon,
    iconClassName: 'bg-blue-100 text-blue-600',
    htmlType: 'div',
    defaultProps: {
      // No sample address: a sample would publish a map of somewhere else. The
      // placeholder asks for one until the owner sets it.
      [MAP_EMBED_ATTR]: MAP_EMBED_MARKER,
      style: {
        width: '100%',
        height: '360px',
        overflow: 'hidden',
        borderRadius: '8px',
      },
    },
    defaultSize: { width: 640, height: 360 },
  },
  // An FX scene box (src/lib/fxScene/fxScene.ts): a container that draws a Lumitra FX
  // scene behind its children. It starts as the lumitra.co hero, over that hero's own
  // painted background, which is what shows wherever the scene is not drawn. The
  // generator and an agent's site operations write its scene through one checked reader
  // (src/lib/fxScene/generation.ts); the stored scene itself is never printed into a prompt.
  fxScene: {
    id: 'fxScene',
    label: 'FX scene',
    category: 'layout',
    icon: FxSceneIcon,
    iconClassName: 'bg-amber-100 text-amber-700',
    htmlType: 'div',
    defaultProps: {
      [FX_ATTR]: FX_MARKER,
      [FX_PROP]: FX_DEFAULT.stored,
      style: {
        position: 'relative',
        width: '100%',
        minHeight: '480px',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'center',
        alignItems: 'center',
        padding: '48px 24px',
        background: FX_DEFAULT.background,
      },
    },
    defaultSize: { width: 960, height: 480 },
  },
  image: {
    id: 'image',
    label: 'Image',
    category: 'basic',
    icon: ImageIcon,
    iconClassName: 'bg-orange-100 text-orange-600',
    htmlType: 'img',
    defaultProps: {
      src: '/images/sample-image.jpg',
      alt: 'Image',
      draggable: false,
      style: {
        display: 'block',
        width: '240px',
        height: '160px',
        borderRadius: '8px',
        objectFit: 'cover',
        userSelect: 'none',
      },
    },
    defaultSize: { width: 240, height: 160 },
    bindableSlots: {
      src: { label: 'Image source', allowedModes: ['read'], scopeHint: 'any' },
      alt: { label: 'Alt text', allowedModes: ['read'], scopeHint: 'any' },
    },
  },
  // A video stored with the site (plan docs/plans/2026-12-03-site-video-files.md): empty until a file is
  // uploaded in the properties panel's Video section, with controls so a visitor can always play and stop it.
  video: {
    id: 'video',
    label: 'Video',
    category: 'basic',
    icon: VideoIcon,
    iconClassName: 'bg-orange-100 text-orange-600',
    htmlType: 'video',
    defaultProps: {
      controls: true,
      playsInline: true,
      preload: 'metadata',
      'aria-label': 'Video',
      style: {
        display: 'block',
        width: '100%',
        height: 'auto',
        aspectRatio: '16 / 9',
        borderRadius: '8px',
        backgroundColor: '#000000',
      },
    },
    defaultSize: { width: 640, height: 360 },
  },
  container: {
    id: 'container',
    label: 'Container',
    category: 'basic',
    icon: ContainerIcon,
    iconClassName: 'bg-blue-100 text-blue-600',
    htmlType: 'div',
    defaultProps: {
      // Fluid defaults: inside a tree, Container fills its parent and grows
      // with children. As a floating element on the canvas, the GroundWrapper
      // in ResponsivePageRenderer falls back to `defaultSize` when width /
      // height aren't fixed pixels, so Container still appears as a visible
      // 240×160-ish box on empty canvas while behaving properly in the tree.
      style: {
        display: 'block',
        width: '100%',
        height: 'auto',
        minHeight: '80px',
        padding: '16px',
        backgroundColor: '#f9fafb',
        border: '1px dashed #d1d5db',
        borderRadius: '8px',
      },
    },
    defaultSize: { width: 240, height: 160 },
  },
  stack: {
    id: 'stack',
    label: 'Stack',
    category: 'layout',
    icon: AlignVerticalSpaceAround,
    iconClassName: 'bg-purple-100 text-purple-600',
    htmlType: 'div',
    defaultProps: {
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        padding: '16px',
        width: '240px',
        minHeight: '120px',
        backgroundColor: '#f9fafb',
        border: '1px dashed #d1d5db',
        borderRadius: '8px',
      },
    },
    defaultSize: { width: 240, height: 160 },
  },
  grid: {
    id: 'grid',
    label: 'Grid',
    category: 'layout',
    icon: GridIcon,
    iconClassName: 'bg-pink-100 text-pink-600',
    htmlType: 'div',
    defaultProps: {
      style: {
        display: 'grid',
        gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
        gap: '12px',
        padding: '16px',
        width: '360px',
        minHeight: '160px',
        backgroundColor: '#f9fafb',
        border: '1px dashed #d1d5db',
        borderRadius: '8px',
      },
    },
    defaultSize: { width: 360, height: 200 },
  },
  flex: {
    id: 'flex',
    label: 'Flex',
    category: 'layout',
    icon: Columns,
    iconClassName: 'bg-cyan-100 text-cyan-600',
    htmlType: 'div',
    defaultProps: {
      style: {
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center',
        gap: '12px',
        padding: '16px',
        width: '360px',
        minHeight: '80px',
        backgroundColor: '#f9fafb',
        border: '1px dashed #d1d5db',
        borderRadius: '8px',
      },
    },
    defaultSize: { width: 360, height: 120 },
  },
  card: {
    id: 'card',
    label: 'Card',
    category: 'layout',
    icon: LayoutGrid,
    iconClassName: 'bg-gray-100 text-gray-600',
    htmlType: 'div',
    defaultProps: {
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        padding: '20px',
        width: '280px',
        minHeight: '160px',
        backgroundColor: 'white',
        border: '1px solid #e5e7eb',
        borderRadius: '12px',
        boxShadow: '0 1px 3px rgba(0, 0, 0, 0.08)',
      },
    },
    defaultSize: { width: 280, height: 200 },
  },

  // ---------- DATA COMPONENTS (Phase 1 placeholders) ----------
  // Registry entries only. Real rendering — collection fetch, row scope
  // propagation, template resolution — lands in the wave-2 spec
  // `data-bindings-read-only-data-components`. Phase 1 ships a dashed-box
  // placeholder via the `data-component-kind` attribute branch in
  // `createComponentElement`.
  collection: {
    id: 'collection',
    label: 'Collection',
    category: 'data',
    dataComponentKind: 'collection',
    icon: ListIcon,
    iconClassName: 'bg-emerald-100 text-emerald-600',
    htmlType: 'div',
    defaultProps: {
      // `data-component-kind` is the dispatch marker the renderer reads to
      // pick the placeholder branch. It also survives a static-HTML render
      // pass so Wave 2 hydration can find these nodes.
      'data-component-kind': 'collection',
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        padding: '16px',
        minHeight: '120px',
        border: '1px dashed #d1d5db',
        borderRadius: '8px',
        backgroundColor: '#f9fafb',
      },
    },
    defaultSize: { width: 360, height: 240 },
    bindableSlots: {
      collection: {
        label: 'Source collection',
        allowedModes: ['read'],
        scopeHint: 'collection',
      },
      // `filter`, `sort`, `limit` are transient query props the wave-2 picker
      // surfaces; declared here so the picker has them in its menu from day
      // one even though Phase 1 doesn't act on them.
      filter: { label: 'Filter', allowedModes: ['read'], scopeHint: 'collection' },
      sort: { label: 'Sort', allowedModes: ['read'], scopeHint: 'collection' },
      limit: { label: 'Limit', allowedModes: ['read'], scopeHint: 'collection' },
    },
  },
  recordView: {
    id: 'recordView',
    label: 'Record view',
    category: 'data',
    dataComponentKind: 'record-view',
    icon: FileTextIcon,
    iconClassName: 'bg-emerald-100 text-emerald-600',
    htmlType: 'div',
    defaultProps: {
      'data-component-kind': 'record-view',
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        padding: '16px',
        minHeight: '120px',
        border: '1px dashed #d1d5db',
        borderRadius: '8px',
        backgroundColor: '#f9fafb',
      },
    },
    defaultSize: { width: 320, height: 200 },
    bindableSlots: {
      // A single row selected by page route param / explicit collectionId+id.
      record: { label: 'Record', allowedModes: ['read'], scopeHint: 'row' },
    },
  },
  tableView: {
    id: 'tableView',
    label: 'Table view',
    category: 'data',
    dataComponentKind: 'table-view',
    icon: TableIcon,
    iconClassName: 'bg-emerald-100 text-emerald-600',
    htmlType: 'div',
    defaultProps: {
      'data-component-kind': 'table-view',
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
        padding: '16px',
        minHeight: '160px',
        border: '1px dashed #d1d5db',
        borderRadius: '8px',
        backgroundColor: '#f9fafb',
      },
    },
    defaultSize: { width: 480, height: 280 },
    bindableSlots: {
      collection: {
        label: 'Source collection',
        allowedModes: ['read'],
        scopeHint: 'collection',
      },
      filter: { label: 'Filter', allowedModes: ['read'], scopeHint: 'collection' },
      sort: { label: 'Sort', allowedModes: ['read'], scopeHint: 'collection' },
      limit: { label: 'Limit', allowedModes: ['read'], scopeHint: 'collection' },
    },
  },

  // ---------- COMMERCE COMPONENTS (Track C storefront blocks) ----------
  // Draggable, bindable canvas blocks for the owned-commerce storefront. They
  // mirror the CMS data components above: a `data-component-kind` marker the
  // renderer dispatches on, and `bindableSlots` the binding picker reads. The
  // real runtime lives in the Track C renderers (src/lib/renderer/commerce/*);
  // `createComponentElement` routes each kind to its renderer when bound and
  // ships a dashed-box placeholder for an UNBOUND source component.
  //
  // Two of the six are SOURCE components gated on a read-binding: `product-list`
  // (the `products` catalog marker) and `product-detail` (the `product` marker).
  // The other four are context-driven controls: `variant-selector` reads the
  // surrounding product frame from scope, and `add-to-cart` / `cart-view` /
  // `checkout-button` read the client cart / selection from React context, so
  // they carry no data-source slot.
  productList: {
    id: 'productList',
    label: 'Product list',
    category: 'commerce',
    dataComponentKind: 'product-list',
    icon: ShoppingBagIcon,
    iconClassName: 'bg-indigo-100 text-indigo-600',
    htmlType: 'div',
    defaultProps: {
      'data-component-kind': 'product-list',
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        padding: '16px',
        minHeight: '120px',
        border: '1px dashed #d1d5db',
        borderRadius: '8px',
        backgroundColor: '#f9fafb',
      },
    },
    defaultSize: { width: 360, height: 240 },
    bindableSlots: {
      // `products` is the marker that this node is bound to the product catalog.
      // Unlike the CMS `collection` slot there is no source id to resolve
      // (`listProducts` lists the whole catalog): presence of a read-binding is
      // all that gates the fetch. Resolves against the commerce catalog (the
      // `collection` scope is the closest analog the picker filters by).
      products: {
        label: 'Source catalog',
        allowedModes: ['read'],
        scopeHint: 'collection',
      },
    },
  },
  productDetail: {
    id: 'productDetail',
    label: 'Product detail',
    category: 'commerce',
    dataComponentKind: 'product-detail',
    icon: PackageIcon,
    iconClassName: 'bg-indigo-100 text-indigo-600',
    htmlType: 'div',
    defaultProps: {
      'data-component-kind': 'product-detail',
      style: {
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        padding: '16px',
        minHeight: '120px',
        border: '1px dashed #d1d5db',
        borderRadius: '8px',
        backgroundColor: '#f9fafb',
      },
    },
    defaultSize: { width: 320, height: 240 },
    bindableSlots: {
      // A single product resolved from the dynamic-route param
      // (`{{page.params.handle}}`); descendants resolve `{{product.*}}`,
      // `{{variant.*}}`, and `{{availability.*}}` against the pushed frames.
      product: { label: 'Product', allowedModes: ['read'], scopeHint: 'product' },
    },
  },
  variantSelector: {
    id: 'variantSelector',
    label: 'Variant selector',
    category: 'commerce',
    dataComponentKind: 'variant-selector',
    icon: SlidersIcon,
    iconClassName: 'bg-indigo-100 text-indigo-600',
    htmlType: 'div',
    // Its option template, choice buttons and availability messages arrive as part
    // nodes in the site language (src/lib/commerce/parts.ts). No data-source slot:
    // the selector reads its product from the surrounding product frame (pushed by
    // an enclosing product-detail) and re-pushes the SELECTED variant so descendant
    // `{{variant.*}}` re-resolve to the choice.
    defaultProps: {
      'data-component-kind': 'variant-selector',
      style: { ...VARIANT_CONTROL_STYLE },
    },
    defaultSize: { width: 320, height: 140 },
  },
  addToCart: {
    id: 'addToCart',
    label: 'Add to cart',
    category: 'commerce',
    dataComponentKind: 'add-to-cart',
    icon: CirclePlusIcon,
    iconClassName: 'bg-indigo-100 text-indigo-600',
    htmlType: 'div',
    // Its button, labels and error arrive as part nodes in the site language
    // (src/lib/commerce/parts.ts). The selected variant comes from the
    // VariantSelector via React context; the label binds like any text, on its part.
    defaultProps: {
      'data-component-kind': 'add-to-cart',
      style: { ...ADD_TO_CART_CONTROL_STYLE },
    },
    defaultSize: { width: 200, height: 48 },
  },
  cartView: {
    id: 'cartView',
    label: 'Cart',
    category: 'commerce',
    dataComponentKind: 'cart-view',
    icon: ShoppingCartIcon,
    iconClassName: 'bg-indigo-100 text-indigo-600',
    htmlType: 'div',
    // Its empty message, line template, subtotal and notice arrive as part nodes in
    // the site language (src/lib/commerce/parts.ts); the lines come from the client
    // cart (React context), so there is no data-source slot.
    defaultProps: {
      'data-component-kind': 'cart-view',
      style: { ...CART_CONTROL_STYLE },
    },
    defaultSize: { width: 400, height: 280 },
  },
  checkoutButton: {
    id: 'checkoutButton',
    label: 'Checkout',
    category: 'commerce',
    dataComponentKind: 'checkout-button',
    icon: CreditCardIcon,
    iconClassName: 'bg-indigo-100 text-indigo-600',
    htmlType: 'div',
    // Its button, payment step and messages arrive as child nodes, each a part the
    // designer styles and retypes (src/lib/commerce/parts.ts, added by
    // PageModel.insertRegistryComponent in the site language). What they do stays
    // the island's, so there is no label prop and no bindable slot here.
    defaultProps: {
      'data-component-kind': 'checkout-button',
      style: { ...CHECKOUT_CONTROL_STYLE },
    },
    defaultSize: { width: 360, height: 48 },
  },

  ...FORM_COMPONENTS,
  ...INTERACTIVE_COMPONENTS,
};

export const listComponentsByCategory = (
  category: ComponentCategory
): ComponentRegistryEntry[] =>
  Object.values(COMPONENT_REGISTRY).filter((entry) => entry.category === category);

export const getComponentEntry = (id: string): ComponentRegistryEntry | undefined =>
  COMPONENT_REGISTRY[id];

/**
 * Look up the bindable-slot metadata for a registry entry. Returns an empty
 * object for entries that have no `bindableSlots` declared, so the editor
 * binding picker (wave-2 spec) can call this unconditionally without a
 * null-check at every call site.
 */
export const getBindableSlotsFor = (
  componentTypeId: string
): Record<string, BindableSlotMeta> =>
  COMPONENT_REGISTRY[componentTypeId]?.bindableSlots ?? {};

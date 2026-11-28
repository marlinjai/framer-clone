import 'server-only';

// src/server/mcp/catalogTools.ts
//
// The catalogue tools of the Lumitra Sites MCP endpoint (plan docs/plans/2026-11-27-agent-catalogue-tools.md:
// the reads of slice 1, the product writes of slice 3a, the stock writes of slice 3b). Each tool is one catalogue operation (src/server/catalogOps), run as the verified key's
// caller, so the endpoint has no catalogue path of its own: the access checks, the site lookup and the
// company scope all come from the library.
//
// Every tool names a SITE: the catalogue belongs to the project (decided by Marlin on 2026-11-28), so an agent reads
// and changes the catalogue of that site. A write reaches only the site's own products (src/server/catalogOps/writes.ts).
// Prices are whole cents in EUR.
//
// Built by a factory that tools.ts calls with its own helpers (the read budget, the result shapes), so this
// file imports nothing from tools.ts and the two never form an import cycle.

import { z } from 'zod';

import { MAX_SEARCH_LENGTH } from '@/server/catalog/repository/products';
import { getSiteProduct, listSiteProducts, type CatalogOpsResult, type CatalogOpsDeps } from '@/server/catalogOps';
import {
  adjustSiteStock,
  createSiteProduct,
  setSiteProductOptions,
  setSiteStock,
  updateSiteProduct,
  updateSiteVariant,
  type AgentOptionInput,
  type CreateSiteProductInput,
  type UpdateSiteProductInput,
} from '@/server/catalogOps/writes';
import { MAX_OPTIONS, MAX_OPTION_VALUES } from '@/lib/catalog/types';
import { catalogChangeGate, type GatedChange } from '@/server/catalogOps/liveGate';
import type { ApprovalSubject } from './approvals';
import type { ToolContext, ToolDef, ToolResult } from './tools';

/** What tools.ts lends these tools. */
export interface CatalogToolKit {
  /** Runs `run` under the key's read budget. */
  read: (ctx: ToolContext, run: () => Promise<ToolResult>) => Promise<ToolResult>;
  /** Runs `run` under the key's write budget (one write of a key at a time). */
  write: (ctx: ToolContext, run: () => Promise<ToolResult>) => Promise<ToolResult>;
  /** The person's yes (the site publish confirmation: a dialog, or an approval link), then `write` under the write budget. */
  approve: (
    ctx: ToolContext,
    subject: ApprovalSubject,
    summary: string,
    approvalId: string | undefined,
    done: string,
    write: () => Promise<ToolResult>,
  ) => Promise<ToolResult>;
  toolResult: (output: Record<string, unknown>, isError: boolean) => ToolResult;
  errorResult: (error: { code: string; message: string; [k: string]: unknown }) => ToolResult;
}

/** The catalogue operations' dependencies on the endpoint's own (the site lookup shares the branch deps). */
function catalogDeps(ctx: ToolContext): CatalogOpsDeps {
  return { branches: ctx.deps.branches ?? {} };
}

const siteId = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe("The site whose shop catalogue is meant, from list_sites. A branch id reads its site's catalogue.");
const productId = z.string().trim().min(1).max(200).describe('A product id, from list_products.');

const listArgs = z.strictObject({
  siteId,
  q: z
    .string()
    .max(MAX_SEARCH_LENGTH)
    .optional()
    .describe('Words that must all occur in the title, type, tags, description or a variant SKU.'),
  status: z
    .enum(['draft', 'published', 'archived', 'all'])
    .optional()
    .describe('Without it: draft and published products (not archived). `all` includes archived ones.'),
  type: z.string().trim().min(1).max(100).optional().describe('Only this product type (exact).'),
  stock: z
    .enum(['in_stock', 'out_of_stock', 'untracked'])
    .optional()
    .describe('in_stock: tracked with units available; out_of_stock: tracked with none; untracked: stock not tracked.'),
  sort: z.enum(['updated', 'title', 'created', 'price', 'stock']).optional().describe('Default: updated, newest first.'),
  dir: z.enum(['asc', 'desc']).optional(),
  cursor: z.string().min(1).max(2000).optional().describe('The nextCursor of the previous page (same sort and direction).'),
  limit: z.number().int().min(1).max(100).optional().describe('Products per page, default 50.'),
});

const approvalId = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .optional()
  .describe(
    "Only after the person approved a live shop change through the approval link: the approvalId the previous call answered. Send the same other arguments again.",
  );

// ---------- write arguments ----------
// Shapes and sizes only; every rule of the catalogue (handles, SKUs, kinds, the variant limit) is the repository's,
// so a refusal names the same field and code as in the editor.

const cents = z.number().int().min(0).max(2_147_483_647);
const variantId = z.string().trim().min(1).max(200).describe('A variant id, from get_product.');
const productFields = {
  productType: z.string().max(100).nullable().optional().describe('A free product type, for example "Rings"; null clears it.'),
  tags: z.array(z.string().max(50)).max(50).optional().describe('The full list of tags (replaces the stored ones).'),
  description: z.string().max(4000).nullable().optional().describe('Plain text; null clears it.'),
  taxClass: z.enum(['standard', 'reduced', 'zero']).optional().describe('German VAT class: standard 19 %, reduced 7 %, zero.'),
  priceBasis: z.enum(['net', 'gross']).optional().describe('Whether prices are entered net or gross of VAT.'),
  unitLabel: z.string().max(20).optional().describe('The unit a price is for, for example "piece" or "hour".'),
  seoTitle: z.string().max(120).nullable().optional(),
  seoDescription: z.string().max(320).nullable().optional(),
};

const createArgs = z.strictObject({
  siteId,
  idempotencyKey: z
    .string()
    .trim()
    .min(8)
    .max(200)
    .describe('Your own unique key for this product, for example a UUID. Repeating the call with the same key answers the same product instead of making a second one.'),
  title: z.string().max(300),
  kind: z.enum(['physical', 'service']).optional().describe('physical (default): has stock and may get options; service: one variant, no stock.'),
  status: z.enum(['draft', 'published']).optional().describe('Default draft. published puts it on the site\'s shop.'),
  price: cents.nullable().optional().describe('The price in whole cents (4900 is 49.00 EUR); null or absent for none yet.'),
  handle: z.string().max(120).optional().describe('The address part, lower case words with hyphens; made from the title when absent.'),
  ...productFields,
  approvalId,
});

const updateArgs = z
  .strictObject({
    siteId,
    productId,
    title: z.string().max(300).optional(),
    handle: z.string().max(120).optional(),
    kind: z.enum(['physical', 'service']).optional().describe('A product with options or several variants cannot become a service.'),
    status: z.enum(['draft', 'published', 'archived']).optional().describe('archived takes it off the shop and keeps it for orders; draft or published brings it back.'),
    ...productFields,
    approvalId,
  })
  .refine((a) => Object.keys(a).some((k) => !['siteId', 'productId', 'approvalId'].includes(k)), { message: 'name at least one field to change' });

const optionValue = z.union([
  z.string().max(100),
  z.strictObject({ id: z.string().min(1).max(200).optional(), value: z.string().max(100) }),
]);
const optionsArgs = z.strictObject({
  siteId,
  productId,
  options: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(200).optional(),
        title: z.string().max(100).describe('The option name, for example "Size".'),
        values: z.array(optionValue).min(1).max(MAX_OPTION_VALUES).describe('The values, for example ["52", "54"].'),
      }),
    )
    .max(MAX_OPTIONS)
    .describe(`The product's full option list, at most ${MAX_OPTIONS}; an empty list removes every option.`),
  approvalId,
});

const variantArgs = z
  .strictObject({
    siteId,
    productId,
    variantId,
    sku: z.string().max(64).nullable().optional().describe('Unique in the shop; stock is kept per SKU.'),
    barcode: z.string().max(64).nullable().optional(),
    price: cents.nullable().optional().describe('Whole cents.'),
    compareAt: cents.nullable().optional().describe('The struck-through former price in whole cents; null for none.'),
    manageInventory: z.boolean().optional().describe('Whether stock is tracked for this variant (never for a service).'),
    allowBackorder: z.boolean().optional().describe('Whether it may still be sold when out of stock.'),
    approvalId,
  })
  .refine((a) => Object.keys(a).some((k) => !['siteId', 'productId', 'variantId', 'approvalId'].includes(k)), { message: 'name at least one field to change' });

const adjustArgs = z.strictObject({
  siteId,
  productId,
  variantId,
  delta: z
    .number()
    .int()
    .min(-1_000_000_000)
    .max(1_000_000_000)
    .describe('Units in (positive, for example a delivery of 12) or out (negative, for example -2 broken); never 0.'),
  idempotencyKey: z
    .string()
    .trim()
    .min(8)
    .max(200)
    .describe('Your own unique key for this stock change, for example a UUID or the delivery note number. Repeating the call with the same key books nothing again.'),
});

const setStockArgs = z.strictObject({
  siteId,
  productId,
  variantId,
  available: z.number().int().min(0).max(1_000_000_000).describe('The units available to sell after the change (a count, not a change).'),
});

/** The arguments without the approval id, as the catalogue operations take them. */
function withoutApproval<T extends { approvalId?: string }>(args: T): Omit<T, 'approvalId'> {
  const rest: Partial<T> = { ...args };
  delete rest.approvalId;
  return rest as Omit<T, 'approvalId'>;
}

const LIVE_SHOP_NOTE =
  ' On a shop that takes real orders the PERSON approves this change first: through your client\'s confirmation dialog, or this tool answers `approvalRequired` with an `approvalUrl` and a `summary`; give both to the person, who opens the link, signs in and approves; then call again with the same arguments and `approvalId`. You cannot approve it yourself.';

const WRITE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

/** The catalogue tools, with tools.ts's helpers. */
export function catalogToolDefs(kit: CatalogToolKit): ToolDef[] {
  const answer = <T>(result: CatalogOpsResult<T>): ToolResult =>
    result.ok ? kit.toolResult(result.value as Record<string, unknown>, false) : kit.errorResult(result.error);

  /**
   * A change the live shop rule may hold for a person's yes (src/server/catalogOps/liveGate.ts): the gate's checks
   * under the read budget, then the write at once, or after the person approved this exact change.
   */
  const gated = (ctx: ToolContext, change: GatedChange, approval: string | undefined, write: (saleState: string | undefined) => Promise<ToolResult>) =>
    kit.read(ctx, async () => {
      const gate = await catalogChangeGate(ctx.caller, change, catalogDeps(ctx));
      if (!gate.ok) return kit.errorResult(gate.error);
      const saleState = gate.value.saleState;
      if (!gate.value.needsPerson) return kit.write(ctx, () => write(saleState));
      const subject: ApprovalSubject = {
        action: 'catalog',
        tenantId: ctx.key.tenantId,
        keyId: ctx.key.keyId,
        scope: ctx.caller.scope,
        siteId: gate.value.siteId,
        version: 0,
        token: gate.value.fingerprint,
      };
      return kit.approve(ctx, subject, gate.value.summary, approval, 'changed in the shop', () => write(saleState));
    });

  const defs: Array<ToolDef<z.ZodType>> = [
    {
      name: 'list_products',
      title: 'List shop products',
      description:
        "The products in a site's shop catalogue, as the editor's Catalog table lists them: id, title, handle, kind (physical or service), status, product type, variant count, lowest and highest price in cents, available stock (null when not tracked), the single variant when there is just one, and the last change. Paged: pass nextCursor as cursor for the next page (null means the last). Every product and service the site's shop could sell is here, drafts included.",
      args: listArgs,
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: (ctx, args) => kit.read(ctx, async () => answer(await listSiteProducts(ctx.caller, args as z.infer<typeof listArgs>, catalogDeps(ctx)))),
    },
    {
      name: 'get_product',
      title: 'Read a shop product',
      description:
        "One product of a site's shop catalogue: its fields (title, handle, kind, status, type, tags, description, tax class, price basis net or gross, unit label, SEO title and description), its options with their values, every variant (SKU, barcode, price and compare-at price in cents, stock tracking, backorder, available stock, its option values) and its images. A product of another company, or one this site does not show, is not_found.",
      args: z.strictObject({ siteId, productId }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      run: (ctx, args) =>
        kit.read(ctx, async () => {
          const a = args as { siteId: string; productId: string };
          return answer(await getSiteProduct(ctx.caller, a, catalogDeps(ctx)));
        }),
    },
    {
      name: 'create_product',
      title: 'Create a shop product',
      description:
        "Adds a product or service to a site's shop catalogue, as a draft unless status is published. A physical product starts with one variant with a generated SKU and tracked stock (set options with set_product_options for sizes or colours); a service has one variant without stock. The other fields (description, tax class, tags, SEO and so on) can be given here too. Requires an owner or admin key. Repeat with the same idempotencyKey after a timeout: the answer is the same product with replayed true, never a second one. A repeat answers the product as it is: it never undoes a change made since, and never applies a changed price, status or handle (use update_product and update_variant for those); one with another title or kind is refused." + LIVE_SHOP_NOTE,
      args: createArgs,
      annotations: { ...WRITE_ANNOTATIONS, idempotentHint: true },
      confirms: true,
      run: (ctx, args) => {
        const a = args as CreateSiteProductInput & { approvalId?: string };
        const input = withoutApproval(a);
        return gated(ctx, { tool: 'create_product', args: input }, a.approvalId, async () => answer(await createSiteProduct(ctx.caller, input, catalogDeps(ctx))));
      },
    },
    {
      name: 'update_product',
      title: 'Change a shop product',
      description:
        "Changes a product's own fields, only the ones named: title, handle, kind, status (draft, published or archived), product type, tags, description, tax class, price basis, unit label, SEO title and description. Prices are per variant (update_variant). Only a product of this site's own catalogue; a product of another site is not_found." + LIVE_SHOP_NOTE,
      args: updateArgs,
      annotations: { ...WRITE_ANNOTATIONS, idempotentHint: true },
      confirms: true,
      run: (ctx, args) => {
        const a = args as UpdateSiteProductInput & { approvalId?: string };
        const input = withoutApproval(a);
        return gated(ctx, { tool: 'update_product', args: input }, a.approvalId, async (state) => answer(await updateSiteProduct(ctx.caller, input, catalogDeps(ctx), state)));
      },
    },
    {
      name: 'set_product_options',
      title: "Set a product's options",
      description:
        `Replaces a physical product's options (at most ${MAX_OPTIONS}, for example Size and Colour) and so its variants, one per combination (at most 100). Send the full list each time. Options and values are matched to the stored ones by name (or id), so a value kept keeps its variant's price, stock and SKU; a value left out removes its variant. A new variant starts with the price, stock tracking and backorder setting of a kept variant (or of the product's first variant), a generated SKU and no stock: change each with update_variant.` + LIVE_SHOP_NOTE,
      args: optionsArgs,
      annotations: { ...WRITE_ANNOTATIONS, destructiveHint: true, idempotentHint: true },
      confirms: true,
      run: (ctx, args) => {
        const a = args as { siteId: string; productId: string; options: AgentOptionInput[]; approvalId?: string };
        const input = withoutApproval(a);
        return gated(ctx, { tool: 'set_product_options', args: input }, a.approvalId, async (state) =>
          answer(await setSiteProductOptions(ctx.caller, input, catalogDeps(ctx), state)),
        );
      },
    },
    {
      name: 'update_variant',
      title: 'Change a product variant',
      description:
        "Changes one variant of a product: SKU, barcode, price and compare-at price in whole cents, whether stock is tracked, whether it may be sold out of stock. Only the fields named change. Stock levels are changed with adjust_stock or set_stock." + LIVE_SHOP_NOTE,
      args: variantArgs,
      annotations: { ...WRITE_ANNOTATIONS, idempotentHint: true },
      confirms: true,
      run: (ctx, args) => {
        const a = args as Parameters<typeof updateSiteVariant>[1] & { approvalId?: string };
        const input = withoutApproval(a);
        return gated(ctx, { tool: 'update_variant', args: input }, a.approvalId, async (state) => answer(await updateSiteVariant(ctx.caller, input, catalogDeps(ctx), state)));
      },
    },
    {
      name: 'adjust_stock',
      title: "Move a variant's stock",
      description:
        "Books a stock change for one variant that tracks stock: delta units in (positive) or out (negative), recorded in the stock ledger at the shop's main stock location. Use it for deliveries, breakage or a counted difference. Requires your own idempotencyKey: repeating the call with the same key books nothing again (replayed true); the same key with another delta or variant is refused. The available stock cannot go below zero, nor below what open orders have reserved (stock_below_reserved).",
      args: adjustArgs,
      annotations: { ...WRITE_ANNOTATIONS, idempotentHint: true },
      run: (ctx, args) =>
        kit.write(ctx, async () => answer(await adjustSiteStock(ctx.caller, args as z.infer<typeof adjustArgs>, catalogDeps(ctx)))),
    },
    {
      name: 'set_stock',
      title: "Set a variant's stock",
      description:
        "Sets one variant's available stock to a count, as the editor's stock cell does: the difference is booked in the stock ledger. Use it after a stocktake; use adjust_stock for deliveries and other changes. The variant must track stock and have a SKU. Cannot go below what open orders have reserved (stock_below_reserved).",
      args: setStockArgs,
      annotations: { ...WRITE_ANNOTATIONS, idempotentHint: true },
      run: (ctx, args) =>
        kit.write(ctx, async () => answer(await setSiteStock(ctx.caller, args as z.infer<typeof setStockArgs>, catalogDeps(ctx)))),
    },
  ];
  return defs as ToolDef[];
}

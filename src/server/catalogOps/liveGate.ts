import 'server-only';

// src/server/catalogOps/liveGate.ts
//
// Which agent catalogue changes need a person's yes (decided by Marlin on 2026-11-28, plan
// docs/plans/2026-11-27-agent-catalogue-tools.md, "Live shop changes"): none while the site's shop is pre-launch;
// once it takes real orders (src/server/catalog/repository/liveShop.ts), every change that puts something on sale
// or changes what a buyer pays:
//   - create_product with status published;
//   - update_product to status published, from draft or archived;
//   - update_variant changing the price or the compare-at price of a variant of a published product;
//   - set_product_options on a published product (it adds or removes buyable variants and their prices).
// Archiving, drafts, texts, stock and anything on a draft product need no yes: they take nothing on sale.
//
// This runs the same checks as the write (editSite, the site, the site gate) and writes nothing. The tool then asks
// the person through the site publish confirmation (a dialog, or an approval link) bound to the fingerprint of the
// exact change, and the write runs only after the yes, checking everything again. A product published by someone
// else between this check and the write is not asked about again: the person who published it chose to sell it.

import { createHash } from 'node:crypto';

import type { SiteOpsCaller } from '@/lib/siteOps/types';
import { getProduct } from '@/server/catalog/repository/products';
import { shopTakesRealOrders } from '@/server/catalog/repository/liveShop';
import { isStripeTestMode, stripeConfig } from '@/server/commerce/payment/stripe/client';

import { runOnSite, type CatalogOpsDeps, type CatalogOpsResult } from './index';
import { productOfSite, type AgentOptionInput, type AgentVariantInput, type CreateSiteProductInput, type UpdateSiteProductInput } from './writes';

/** A change as the gate reads it: the tool and its arguments (without the approval id). */
export type GatedChange =
  | { tool: 'create_product'; args: CreateSiteProductInput }
  | { tool: 'update_product'; args: UpdateSiteProductInput }
  | { tool: 'set_product_options'; args: { siteId: string; productId: string; options: AgentOptionInput[] } }
  | { tool: 'update_variant'; args: { siteId: string; productId: string; variantId: string } & AgentVariantInput };

export type GateAnswer =
  | { needsPerson: false }
  | {
      needsPerson: true;
      /** The main site whose shop changes (the approval link's project). */
      siteId: string;
      /** What the person is shown. */
      summary: string;
      /** SHA-256 of the exact change: an approval for it fits no other change. */
      fingerprint: string;
    };

export interface LiveGateDeps extends CatalogOpsDeps {
  /** Whether the platform runs on Stripe's live keys (defaults to the environment's Stripe configuration). */
  liveStripeKeys?: () => boolean;
}

/** True when the platform's Stripe configuration is complete and uses live keys (sk_live_ or rk_live_). */
export function platformOnLiveStripeKeys(env: Record<string, string | undefined> = process.env): boolean {
  const config = stripeConfig(env);
  return config !== null && !isStripeTestMode(config);
}

const euros = (cents: number | null | undefined) => (cents === null || cents === undefined ? 'no price' : `${(cents / 100).toFixed(2)} EUR`);

/** A short, bounded rendering of a name an author typed (the summary is shown, never run). */
const named = (text: string) => `"${text.replace(/\s+/g, ' ').trim().slice(0, 80)}"`;

export function changeFingerprint(change: GatedChange, mainSiteId: string): string {
  const args: Record<string, unknown> = { ...change.args, siteId: mainSiteId };
  delete args.approvalId;
  const canonical = JSON.stringify(Object.keys(args).sort().map((k) => [k, args[k]]));
  return createHash('sha256').update(`${change.tool}\u0000${canonical}`).digest('hex');
}

/** Whether `change` needs a person's yes, and what they would be shown (see the file header). */
export async function catalogChangeGate(caller: SiteOpsCaller, change: GatedChange, deps: LiveGateDeps = {}): Promise<CatalogOpsResult<GateAnswer>> {
  return runOnSite(caller, change.args.siteId, 'editSite', deps, async ({ scope, siteId }) => {
    let summary: string | null = null;
    if (change.tool === 'create_product') {
      if (change.args.status === 'published') {
        summary = `Create and publish the product ${named(change.args.title)} at ${euros(change.args.price ?? null)} in this site's shop, which takes real orders? Buyers can order it at once.`;
      }
    } else {
      await productOfSite(scope, change.args.productId, siteId);
      const product = await getProduct(scope, change.args.productId);
      if (change.tool === 'update_product') {
        if (change.args.status === 'published' && product.status !== 'published') {
          summary = `Publish the product ${named(product.title)} in this site's shop, which takes real orders? Buyers can order it at once.`;
        }
      } else if (product.status === 'published') {
        if (change.tool === 'set_product_options') {
          const list = change.args.options.map((o) => `${o.title}: ${o.values.map((v) => (typeof v === 'string' ? v : v.value)).join(', ')}`).join('; ');
          summary = `Change the options of the published product ${named(product.title)} to ${list ? named(list) : 'none'} in this site's shop, which takes real orders? Buyable variants are added or removed at once.`;
        } else {
          const variant = product.variants.find((v) => v.id === change.args.variantId);
          const priceChanges = change.args.price !== undefined && change.args.price !== (variant?.price ?? null);
          const compareChanges = change.args.compareAt !== undefined && change.args.compareAt !== (variant?.compareAt ?? null);
          if (variant && (priceChanges || compareChanges)) {
            const label = variant.sku ? `${named(product.title)} (${named(variant.sku)})` : named(product.title);
            const parts = [
              ...(priceChanges ? [`the price from ${euros(variant.price)} to ${euros(change.args.price)}`] : []),
              ...(compareChanges ? [`the former price shown from ${euros(variant.compareAt)} to ${euros(change.args.compareAt)}`] : []),
            ];
            summary = `Change ${parts.join(' and ')} of ${label} in this site's shop, which takes real orders? Buyers pay the new price at once.`;
          }
        }
      }
    }
    if (summary === null) return { needsPerson: false } as GateAnswer;
    if (!(await shopTakesRealOrders(scope, siteId, (deps.liveStripeKeys ?? platformOnLiveStripeKeys)()))) return { needsPerson: false } as GateAnswer;
    return { needsPerson: true, siteId, summary, fingerprint: changeFingerprint(change, siteId) } as GateAnswer;
  });
}

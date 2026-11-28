// src/server/catalog/repository/liveShop.ts
//
// Whether a site's shop TAKES REAL ORDERS (decided by Marlin on 2026-11-28, plan
// docs/plans/2026-11-27-agent-catalogue-tools.md, "Live shop changes"): then an agent's publish of a product and any
// change of a live price need a person's yes. A shop takes real orders when the platform runs on Stripe's LIVE keys
// (on test keys no real money moves, src/server/commerce/payment/stripe/client.ts) AND either
//   - the company's Stripe account may take charges (`payment_account.charges_enabled`): real payments are switched
//     on, so any published page of its sites can sell; or
//   - a Stripe payment of an order of THIS site was paid (`order_payment.paid_at`), even if the account has since
//     been switched off: the shop has sold for real.
// The demo provider (`provider = 'demo'`) never counts: it moves no money. Company scoped like every catalogue read.

import type { CatalogScope } from '../scope';

export async function shopTakesRealOrders(scope: CatalogScope, siteId: string, liveStripeKeys: boolean): Promise<boolean> {
  if (!liveStripeKeys) return false;
  const account = await scope.db
    .selectFrom('payment_account')
    .select('charges_enabled')
    .where('tenant_id', '=', scope.tenantId)
    .where('provider', '=', 'stripe')
    .executeTakeFirst();
  if (account?.charges_enabled) return true;
  const paid = await scope.db
    .selectFrom('order as o')
    .innerJoin('order_payment as p', (join) => join.onRef('p.order_id', '=', 'o.id').onRef('p.tenant_id', '=', 'o.tenant_id'))
    .select('o.id')
    .where('o.tenant_id', '=', scope.tenantId)
    .where('o.site_id', '=', siteId)
    .where('p.provider', '=', 'stripe')
    .where('p.paid_at', 'is not', null)
    .limit(1)
    .executeTakeFirst();
  return paid !== undefined;
}

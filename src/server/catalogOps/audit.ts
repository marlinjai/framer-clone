import 'server-only';

// src/server/catalogOps/audit.ts
//
// One row per catalogue write made through the agent tools (catalog_operation_audits; plan
// docs/plans/2026-11-27-agent-catalogue-tools.md, decision 9): the company, workspace and tenant group of the
// verified caller, the main site whose catalogue changed, the actor (a key id and its non-secret extra ids), the
// tool and the product and variant ids. Ids only, never a title, a text or a price.
//
// Written after the write committed, like the site operations' audit (src/server/siteOps/audit.ts): a failure is
// logged loudly and never undoes a write that already happened.

import type { Prisma, PrismaClient } from '@prisma/client';

import type { SiteOpsCaller } from '@/lib/siteOps/types';
import { getPrismaClient } from '@/server/db';

export type CatalogAuditTool = 'create_product' | 'update_product' | 'set_product_options' | 'update_variant' | 'adjust_stock' | 'set_stock';

export interface CatalogAuditEntry {
  siteId: string;
  tool: CatalogAuditTool;
  productId: string;
  variantId?: string;
}

function actorDetailOf(caller: SiteOpsCaller): Record<string, unknown> | undefined {
  const detail: Record<string, unknown> = {
    ...(caller.actorDetail ?? {}),
    ...(caller.actorLabel ? { label: caller.actorLabel } : {}),
  };
  return Object.keys(detail).length > 0 ? detail : undefined;
}

/** Writes the row; throws on a database failure (recordCatalogWrite is the caller that never throws). */
export async function insertCatalogAudit(prisma: PrismaClient, caller: SiteOpsCaller, entry: CatalogAuditEntry): Promise<void> {
  const actorDetail = actorDetailOf(caller);
  await prisma.catalogOperationAudit.create({
    data: {
      companyId: caller.companyId,
      workspaceId: caller.scope.workspaceId,
      tenantGroupId: caller.scope.tenantGroupId,
      siteId: entry.siteId,
      actorKind: caller.actor.kind,
      actorId: caller.actor.id,
      ...(actorDetail ? { actorDetail: actorDetail as Prisma.InputJsonValue } : {}),
      tool: entry.tool,
      productId: entry.productId,
      variantId: entry.variantId ?? null,
    },
  });
}

/** The audit row of a committed write; a failure is logged and swallowed, never undoing the write. */
export async function recordCatalogWrite(
  caller: SiteOpsCaller,
  entry: CatalogAuditEntry,
  prisma: () => PrismaClient = getPrismaClient,
): Promise<void> {
  try {
    await insertCatalogAudit(prisma(), caller, entry);
  } catch (err) {
    console.error(`[catalog-ops] audit row for ${entry.tool} on product ${entry.productId} could not be written`, err instanceof Error ? err.message : typeof err);
  }
}

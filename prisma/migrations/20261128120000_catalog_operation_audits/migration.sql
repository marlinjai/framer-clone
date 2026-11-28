-- The audit of the agent catalogue tools (docs/plans/2026-11-27-agent-catalogue-tools.md, decision 9): one row per
-- catalogue write made through a company key, ids only. ADDITIVE: one new table, no existing table or row touched.
-- Rollback: rollback.sql beside this file.

-- CreateTable
CREATE TABLE "public"."catalog_operation_audits" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "workspace_id" TEXT NOT NULL,
    "tenant_group_id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,
    "actor_kind" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "actor_detail" JSONB,
    "tool" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "variant_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "catalog_operation_audits_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "catalog_operation_audits_site_id_created_at_idx" ON "public"."catalog_operation_audits"("site_id", "created_at");

-- CreateIndex
CREATE INDEX "catalog_operation_audits_company_id_created_at_idx" ON "public"."catalog_operation_audits"("company_id", "created_at");

-- CreateIndex
CREATE INDEX "catalog_operation_audits_workspace_id_idx" ON "public"."catalog_operation_audits"("workspace_id");

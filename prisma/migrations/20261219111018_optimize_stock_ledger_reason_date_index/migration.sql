-- PROPOSED. Not yet applied to the production Supabase database --
-- see the deployment note in the performance report for how to
-- apply this one safely (CONCURRENTLY, by hand, outside this
-- migration) before running `prisma migrate deploy` against
-- production, so deploy only has to record it as already done.
--
-- Low-urgency, additive optimization for a growing
-- stock_ledger_entries table: replaces the reason-only index with
-- a composite (reason, transactionDate) index, which still serves
-- a reason-only filter (leftmost prefix) and additionally serves
-- dashboardOverview.service.mjs's "most dispatched in the last 90
-- days" query, which filters on both columns together.

-- DropIndex
DROP INDEX "stock_ledger_entries_reason_idx";

-- CreateIndex
CREATE INDEX "stock_ledger_entries_reason_transactionDate_idx" ON "stock_ledger_entries"("reason", "transactionDate");

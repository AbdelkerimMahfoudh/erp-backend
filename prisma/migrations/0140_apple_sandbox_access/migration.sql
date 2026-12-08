-- 0140 (owner, 2026-12-08; docs/123 §4.5, docs/124): access from Apple Sandbox purchases on the production server.
-- Additive only. Rollback: drop the column.
--
-- App Review signs up a fresh business and buys with a sandbox account against production. That purchase costs nothing,
-- so it must never become paid time: it opens the store through its own column, `sandbox_until`, capped in length,
-- never read by billing, renewals, revenue or the business-wide period end, and never a base for a real payment's start.

ALTER TABLE `branch_entitlements`
  ADD COLUMN `sandbox_until` DATETIME(6) NULL AFTER `complimentary_until`;

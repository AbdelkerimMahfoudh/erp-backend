-- 0142 (owner, 2026-12-10; docs/128 §2.3, docs/129): a seat bought with an Apple Sandbox purchase on the production
-- server (App Review) is marked, so it is never mistaken for a paid seat. Its term lies inside the store's Sandbox
-- access (`sandbox_until`), the same rule a paid seat follows inside `paid_until`. Additive only.
-- Rollback: drop the column.

ALTER TABLE `seat_allocations`
  ADD COLUMN `sandbox` TINYINT(1) NOT NULL DEFAULT 0 AFTER `apple_transaction_id`;

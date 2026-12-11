-- 0141 (owner, 2026-12-09; docs/127 §4 D3, docs/128): extra seats bought through Apple, one seat per purchase, each with
-- its own dated term that lies wholly inside the store's paid coverage at purchase. Additive only.
-- Rollback: drop the index and the three columns (no other table reads them).
--
-- A website seat (no dates) is billed with the business period, as before. An Apple seat is `granted` (never charged
-- again by the period), counts toward the store's seat limit only while starts_at <= now < ends_at, and is granted
-- once per Apple transaction (unique apple_transaction_id).

ALTER TABLE `seat_allocations`
  ADD COLUMN `starts_at` DATETIME(6) NULL AFTER `own_paid_until`,
  ADD COLUMN `ends_at` DATETIME(6) NULL AFTER `starts_at`,
  ADD COLUMN `apple_transaction_id` VARCHAR(64) NULL AFTER `ends_at`,
  ADD UNIQUE INDEX `ux_seat_alloc_apple` (`apple_transaction_id`);

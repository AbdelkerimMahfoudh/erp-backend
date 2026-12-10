-- 0143 (owner, 2026-12-10; docs/130): D5 Option 1 — an Apple refund removes the unused part of a store term, and a
-- reversal restores exactly that duration from the reversal time, filling uncovered intervals first, never moving or
-- duplicating another payment's term. Additive only. Rollback: drop the two tables and the four columns.
--
-- `branch_coverage_gaps`: uncovered intervals before `paid_until` left by a refund. A store is not paid inside one.
-- `apple_restored_segments`: where a reversal put the restored time back; unique per (transaction, cycle, seq), so a
-- retry or a duplicate notification can never restore twice.

ALTER TABLE `branch_periods`
  ADD COLUMN `cut_at` DATETIME(6) NULL AFTER `refunded_at`;

ALTER TABLE `apple_transactions`
  ADD COLUMN `removed_ms` BIGINT UNSIGNED NULL AFTER `refunded_at`,
  ADD COLUMN `cycle` INT UNSIGNED NOT NULL DEFAULT 0 AFTER `removed_ms`,
  ADD COLUMN `last_event_at` DATETIME(6) NULL AFTER `cycle`;

CREATE TABLE `branch_coverage_gaps` (
  `id` BINARY(16) NOT NULL,
  `company_id` BINARY(16) NOT NULL,
  `branch_id` BINARY(16) NOT NULL,
  `starts_at` DATETIME(6) NOT NULL,
  `ends_at` DATETIME(6) NOT NULL,
  `apple_transaction_id` VARCHAR(64) NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  INDEX `ix_coverage_gap_branch` (`branch_id`, `starts_at`),
  CONSTRAINT `fk_coverage_gap_company` FOREIGN KEY (`company_id`) REFERENCES `companies` (`id`),
  CONSTRAINT `fk_coverage_gap_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`),
  CONSTRAINT `ck_coverage_gap_order` CHECK (`ends_at` > `starts_at`)
);

CREATE TABLE `apple_restored_segments` (
  `id` BINARY(16) NOT NULL,
  `company_id` BINARY(16) NOT NULL,
  `branch_id` BINARY(16) NOT NULL,
  `apple_transaction_id` VARCHAR(64) NOT NULL,
  `cycle` INT UNSIGNED NOT NULL,
  `seq` INT UNSIGNED NOT NULL,
  `starts_at` DATETIME(6) NOT NULL,
  `ends_at` DATETIME(6) NOT NULL,
  `cut_at` DATETIME(6) NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE INDEX `ux_restored_segment` (`apple_transaction_id`, `cycle`, `seq`),
  INDEX `ix_restored_segment_branch` (`branch_id`, `starts_at`),
  CONSTRAINT `fk_restored_segment_company` FOREIGN KEY (`company_id`) REFERENCES `companies` (`id`),
  CONSTRAINT `fk_restored_segment_branch` FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`)
);

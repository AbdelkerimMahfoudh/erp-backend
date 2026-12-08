-- 0139 (owner, 2026-12-08; docs/123): Apple In-App Purchase, non-renewing subscriptions, one store or one seat each.
-- Additive only. Rollback: drop the three tables and the two branch_periods columns, then restore the source enum.
--
-- A purchase starts with an intent the server issues (`apple_purchase_intents`): it binds Apple's appAccountToken to
-- one business, one product and one target. A verified transaction is recorded once in `apple_transactions`, keyed by
-- Apple's transactionId, and grants a `branch_periods` row with source `apple` and a unique `apple_transaction_id`, so
-- a retry, a restore and Apple's server notification all find the same grant. A refund marks the period refunded.

ALTER TABLE `branch_periods`
  MODIFY `source` ENUM('trial','payment','grant','grandfathered','admin','apple') NOT NULL,
  ADD COLUMN `apple_transaction_id` VARCHAR(64) NULL AFTER `payment_proof_id`,
  ADD COLUMN `refunded_at` DATETIME(6) NULL AFTER `note`,
  ADD UNIQUE INDEX `ux_branch_period_apple` (`apple_transaction_id`);

CREATE TABLE `apple_purchase_intents` (
  `id` BINARY(16) NOT NULL,
  `company_id` BINARY(16) NOT NULL,
  `user_id` BINARY(16) NOT NULL,
  `app_account_token` CHAR(36) NOT NULL,
  `product_id` VARCHAR(100) NOT NULL,
  `target_kind` ENUM('store','store_request','seat') NOT NULL,
  `target_id` BINARY(16) NOT NULL,
  `months` TINYINT UNSIGNED NOT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `expires_at` DATETIME(6) NOT NULL,
  `used_at` DATETIME(6) NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `ux_apple_intent_token` (`app_account_token`),
  INDEX `ix_apple_intent_company` (`company_id`, `created_at`),
  CONSTRAINT `fk_apple_intent_company` FOREIGN KEY (`company_id`) REFERENCES `companies` (`id`),
  CONSTRAINT `ck_apple_intent_months` CHECK (`months` IN (1, 3, 12))
);

CREATE TABLE `apple_transactions` (
  `id` BINARY(16) NOT NULL,
  `transaction_id` VARCHAR(64) NOT NULL,
  `original_transaction_id` VARCHAR(64) NOT NULL,
  `product_id` VARCHAR(100) NOT NULL,
  `environment` VARCHAR(16) NOT NULL,
  `app_account_token` CHAR(36) NULL,
  `intent_id` BINARY(16) NULL,
  `company_id` BINARY(16) NULL,
  `purchase_date` DATETIME(6) NOT NULL,
  `status` ENUM('granted','refunded','rejected') NOT NULL,
  `reject_reason` VARCHAR(80) NULL,
  `granted_at` DATETIME(6) NULL,
  `refunded_at` DATETIME(6) NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE INDEX `ux_apple_transaction` (`transaction_id`),
  INDEX `ix_apple_transaction_company` (`company_id`, `created_at`),
  CONSTRAINT `fk_apple_transaction_company` FOREIGN KEY (`company_id`) REFERENCES `companies` (`id`)
);

CREATE TABLE `apple_notifications` (
  `id` BINARY(16) NOT NULL,
  `notification_uuid` CHAR(36) NOT NULL,
  `notification_type` VARCHAR(40) NOT NULL,
  `subtype` VARCHAR(40) NULL,
  `environment` VARCHAR(16) NOT NULL,
  `transaction_id` VARCHAR(64) NULL,
  `received_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `processed_at` DATETIME(6) NULL,
  `outcome` VARCHAR(40) NULL,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `ux_apple_notification` (`notification_uuid`)
);

-- 0144 (owner, 2026-12-11): an account created by email only (0141, no WhatsApp number) confirms its deletion with a
-- code sent to its verified email. A WhatsApp number, when the account has one, stays the channel. The code's
-- destination snapshot and the request's masked destination widen to hold an email address. Widening only: no row
-- changes. Rollback: shrink both back to VARCHAR(24) once no email-addressed challenge or request is left.

ALTER TABLE `otp_challenges`
  MODIFY `destination` VARCHAR(254) NOT NULL;

ALTER TABLE `account_deletion_requests`
  MODIFY `destination_masked` VARCHAR(128) NOT NULL;

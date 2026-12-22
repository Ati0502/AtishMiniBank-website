-- Migration 001 (DOWN): Rollback ACID constraints, idempotency_keys table, and added indexes
-- Preserves all user, account, and transaction data.

ALTER TABLE "scheduledTransfers" DROP CONSTRAINT IF EXISTS chk_scheduled_transfers_valid;
ALTER TABLE loans DROP CONSTRAINT IF EXISTS chk_loans_status;
ALTER TABLE loans DROP CONSTRAINT IF EXISTS chk_loans_positive;
ALTER TABLE "recurringDeposits" DROP CONSTRAINT IF EXISTS chk_rd_status;
ALTER TABLE "recurringDeposits" DROP CONSTRAINT IF EXISTS chk_rd_positive;
ALTER TABLE "fixedDeposits" DROP CONSTRAINT IF EXISTS chk_fd_status;
ALTER TABLE "fixedDeposits" DROP CONSTRAINT IF EXISTS chk_fd_positive;
ALTER TABLE beneficiaries DROP CONSTRAINT IF EXISTS uq_beneficiaries_user_account;
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS chk_transactions_accounts_valid;
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS chk_transactions_status;
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS chk_transactions_type;
ALTER TABLE transactions DROP CONSTRAINT IF EXISTS chk_transactions_amount_positive;
ALTER TABLE accounts DROP CONSTRAINT IF EXISTS chk_accounts_status;
ALTER TABLE accounts DROP CONSTRAINT IF EXISTS chk_accounts_type;
ALTER TABLE accounts DROP CONSTRAINT IF EXISTS chk_accounts_balance_non_negative;
ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_users_status;
ALTER TABLE users DROP CONSTRAINT IF EXISTS chk_users_role;

DROP INDEX IF EXISTS idx_scheduled_status_date;
DROP INDEX IF EXISTS idx_loans_user;
DROP INDEX IF EXISTS idx_rd_user;
DROP INDEX IF EXISTS idx_fd_user;
DROP INDEX IF EXISTS idx_otps_user_action;
DROP INDEX IF EXISTS idx_notifications_user_time;
DROP INDEX IF EXISTS idx_beneficiaries_user;
DROP INDEX IF EXISTS idx_transactions_date;
DROP INDEX IF EXISTS idx_transactions_to_account;
DROP INDEX IF EXISTS idx_transactions_from_account;
DROP INDEX IF EXISTS idx_transactions_account_number;
DROP INDEX IF EXISTS idx_accounts_owner;
DROP INDEX IF EXISTS idx_users_token;
DROP INDEX IF EXISTS idx_idempotency_created_at;

DROP TABLE IF EXISTS idempotency_keys;

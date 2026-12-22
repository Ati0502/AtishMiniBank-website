-- Migration 001 (UP): ACID constraints, idempotency_keys table, and performance indexes
-- Safe & additive: does not drop or modify existing user data.
-- Idempotent: safe to re-run.

CREATE TABLE IF NOT EXISTS idempotency_keys (
  "key" VARCHAR(128) NOT NULL,
  "scope" VARCHAR(100) NOT NULL,
  "userId" VARCHAR(24) NOT NULL,
  "requestHash" VARCHAR(64) NOT NULL,
  "status" VARCHAR(20) NOT NULL DEFAULT 'processing'
    CHECK ("status" IN ('processing', 'completed')),
  "responseStatus" INTEGER,
  "responseBody" JSONB,
  "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("key", "scope", "userId")
);

CREATE INDEX IF NOT EXISTS idx_idempotency_created_at
  ON idempotency_keys("createdAt");

-- Helpful lookup indexes for banking queries & locks
CREATE INDEX IF NOT EXISTS idx_users_token ON users("token") WHERE "token" IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_accounts_owner ON accounts("ownerId");
CREATE INDEX IF NOT EXISTS idx_transactions_account_number ON transactions("accountNumber");
CREATE INDEX IF NOT EXISTS idx_transactions_from_account ON transactions("fromAccount");
CREATE INDEX IF NOT EXISTS idx_transactions_to_account ON transactions("toAccount");
CREATE INDEX IF NOT EXISTS idx_transactions_date ON transactions("date" DESC);
CREATE INDEX IF NOT EXISTS idx_beneficiaries_user ON beneficiaries("userId");
CREATE INDEX IF NOT EXISTS idx_notifications_user_time ON notifications("userId", "timestamp" DESC);
CREATE INDEX IF NOT EXISTS idx_otps_user_action ON otps("userId", "action");
CREATE INDEX IF NOT EXISTS idx_fd_user ON "fixedDeposits"("userId");
CREATE INDEX IF NOT EXISTS idx_rd_user ON "recurringDeposits"("userId");
CREATE INDEX IF NOT EXISTS idx_loans_user ON loans("userId");
CREATE INDEX IF NOT EXISTS idx_scheduled_status_date ON "scheduledTransfers"("status", "scheduledDate");

-- Integrity constraints added idempotently
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_users_role') THEN
    ALTER TABLE users ADD CONSTRAINT chk_users_role
      CHECK ("role" IN ('user', 'admin'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_users_status') THEN
    ALTER TABLE users ADD CONSTRAINT chk_users_status
      CHECK ("status" IN ('active', 'suspended'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_accounts_balance_non_negative') THEN
    ALTER TABLE accounts ADD CONSTRAINT chk_accounts_balance_non_negative
      CHECK ("balance" >= 0);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_accounts_type') THEN
    ALTER TABLE accounts ADD CONSTRAINT chk_accounts_type
      CHECK ("type" IN ('Savings', 'Current', 'Salary'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_accounts_status') THEN
    ALTER TABLE accounts ADD CONSTRAINT chk_accounts_status
      CHECK ("status" IN ('active', 'frozen', 'closed'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_transactions_amount_positive') THEN
    ALTER TABLE transactions ADD CONSTRAINT chk_transactions_amount_positive
      CHECK ("amount" > 0);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_transactions_type') THEN
    ALTER TABLE transactions ADD CONSTRAINT chk_transactions_type
      CHECK ("type" IN ('deposit', 'withdrawal', 'transfer'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_transactions_status') THEN
    ALTER TABLE transactions ADD CONSTRAINT chk_transactions_status
      CHECK ("status" IN ('success', 'failed', 'pending'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_transactions_accounts_valid') THEN
    ALTER TABLE transactions ADD CONSTRAINT chk_transactions_accounts_valid
      CHECK (
        ("type" = 'transfer' AND "fromAccount" IS NOT NULL AND "toAccount" IS NOT NULL AND "fromAccount" <> "toAccount")
        OR ("type" IN ('deposit', 'withdrawal') AND "accountNumber" IS NOT NULL)
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_beneficiaries_user_account') THEN
    ALTER TABLE beneficiaries ADD CONSTRAINT uq_beneficiaries_user_account
      UNIQUE ("userId", "accountNumber");
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_fd_positive') THEN
    ALTER TABLE "fixedDeposits" ADD CONSTRAINT chk_fd_positive
      CHECK ("principal" > 0 AND "durationMonths" > 0 AND "interestRate" >= 0 AND "maturityAmount" > 0);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_fd_status') THEN
    ALTER TABLE "fixedDeposits" ADD CONSTRAINT chk_fd_status
      CHECK ("status" IN ('active', 'matured', 'closed'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_rd_positive') THEN
    ALTER TABLE "recurringDeposits" ADD CONSTRAINT chk_rd_positive
      CHECK ("monthlyDeposit" > 0 AND "durationMonths" > 0 AND "interestRate" >= 0 AND "monthsPaid" >= 0 AND "totalPaid" >= 0);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_rd_status') THEN
    ALTER TABLE "recurringDeposits" ADD CONSTRAINT chk_rd_status
      CHECK ("status" IN ('active', 'completed', 'closed'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_loans_positive') THEN
    ALTER TABLE loans ADD CONSTRAINT chk_loans_positive
      CHECK ("amount" > 0 AND "durationMonths" > 0 AND "interestRate" >= 0 AND "monthlyEmi" > 0);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_loans_status') THEN
    ALTER TABLE loans ADD CONSTRAINT chk_loans_status
      CHECK ("status" IN ('pending', 'approved', 'rejected'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_scheduled_transfers_valid') THEN
    ALTER TABLE "scheduledTransfers" ADD CONSTRAINT chk_scheduled_transfers_valid
      CHECK ("amount" > 0 AND "fromAccount" <> "toAccount" AND "status" IN ('pending', 'processing', 'executed', 'failed'));
  END IF;
END $$;

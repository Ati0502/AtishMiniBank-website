const { Pool, types } = require('pg');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Parse NUMERIC (1700) and BIGINT (20) as JS numbers for API responses.
// All balance math runs inside PostgreSQL NUMERIC(15, 2) to prevent float drift.
types.setTypeParser(1700, (val) => parseFloat(val));
types.setTypeParser(20, (val) => parseInt(val, 10));

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('FATAL ERROR: DATABASE_URL is not set in environment variables.');
  process.exit(1);
}

const useSsl = connectionString.includes('sslmode=require') || connectionString.includes('neon.tech');

const pool = new Pool({
  connectionString,
  ssl: useSsl ? { rejectUnauthorized: false } : false,
  max: parseInt(process.env.PG_POOL_MAX, 10) || 15,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

// Retry only on transient concurrency errors, never after COMMIT starts
const RETRYABLE_PG_CODES = new Set(['40001', '40P01']);

async function query(text, params) {
  try {
    return await pool.query(text, params);
  } catch (err) {
    console.error('Database query error:', { code: err.code, message: err.message });
    throw err;
  }
}

async function withTransaction(fn, { isolationLevel = 'READ COMMITTED', maxRetries = 3 } = {}) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const client = await pool.connect();
    let committed = false;
    let commitAttempted = false;

    try {
      await client.query(`BEGIN ISOLATION LEVEL ${isolationLevel}`);
      const result = await fn(client);
      commitAttempted = true;
      await client.query('COMMIT');
      committed = true;
      return result;
    } catch (err) {
      if (!committed) {
        await client.query('ROLLBACK').catch((e) => {
          console.error('Transaction rollback error:', e.message);
        });
      }
      const canRetry = !commitAttempted && RETRYABLE_PG_CODES.has(err.code) && attempt < maxRetries;
      if (!canRetry) throw err;

      const delayMs = 20 * attempt + crypto.randomInt(0, 30);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    } finally {
      client.release();
    }
  }
}

function generateId() {
  return crypto.randomBytes(12).toString('hex');
}

async function initDb() {
  console.log('Initializing PostgreSQL tables...');

  await query(`
    CREATE TABLE IF NOT EXISTS users (
      "_id" VARCHAR(24) PRIMARY KEY,
      "name" VARCHAR(255) NOT NULL,
      "username" VARCHAR(255) UNIQUE NOT NULL,
      "email" VARCHAR(255) UNIQUE NOT NULL,
      "mobile" VARCHAR(50),
      "password" VARCHAR(255) NOT NULL,
      "passwordPlain" VARCHAR(255),
      "role" VARCHAR(50) DEFAULT 'user',
      "status" VARCHAR(50) DEFAULT 'active',
      "token" VARCHAR(255),
      "preferences" JSONB,
      "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS accounts (
      "_id" VARCHAR(24) PRIMARY KEY,
      "ownerId" VARCHAR(24) REFERENCES users("_id") ON DELETE CASCADE,
      "accountNumber" INTEGER UNIQUE NOT NULL,
      "type" VARCHAR(50) NOT NULL,
      "balance" NUMERIC(15, 2) DEFAULT 0.00,
      "status" VARCHAR(50) DEFAULT 'active',
      "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS transactions (
      "_id" VARCHAR(24) PRIMARY KEY,
      "transactionId" VARCHAR(50) UNIQUE NOT NULL,
      "type" VARCHAR(50) NOT NULL,
      "accountNumber" INTEGER,
      "fromAccount" INTEGER,
      "toAccount" INTEGER,
      "amount" NUMERIC(15, 2) NOT NULL,
      "description" TEXT,
      "status" VARCHAR(50) DEFAULT 'success',
      "performedBy" VARCHAR(255),
      "date" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS notifications (
      "_id" VARCHAR(24) PRIMARY KEY,
      "userId" VARCHAR(24) REFERENCES users("_id") ON DELETE CASCADE,
      "title" VARCHAR(255) NOT NULL,
      "message" TEXT NOT NULL,
      "read" BOOLEAN DEFAULT FALSE,
      "timestamp" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS "auditLogs" (
      "_id" VARCHAR(24) PRIMARY KEY,
      "userId" VARCHAR(24),
      "username" VARCHAR(255),
      "action" VARCHAR(255) NOT NULL,
      "details" JSONB,
      "ipAddress" VARCHAR(50),
      "timestamp" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS "fixedDeposits" (
      "_id" VARCHAR(24) PRIMARY KEY,
      "userId" VARCHAR(24) REFERENCES users("_id") ON DELETE CASCADE,
      "accountNumber" INTEGER NOT NULL,
      "principal" NUMERIC(15, 2) NOT NULL,
      "interestRate" NUMERIC(5, 2) NOT NULL,
      "durationMonths" INTEGER NOT NULL,
      "maturityAmount" NUMERIC(15, 2) NOT NULL,
      "status" VARCHAR(50) DEFAULT 'active',
      "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      "maturesAt" TIMESTAMP WITH TIME ZONE NOT NULL
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS loans (
      "_id" VARCHAR(24) PRIMARY KEY,
      "userId" VARCHAR(24) REFERENCES users("_id") ON DELETE CASCADE,
      "amount" NUMERIC(15, 2) NOT NULL,
      "durationMonths" INTEGER NOT NULL,
      "interestRate" NUMERIC(5, 2) NOT NULL,
      "monthlyEmi" NUMERIC(15, 2) NOT NULL,
      "purpose" TEXT,
      "targetAccount" INTEGER NOT NULL,
      "status" VARCHAR(50) DEFAULT 'pending',
      "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      "reviewedAt" TIMESTAMP WITH TIME ZONE,
      "reviewRemarks" TEXT
    );
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS "scheduledTransfers" (
      "_id" VARCHAR(24) PRIMARY KEY,
      "userId" VARCHAR(24) REFERENCES users("_id") ON DELETE CASCADE,
      "fromAccount" INTEGER NOT NULL,
      "toAccount" INTEGER NOT NULL,
      "amount" NUMERIC(15, 2) NOT NULL,
      "description" TEXT,
      "scheduledDate" TIMESTAMP WITH TIME ZONE NOT NULL,
      "status" VARCHAR(50) DEFAULT 'pending',
      "createdAt" TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
      "transactionId" VARCHAR(50),
      "executedAt" TIMESTAMP WITH TIME ZONE,
      "failureReason" TEXT,
      "failedAt" TIMESTAMP WITH TIME ZONE
    );
  `);

  const migrationSql = fs.readFileSync(
    path.join(__dirname, 'migrations', '001_acid_constraints_up.sql'),
    'utf8'
  );
  await query(migrationSql);

  console.log('Database tables and ACID constraints ready.');
}

async function closePool() {
  await pool.end();
}

module.exports = { query, withTransaction, generateId, initDb, closePool, pool };

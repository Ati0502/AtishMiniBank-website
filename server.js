require('dotenv').config();
const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const db = require('./db');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

// Lightweight security headers (no extra dependencies)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(express.static('public'));

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
if (!ADMIN_PASSWORD) {
  console.warn('WARNING: ADMIN_PASSWORD is not set. Admin login is disabled until configured.');
}

const VALID_ACCOUNT_TYPES = new Set(['Savings', 'Current', 'Salary']);
const DEFAULT_PREFERENCES = {
  otpEnabled: false,
  notifyEmail: true,
  alertTransfer: true,
  alertDeposit: true,
  alertWithdraw: true
};
const MAX_MONEY_AMOUNT = 1_000_000_000;
const HIGH_VALUE_TRANSFER_LIMIT = 1000;
const OTP_TTL_MINUTES = 15;
const SCHEDULE_POLL_MS = 10_000;

let currentAdminToken = null;
let scheduleIntervalHandle = null;
let isProcessingScheduled = false;

// --- Error & Utility Helpers ---

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function generateSecureToken() {
  return crypto.randomBytes(32).toString('hex');
}

function generateTransactionId() {
  return 'TXN-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

function generateOtpCode() {
  return String(crypto.randomInt(100000, 1_000_000));
}

function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function hashPayload(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload ?? {})).digest('hex');
}

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function parseAccountNumber(value) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') return NaN;
  const str = String(value).trim();
  if (!/^\d{1,9}$/.test(str)) return NaN;
  const num = Number(str);
  return Number.isSafeInteger(num) && num > 0 ? num : NaN;
}

function parsePositiveAmount(value) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') return NaN;
  const str = String(value).trim();
  // Reject scientific notation, signs, NaN, Infinity, or more than 2 decimal places
  if (!/^\d+(\.\d{1,2})?$/.test(str)) return NaN;
  const num = Number(str);
  if (!Number.isFinite(num) || num <= 0 || num > MAX_MONEY_AMOUNT) return NaN;
  return roundMoney(num);
}

function parsePositiveInt(value, max = 360) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') return NaN;
  const str = String(value).trim();
  if (!/^\d+$/.test(str)) return NaN;
  const num = Number(str);
  return Number.isSafeInteger(num) && num > 0 && num <= max ? num : NaN;
}

function parseInterestRate(value, { allowZero = false, max = 50 } = {}) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') return NaN;
  const num = Number(value);
  if (!Number.isFinite(num)) return NaN;
  if (allowZero ? num < 0 : num <= 0) return NaN;
  return num <= max ? roundMoney(num) : NaN;
}

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

function sanitizeText(value, fallback = '', maxLen = 255) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : fallback;
}

function formatUserResponse(user, accounts = undefined) {
  const out = {
    _id: user._id,
    name: user.name,
    username: user.username,
    email: user.email,
    mobile: user.mobile,
    role: user.role,
    status: user.status,
    preferences: user.preferences,
    createdAt: user.createdAt
  };
  if (accounts !== undefined) out.accounts = accounts;
  return out;
}

function sendRouteError(res, err, fallbackMessage) {
  if (err instanceof HttpError) {
    return res.status(err.status).send(err.message);
  }
  if (err && err.code === '23505') {
    return res.status(400).send('A record with that unique value already exists.');
  }
  console.error(fallbackMessage, err && err.message ? err.message : err);
  return res.status(500).send(fallbackMessage);
}

// --- Pure Financial Calculation Helpers ---

function calculateFdMaturity(principal, annualRatePercent, months) {
  const t = months / 12;
  const r = annualRatePercent / 100;
  return roundMoney(principal * Math.pow(1 + r / 4, 4 * t));
}

function calculateRdMaturity(monthlyDeposit, annualRatePercent, months) {
  const i = annualRatePercent / 100 / 12;
  let total = 0;
  for (let m = 1; m <= months; m++) {
    total += monthlyDeposit * Math.pow(1 + i, months - m + 1);
  }
  return roundMoney(total);
}

function calculateMonthlyEmi(principal, annualRatePercent, months) {
  const r = annualRatePercent / 100 / 12;
  if (r === 0) return roundMoney(principal / months);
  const factor = Math.pow(1 + r, months);
  return roundMoney((principal * r * factor) / (factor - 1));
}

// --- Logging & Notifications (best-effort after commit) ---

async function logAction(userId, username, action, details, req) {
  try {
    const ipAddress = req ? (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown') : '127.0.0.1';
    const detailsJson = typeof details === 'object' && details !== null ? details : { message: String(details) };
    await db.query(
      `INSERT INTO "auditLogs" ("_id", "userId", "username", "action", "details", "ipAddress", "timestamp")
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [db.generateId(), userId ? String(userId) : 'system', username || 'system', action, JSON.stringify(detailsJson), String(ipAddress).slice(0, 50), new Date()]
    );
  } catch (err) {
    console.error('Audit logging failed:', err.message);
  }
}

async function notifyUser(userId, title, message) {
  try {
    await db.query(
      `INSERT INTO notifications ("_id", "userId", "title", "message", "read", "timestamp")
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [db.generateId(), String(userId), title, message, false, new Date()]
    );
  } catch (err) {
    console.error('Notification creation failed:', err.message);
  }
}

// --- Transactional Database Helpers ---

async function generateAccountNumber(client = db) {
  for (let attempt = 0; attempt < 25; attempt++) {
    const num = crypto.randomInt(100000, 1_000_000);
    const res = await client.query('SELECT 1 FROM accounts WHERE "accountNumber" = $1 LIMIT 1', [num]);
    if (res.rowCount === 0) return num;
  }
  throw new Error('Could not generate a unique account number.');
}

async function lockAccount(client, accountNumber) {
  const res = await client.query(
    'SELECT * FROM accounts WHERE "accountNumber" = $1 FOR UPDATE',
    [accountNumber]
  );
  return res.rows[0] || null;
}

/**
 * Lock multiple accounts in strict ascending accountNumber order
 * so concurrent opposing transfers (A->B and B->A) cannot deadlock.
 */
async function lockAccounts(client, accountNumbers) {
  const sortedUnique = [...new Set(accountNumbers)].sort((a, b) => a - b);
  const res = await client.query(
    'SELECT * FROM accounts WHERE "accountNumber" = ANY($1::int[]) ORDER BY "accountNumber" ASC FOR UPDATE',
    [sortedUnique]
  );
  const byNumber = new Map();
  for (const row of res.rows) {
    byNumber.set(row.accountNumber, row);
  }
  return byNumber;
}

async function recordTransaction(client, { type, accountNumber = null, fromAccount = null, toAccount = null, amount, description, performedBy, status = 'success', date = new Date() }) {
  const transactionId = generateTransactionId();
  const txnId = db.generateId();
  const res = await client.query(
    `INSERT INTO transactions ("_id", "transactionId", type, "accountNumber", "fromAccount", "toAccount", amount, description, status, "performedBy", date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING *`,
    [txnId, transactionId, type, accountNumber, fromAccount, toAccount, amount, description, status, performedBy, date]
  );
  return res.rows[0];
}

/**
 * Execute a full debit + credit + ledger record inside an existing DB transaction.
 * Accounts are locked in ascending order to prevent deadlocks.
 */
async function performTransferInTx(client, { fromAccount, toAccount, amount, description, performedBy, ownerId = null }) {
  if (fromAccount === toAccount) {
    throw new HttpError(400, 'Cannot transfer to the same account.');
  }

  const accounts = await lockAccounts(client, [fromAccount, toAccount]);
  const senderAcc = accounts.get(fromAccount);
  const receiverAcc = accounts.get(toAccount);

  if (!senderAcc) throw new HttpError(404, 'Sender account not found.');
  if (!receiverAcc) throw new HttpError(404, 'Recipient account not found.');

  if (ownerId && String(senderAcc.ownerId) !== String(ownerId)) {
    throw new HttpError(403, 'You do not own the sender account.');
  }
  if (senderAcc.status === 'closed') {
    throw new HttpError(400, 'Transfer failed: Sender account is closed.');
  }
  if (senderAcc.status === 'frozen') {
    throw new HttpError(403, 'Transfer failed: Sender account is frozen.');
  }
  if (receiverAcc.status === 'closed') {
    throw new HttpError(400, 'Transfer failed: Recipient account is closed.');
  }

  const debitRes = await client.query(
    `UPDATE accounts
     SET balance = balance - $1::numeric(15,2)
     WHERE "accountNumber" = $2 AND balance >= $1::numeric(15,2) AND status = 'active'
     RETURNING balance`,
    [amount, fromAccount]
  );
  if (debitRes.rowCount === 0) {
    throw new HttpError(400, 'Transfer failed: Insufficient balance or inactive sender account.');
  }

  const creditRes = await client.query(
    `UPDATE accounts
     SET balance = balance + $1::numeric(15,2)
     WHERE "accountNumber" = $2 AND status <> 'closed'
     RETURNING balance`,
    [amount, toAccount]
  );
  if (creditRes.rowCount === 0) {
    throw new HttpError(400, 'Transfer failed: Recipient account is unavailable.');
  }

  const txn = await recordTransaction(client, {
    type: 'transfer',
    fromAccount,
    toAccount,
    amount,
    description,
    performedBy
  });

  return { senderAcc, receiverAcc, txn };
}

/**
 * Run a financial operation with optional Idempotency-Key support backed by PostgreSQL.
 * If two identical requests race concurrently, PostgreSQL blocks the second INSERT until
 * the first commits or rolls back, guaranteeing exactly-once execution.
 */
async function runIdempotent(req, res, scope, fn) {
  const rawKey = req.get('idempotency-key');
  const idempotencyKey = rawKey ? rawKey.trim() : null;

  if (idempotencyKey && idempotencyKey.length > 128) {
    return res.status(400).send('Idempotency-Key header must be 128 characters or fewer.');
  }

  const actorId = req.isAdmin ? 'admin' : String(req.user._id);
  const requestHash = idempotencyKey ? hashPayload(req.body) : null;

  try {
    const outcome = await db.withTransaction(async (client) => {
      if (idempotencyKey) {
        const claim = await client.query(
          `INSERT INTO idempotency_keys ("key", "scope", "userId", "requestHash", "status")
           VALUES ($1, $2, $3, $4, 'processing')
           ON CONFLICT ("key", "scope", "userId") DO NOTHING
           RETURNING "key"`,
          [idempotencyKey, scope, actorId, requestHash]
        );

        if (claim.rowCount === 0) {
          const existingRes = await client.query(
            `SELECT "requestHash", "status", "responseStatus", "responseBody"
             FROM idempotency_keys
             WHERE "key" = $1 AND "scope" = $2 AND "userId" = $3`,
            [idempotencyKey, scope, actorId]
          );
          const existing = existingRes.rows[0];
          if (!existing) {
            throw new HttpError(409, 'Duplicate request conflict. Please retry.');
          }
          if (existing.requestHash !== requestHash) {
            throw new HttpError(409, 'Idempotency-Key was already used with a different request payload.');
          }
          if (existing.status === 'completed') {
            return {
              replayed: true,
              status: existing.responseStatus,
              body: existing.responseBody
            };
          }
          throw new HttpError(409, 'A request with this Idempotency-Key is currently being processed.');
        }
      }

      const result = await fn(client);
      const responseStatus = result.status || 200;
      const responseBody = result.body;

      if (idempotencyKey) {
        await client.query(
          `UPDATE idempotency_keys
           SET "status" = 'completed', "responseStatus" = $1, "responseBody" = $2
           WHERE "key" = $3 AND "scope" = $4 AND "userId" = $5`,
          [responseStatus, JSON.stringify(responseBody), idempotencyKey, scope, actorId]
        );
      }

      return {
        replayed: false,
        status: responseStatus,
        body: responseBody,
        afterCommit: result.afterCommit
      };
    });

    if (!outcome.replayed && typeof outcome.afterCommit === 'function') {
      await outcome.afterCommit();
    }
    if (outcome.replayed) {
      res.setHeader('Idempotency-Replayed', 'true');
    }
    return res.status(outcome.status).json(outcome.body);
  } catch (err) {
    return sendRouteError(res, err, `Error processing ${scope}.`);
  }
}

// --- Authentication Middleware ---

async function authenticate(req, res, next) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return next();

  const token = auth.slice(7).trim();
  if (!token) return next();

  if (currentAdminToken && timingSafeEqualString(token, currentAdminToken)) {
    req.isAdmin = true;
    return next();
  }

  try {
    const userRes = await db.query(
      'SELECT "_id", name, username, email, mobile, role, status, preferences, "createdAt" FROM users WHERE token = $1 LIMIT 1',
      [token]
    );
    if (userRes.rowCount > 0) {
      const user = userRes.rows[0];
      if (user.status === 'suspended') {
        return res.status(403).send('Your account has been suspended by the administrator.');
      }
      req.user = user;
      req.isAdmin = false;
    }
  } catch (err) {
    return res.status(500).send('Authentication error.');
  }
  return next();
}

function requireLogin(req, res, next) {
  if (!req.user && !req.isAdmin) {
    return res.status(401).send('Unauthorized: Login required.');
  }
  return next();
}

function requireAdmin(req, res, next) {
  if (!req.isAdmin) {
    return res.status(403).send('Forbidden: Admin access required.');
  }
  return next();
}

function requireUser(req, res, next) {
  if (req.isAdmin || !req.user) {
    return res.status(403).send('Forbidden: Standard user access required.');
  }
  return next();
}

// --- Authentication Routes ---

app.post('/signup', async (req, res) => {
  const name = sanitizeText(req.body?.name, '', 255);
  const username = sanitizeText(req.body?.username, '', 100);
  const email = sanitizeText(req.body?.email, '', 255).toLowerCase();
  const mobile = sanitizeText(req.body?.mobile, '', 50);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!name || !username || !email || !mobile || !password) {
    return res.status(400).send('All fields are required.');
  }
  if (!isValidEmail(email)) {
    return res.status(400).send('Please provide a valid email address.');
  }
  if (password.length < 6) {
    return res.status(400).send('Password must be at least 6 characters long.');
  }

  try {
    const hash = await bcrypt.hash(password, 10);
    const token = generateSecureToken();
    const userId = db.generateId();
    const accountId = db.generateId();
    const now = new Date();

    const accountNumber = await db.withTransaction(async (client) => {
      const existingRes = await client.query(
        'SELECT 1 FROM users WHERE username = $1 OR email = $2 LIMIT 1',
        [username, email]
      );
      if (existingRes.rowCount > 0) {
        throw new HttpError(400, 'Username or Email already registered.');
      }

      // Do not store plaintext passwords (passwordPlain left NULL for backward column compatibility)
      await client.query(
        `INSERT INTO users ("_id", name, username, email, mobile, password, "passwordPlain", role, status, token, preferences, "createdAt")
         VALUES ($1, $2, $3, $4, $5, $6, NULL, 'user', 'active', $7, $8, $9)`,
        [userId, name, username, email, mobile, hash, token, JSON.stringify(DEFAULT_PREFERENCES), now]
      );

      const accNum = await generateAccountNumber(client);
      await client.query(
        `INSERT INTO accounts ("_id", "ownerId", "accountNumber", type, balance, status, "createdAt")
         VALUES ($1, $2, $3, 'Savings', 0, 'active', $4)`,
        [accountId, userId, accNum, now]
      );

      return accNum;
    });

    await logAction(userId, username, 'signup', { accountNumber }, req);
    await notifyUser(
      userId,
      'Welcome to MiniBank!',
      `Your first Savings Account (Acct No: ${accountNumber}) has been opened automatically. Welcome aboard!`
    );

    const userOut = { _id: userId, name, username, email, mobile, role: 'user', status: 'active' };
    return res.json({ success: true, token, user: userOut });
  } catch (err) {
    if (err && err.code === '23505') {
      return res.status(400).send('Username or Email already registered.');
    }
    return sendRouteError(res, err, 'Internal server error during signup.');
  }
});

app.post('/login', async (req, res) => {
  const username = sanitizeText(req.body?.username, '', 100);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!username || !password) {
    return res.status(400).send('Username and password are required.');
  }

  try {
    const userRes = await db.query('SELECT * FROM users WHERE username = $1 LIMIT 1', [username]);
    if (userRes.rowCount === 0) {
      await logAction(null, username, 'failed_login', 'Invalid username', req);
      return res.status(401).send('Invalid credentials.');
    }
    const user = userRes.rows[0];

    if (user.status === 'suspended') {
      await logAction(user._id, username, 'failed_login', 'Suspended user tried to log in', req);
      return res.status(403).send('Your account has been suspended by the administrator.');
    }

    const match = await bcrypt.compare(password, user.password);
    if (!match) {
      await logAction(user._id, username, 'failed_login', 'Incorrect password', req);
      return res.status(401).send('Invalid credentials.');
    }

    const token = generateSecureToken();
    await db.query('UPDATE users SET token = $1 WHERE "_id" = $2', [token, user._id]);
    await logAction(user._id, username, 'login', 'Successfully logged in', req);

    const accountsRes = await db.query('SELECT * FROM accounts WHERE "ownerId" = $1 ORDER BY "createdAt" ASC', [user._id]);
    return res.json({ success: true, token, user: formatUserResponse(user, accountsRes.rows) });
  } catch (err) {
    return sendRouteError(res, err, 'Internal server error during login.');
  }
});

app.post('/admin-login', async (req, res) => {
  if (!ADMIN_PASSWORD) {
    return res.status(503).send('Admin login is not configured on this server.');
  }
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!password) return res.status(400).send('Admin password required.');

  if (timingSafeEqualString(password, ADMIN_PASSWORD)) {
    currentAdminToken = generateSecureToken();
    await logAction(null, 'admin', 'admin_login', 'Admin logged in', req);
    return res.json({ success: true, admin: true, token: currentAdminToken });
  }

  await logAction(null, 'admin', 'failed_admin_login', 'Failed admin login attempt', req);
  return res.status(401).send('Invalid admin password.');
});

app.post('/logout', authenticate, async (req, res) => {
  try {
    if (req.isAdmin) {
      currentAdminToken = null;
      await logAction(null, 'admin', 'admin_logout', 'Admin logged out', req);
    } else if (req.user) {
      await db.query('UPDATE users SET token = NULL WHERE "_id" = $1', [req.user._id]);
      await logAction(req.user._id, req.user.username, 'logout', 'User logged out', req);
    }
    return res.json({ success: true });
  } catch (err) {
    return sendRouteError(res, err, 'Error during logout.');
  }
});

app.get('/me', authenticate, requireLogin, async (req, res) => {
  if (req.isAdmin) {
    return res.json({ admin: true, user: { name: 'System Administrator', username: 'admin', role: 'admin' } });
  }

  try {
    const accountsRes = await db.query('SELECT * FROM accounts WHERE "ownerId" = $1 ORDER BY "createdAt" ASC', [req.user._id]);
    return res.json({ success: true, user: formatUserResponse(req.user, accountsRes.rows) });
  } catch (err) {
    return sendRouteError(res, err, 'Error loading profile.');
  }
});

app.put('/me', authenticate, requireLogin, requireUser, async (req, res) => {
  const fields = [];
  const vals = [];
  const updatedFields = {};

  if (req.body?.name !== undefined) {
    const name = sanitizeText(req.body.name, '', 255);
    if (!name) return res.status(400).send('Name cannot be empty.');
    fields.push(`name = $${vals.length + 1}`);
    vals.push(name);
    updatedFields.name = name;
  }
  if (req.body?.email !== undefined) {
    const email = sanitizeText(req.body.email, '', 255).toLowerCase();
    if (!isValidEmail(email)) return res.status(400).send('Please provide a valid email address.');
    fields.push(`email = $${vals.length + 1}`);
    vals.push(email);
    updatedFields.email = email;
  }
  if (req.body?.mobile !== undefined) {
    const mobile = sanitizeText(req.body.mobile, '', 50);
    if (!mobile) return res.status(400).send('Mobile number cannot be empty.');
    fields.push(`mobile = $${vals.length + 1}`);
    vals.push(mobile);
    updatedFields.mobile = mobile;
  }

  if (fields.length === 0) return res.status(400).send('No fields to update.');

  vals.push(req.user._id);

  try {
    const updatedRes = await db.query(
      `UPDATE users SET ${fields.join(', ')} WHERE "_id" = $${vals.length}
       RETURNING "_id", name, username, email, mobile, role, status, preferences, "createdAt"`,
      vals
    );
    await logAction(req.user._id, req.user.username, 'profile_update', updatedFields, req);
    const accountsRes = await db.query('SELECT * FROM accounts WHERE "ownerId" = $1 ORDER BY "createdAt" ASC', [req.user._id]);
    return res.json({ success: true, user: formatUserResponse(updatedRes.rows[0], accountsRes.rows) });
  } catch (err) {
    if (err && err.code === '23505') {
      return res.status(400).send('Email address is already registered to another user.');
    }
    return sendRouteError(res, err, 'Error updating profile.');
  }
});

app.put('/me/preferences', authenticate, requireLogin, requireUser, async (req, res) => {
  const { otpEnabled, notifyEmail, alertTransfer, alertDeposit, alertWithdraw } = req.body || {};
  const update = {
    otpEnabled: !!otpEnabled,
    notifyEmail: !!notifyEmail,
    alertTransfer: !!alertTransfer,
    alertDeposit: !!alertDeposit,
    alertWithdraw: !!alertWithdraw
  };

  try {
    const userRes = await db.query(
      `UPDATE users SET preferences = $1 WHERE "_id" = $2
       RETURNING "_id", name, username, email, mobile, role, status, preferences, "createdAt"`,
      [JSON.stringify(update), req.user._id]
    );
    await logAction(req.user._id, req.user.username, 'update_preferences', update, req);
    const accountsRes = await db.query('SELECT * FROM accounts WHERE "ownerId" = $1 ORDER BY "createdAt" ASC', [req.user._id]);
    return res.json({ success: true, user: formatUserResponse(userRes.rows[0], accountsRes.rows) });
  } catch (err) {
    return sendRouteError(res, err, 'Error updating preferences.');
  }
});

app.post('/change-password', authenticate, requireLogin, requireUser, async (req, res) => {
  const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

  if (!currentPassword || !newPassword) {
    return res.status(400).send('Current and new passwords are required.');
  }
  if (newPassword.length < 6) {
    return res.status(400).send('New password must be at least 6 characters long.');
  }

  try {
    const userRes = await db.query('SELECT password FROM users WHERE "_id" = $1 LIMIT 1', [req.user._id]);
    if (userRes.rowCount === 0) return res.status(404).send('User not found.');

    const match = await bcrypt.compare(currentPassword, userRes.rows[0].password);
    if (!match) {
      return res.status(400).send('Incorrect current password.');
    }

    const hash = await bcrypt.hash(newPassword, 10);
    await db.query('UPDATE users SET password = $1, "passwordPlain" = NULL WHERE "_id" = $2', [hash, req.user._id]);
    await logAction(req.user._id, req.user.username, 'change_password', 'Password updated successfully', req);

    return res.json({ success: true, message: 'Password updated successfully.' });
  } catch (err) {
    return sendRouteError(res, err, 'Error changing password.');
  }
});

// --- Account Management Routes ---

app.post('/accounts', authenticate, requireLogin, requireUser, async (req, res) => {
  const { type } = req.body || {};
  if (!VALID_ACCOUNT_TYPES.has(type)) {
    return res.status(400).send('Invalid account type. Choose Savings, Current, or Salary.');
  }

  try {
    const accountId = db.generateId();
    const createdAt = new Date();
    const accountNumber = await generateAccountNumber();

    const insertRes = await db.query(
      `INSERT INTO accounts ("_id", "ownerId", "accountNumber", type, balance, status, "createdAt")
       VALUES ($1, $2, $3, $4, 0, 'active', $5)
       RETURNING *`,
      [accountId, req.user._id, accountNumber, type, createdAt]
    );
    const newAccount = insertRes.rows[0];

    await logAction(req.user._id, req.user.username, 'open_account', { accountNumber, type }, req);
    await notifyUser(req.user._id, 'New Account Opened', `Your new ${type} Account (Acct No: ${accountNumber}) is now active.`);

    return res.json({ success: true, account: newAccount });
  } catch (err) {
    return sendRouteError(res, err, 'Error creating new account.');
  }
});

app.post('/accounts/:accountNumber/close', authenticate, requireLogin, requireUser, async (req, res) => {
  const accNum = parseAccountNumber(req.params.accountNumber);
  if (isNaN(accNum)) return res.status(400).send('Invalid account number.');

  try {
    await db.withTransaction(async (client) => {
      // Lock all of the user's accounts to prevent concurrent closures or balance changes
      const userAccountsRes = await client.query(
        'SELECT * FROM accounts WHERE "ownerId" = $1 ORDER BY "accountNumber" ASC FOR UPDATE',
        [req.user._id]
      );
      const account = userAccountsRes.rows.find((a) => a.accountNumber === accNum);
      if (!account) throw new HttpError(404, 'Account not found or you do not own it.');
      if (account.status === 'closed') throw new HttpError(400, 'Account is already closed.');

      const activeAccountsCount = userAccountsRes.rows.filter((a) => a.status === 'active').length;
      if (activeAccountsCount <= 1 && account.status === 'active') {
        throw new HttpError(400, 'Closure denied: You must maintain at least one active account.');
      }

      if (roundMoney(account.balance) !== 0) {
        throw new HttpError(400, 'Closure denied: Balance must be exactly ₹0.00.');
      }

      const activeFdRes = await client.query(
        'SELECT 1 FROM "fixedDeposits" WHERE "accountNumber" = $1 AND status = $2 LIMIT 1',
        [accNum, 'active']
      );
      if (activeFdRes.rowCount > 0) {
        throw new HttpError(400, 'Closure denied: There is an active Fixed Deposit linked to this account.');
      }

      const activeRdRes = await client.query(
        'SELECT 1 FROM "recurringDeposits" WHERE "accountNumber" = $1 AND status = $2 LIMIT 1',
        [accNum, 'active']
      );
      if (activeRdRes.rowCount > 0) {
        throw new HttpError(400, 'Closure denied: There is an active Recurring Deposit linked to this account.');
      }

      const activeLoanRes = await client.query(
        'SELECT 1 FROM loans WHERE "targetAccount" = $1 AND status IN ($2, $3) LIMIT 1',
        [accNum, 'pending', 'approved']
      );
      if (activeLoanRes.rowCount > 0) {
        throw new HttpError(400, 'Closure denied: There is a pending or active loan linked to this account.');
      }

      const pendingSchedRes = await client.query(
        'SELECT 1 FROM "scheduledTransfers" WHERE ("fromAccount" = $1 OR "toAccount" = $1) AND status IN ($2, $3) LIMIT 1',
        [accNum, 'pending', 'processing']
      );
      if (pendingSchedRes.rowCount > 0) {
        throw new HttpError(400, 'Closure denied: There is a pending scheduled transfer linked to this account.');
      }

      await client.query('UPDATE accounts SET status = $1 WHERE "accountNumber" = $2', ['closed', accNum]);
    });

    await logAction(req.user._id, req.user.username, 'close_account', { accountNumber: accNum }, req);
    await notifyUser(req.user._id, 'Account Closed', `Your account ${accNum} has been successfully closed.`);

    return res.json({ success: true, message: `Account ${accNum} has been closed.` });
  } catch (err) {
    return sendRouteError(res, err, 'Internal server error during account closure.');
  }
});

// --- Deposit & Withdrawal Routes ---

app.post('/deposit', authenticate, requireLogin, async (req, res) => {
  const accNum = parseAccountNumber(req.body?.accountNumber);
  const depAmt = parsePositiveAmount(req.body?.amount);
  const description = sanitizeText(req.body?.description, 'Cash Deposit', 255);

  if (isNaN(accNum) || isNaN(depAmt)) {
    return res.status(400).send('Invalid account number or positive amount (max 2 decimals) required.');
  }

  return runIdempotent(req, res, 'deposit', async (client) => {
    const account = await lockAccount(client, accNum);
    if (!account) throw new HttpError(404, 'Account not found.');

    if (!req.isAdmin && String(account.ownerId) !== String(req.user._id)) {
      throw new HttpError(403, 'Not authorized to deposit to this account.');
    }
    if (account.status === 'closed') {
      throw new HttpError(400, 'Cannot deposit into a closed account.');
    }

    await client.query(
      'UPDATE accounts SET balance = balance + $1::numeric(15,2) WHERE "accountNumber" = $2',
      [depAmt, accNum]
    );

    const performedBy = req.isAdmin ? 'admin' : req.user.username;
    const txn = await recordTransaction(client, {
      type: 'deposit',
      accountNumber: accNum,
      amount: depAmt,
      description,
      performedBy
    });

    return {
      status: 200,
      body: {
        success: true,
        message: `Successfully deposited ₹${depAmt} into account ${accNum}.`,
        transaction: txn
      },
      afterCommit: async () => {
        await logAction(req.isAdmin ? null : req.user._id, performedBy, 'deposit', { accountNumber: accNum, amount: depAmt, transactionId: txn.transactionId }, req);
        await notifyUser(account.ownerId, 'Deposit Received', `A deposit of ₹${depAmt} was credited to your account ${accNum}. (Ref: ${txn.transactionId})`);
      }
    };
  });
});

app.post('/withdraw', authenticate, requireLogin, async (req, res) => {
  const accNum = parseAccountNumber(req.body?.accountNumber);
  const wdrAmt = parsePositiveAmount(req.body?.amount);
  const description = sanitizeText(req.body?.description, 'Cash Withdrawal', 255);

  if (isNaN(accNum) || isNaN(wdrAmt)) {
    return res.status(400).send('Invalid account number or positive amount (max 2 decimals) required.');
  }

  return runIdempotent(req, res, 'withdraw', async (client) => {
    const account = await lockAccount(client, accNum);
    if (!account) throw new HttpError(404, 'Account not found.');

    if (req.isAdmin || String(account.ownerId) !== String(req.user._id)) {
      throw new HttpError(403, 'Not authorized to withdraw from this account.');
    }
    if (account.status === 'closed') {
      throw new HttpError(400, 'This account is closed. Withdrawals are not permitted.');
    }
    if (account.status === 'frozen') {
      throw new HttpError(403, 'This account is frozen. Withdrawals are not permitted.');
    }

    const updateRes = await client.query(
      `UPDATE accounts
       SET balance = balance - $1::numeric(15,2)
       WHERE "accountNumber" = $2 AND balance >= $1::numeric(15,2) AND status = 'active'
       RETURNING balance`,
      [wdrAmt, accNum]
    );
    if (updateRes.rowCount === 0) {
      throw new HttpError(400, 'Insufficient balance.');
    }

    const txn = await recordTransaction(client, {
      type: 'withdrawal',
      accountNumber: accNum,
      amount: wdrAmt,
      description,
      performedBy: req.user.username
    });

    return {
      status: 200,
      body: {
        success: true,
        message: `Successfully withdrew ₹${wdrAmt} from account ${accNum}.`,
        transaction: txn
      },
      afterCommit: async () => {
        await logAction(req.user._id, req.user.username, 'withdrawal', { accountNumber: accNum, amount: wdrAmt, transactionId: txn.transactionId }, req);
        await notifyUser(req.user._id, 'Withdrawal Alert', `A withdrawal of ₹${wdrAmt} was made from your account ${accNum}. (Ref: ${txn.transactionId})`);
      }
    };
  });
});

// --- Fund Transfer Routes (with OTP for high-value transfers) ---

app.post('/transfer/initiate', authenticate, requireLogin, requireUser, async (req, res) => {
  const fromAcc = parseAccountNumber(req.body?.from);
  const toAcc = parseAccountNumber(req.body?.to);
  const tfAmt = parsePositiveAmount(req.body?.amount);
  const description = sanitizeText(req.body?.description, 'Wire Transfer', 255);

  if (isNaN(fromAcc) || isNaN(toAcc) || isNaN(tfAmt)) {
    return res.status(400).send('All fields are required and amount must be positive (max 2 decimals).');
  }
  if (fromAcc === toAcc) {
    return res.status(400).send('Cannot transfer to the same account.');
  }

  return runIdempotent(req, res, 'transfer_initiate', async (client) => {
    if (tfAmt > HIGH_VALUE_TRANSFER_LIMIT) {
      // Validate accounts and balance before issuing OTP
      const accounts = await lockAccounts(client, [fromAcc, toAcc]);
      const senderAcc = accounts.get(fromAcc);
      const receiverAcc = accounts.get(toAcc);

      if (!senderAcc) throw new HttpError(404, 'Sender account not found.');
      if (!receiverAcc) throw new HttpError(404, 'Recipient account not found.');
      if (String(senderAcc.ownerId) !== String(req.user._id)) {
        throw new HttpError(403, 'You do not own the sender account.');
      }
      if (senderAcc.status === 'closed') throw new HttpError(400, 'Transfer failed: Sender account is closed.');
      if (senderAcc.status === 'frozen') throw new HttpError(403, 'Transfer failed: Sender account is frozen.');
      if (receiverAcc.status === 'closed') throw new HttpError(400, 'Transfer failed: Recipient account is closed.');
      if (senderAcc.balance < tfAmt) throw new HttpError(400, 'Insufficient balance.');

      const code = generateOtpCode();
      const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);

      await client.query('DELETE FROM otps WHERE "userId" = $1 AND action = $2', [req.user._id, 'transfer']);
      await client.query(
        `INSERT INTO otps ("_id", "userId", code, action, "actionData", "expiresAt", verified)
         VALUES ($1, $2, $3, 'transfer', $4, $5, false)`,
        [db.generateId(), req.user._id, code, JSON.stringify({ from: fromAcc, to: toAcc, amount: tfAmt, description }), expiresAt]
      );

      console.log(`[OTP TRIGGERED] User: ${req.user.username} | Action: Transfer`);

      return {
        status: 200,
        body: {
          otpRequired: true,
          message: `A verification code is required for transfers greater than ₹${HIGH_VALUE_TRANSFER_LIMIT.toLocaleString()}.`,
          mockOtp: code
        },
        afterCommit: async () => {
          await notifyUser(
            req.user._id,
            'ATISH SECURE OTP',
            `Security Alert: Your verification code for the high-value wire transfer of ₹${tfAmt.toFixed(2)} to Account ${toAcc} is: ${code}`
          );
        }
      };
    }

    const { senderAcc, receiverAcc, txn } = await performTransferInTx(client, {
      fromAccount: fromAcc,
      toAccount: toAcc,
      amount: tfAmt,
      description,
      performedBy: req.user.username,
      ownerId: req.user._id
    });

    return {
      status: 200,
      body: {
        success: true,
        message: `Successfully transferred ₹${tfAmt} to account ${toAcc}.`,
        transaction: txn
      },
      afterCommit: async () => {
        await logAction(req.user._id, req.user.username, 'transfer', { from: fromAcc, to: toAcc, amount: tfAmt, transactionId: txn.transactionId }, req);
        await notifyUser(senderAcc.ownerId, 'Transfer Sent', `Sent ₹${tfAmt} to account ${toAcc}. (Ref: ${txn.transactionId})`);
        await notifyUser(receiverAcc.ownerId, 'Transfer Received', `Received ₹${tfAmt} from account ${fromAcc}. (Ref: ${txn.transactionId})`);
      }
    };
  });
});

app.post('/transfer/verify', authenticate, requireLogin, requireUser, async (req, res) => {
  const otpCode = typeof req.body?.otpCode === 'string' ? req.body.otpCode.trim() : '';
  if (!otpCode) return res.status(400).send('Verification OTP code is required.');

  return runIdempotent(req, res, 'transfer_verify', async (client) => {
    // Atomically consume the OTP inside the transfer transaction so it cannot be used twice
    const otpRes = await client.query(
      `DELETE FROM otps
       WHERE "userId" = $1 AND code = $2 AND action = 'transfer' AND "expiresAt" > NOW()
       RETURNING *`,
      [req.user._id, otpCode]
    );
    if (otpRes.rowCount === 0) {
      throw new HttpError(400, 'Invalid or expired verification code.');
    }

    const { from, to, amount, description } = otpRes.rows[0].actionData || {};
    const fromAcc = parseAccountNumber(from);
    const toAcc = parseAccountNumber(to);
    const tfAmt = parsePositiveAmount(amount);
    if (isNaN(fromAcc) || isNaN(toAcc) || isNaN(tfAmt)) {
      throw new HttpError(400, 'Invalid transfer data associated with this OTP.');
    }

    const { senderAcc, receiverAcc, txn } = await performTransferInTx(client, {
      fromAccount: fromAcc,
      toAccount: toAcc,
      amount: tfAmt,
      description: sanitizeText(description, 'Wire Transfer', 255),
      performedBy: req.user.username,
      ownerId: req.user._id
    });

    return {
      status: 200,
      body: {
        success: true,
        message: `Successfully transferred ₹${tfAmt} to account ${toAcc}.`,
        transaction: txn
      },
      afterCommit: async () => {
        await logAction(req.user._id, req.user.username, 'transfer', { from: fromAcc, to: toAcc, amount: tfAmt, transactionId: txn.transactionId }, req);
        await notifyUser(senderAcc.ownerId, 'Transfer Sent', `Sent ₹${tfAmt} to account ${toAcc}. (Ref: ${txn.transactionId})`);
        await notifyUser(receiverAcc.ownerId, 'Transfer Received', `Received ₹${tfAmt} from account ${fromAcc}. (Ref: ${txn.transactionId})`);
      }
    };
  });
});

// --- Transaction History & Analytics ---

app.get('/transactions', authenticate, requireLogin, async (req, res) => {
  try {
    if (req.isAdmin) {
      const txnsRes = await db.query('SELECT * FROM transactions ORDER BY date DESC');
      return res.json(txnsRes.rows);
    }

    const accountsRes = await db.query('SELECT "accountNumber" FROM accounts WHERE "ownerId" = $1', [req.user._id]);
    const accNums = accountsRes.rows.map((a) => a.accountNumber);
    if (accNums.length === 0) return res.json([]);

    const txnsRes = await db.query(
      `SELECT * FROM transactions
       WHERE "accountNumber" = ANY($1::int[])
          OR "fromAccount" = ANY($1::int[])
          OR "toAccount" = ANY($1::int[])
       ORDER BY date DESC`,
      [accNums]
    );
    return res.json(txnsRes.rows);
  } catch (err) {
    return sendRouteError(res, err, 'Error loading transaction log.');
  }
});

app.get('/transactions/monthly', authenticate, requireLogin, async (req, res) => {
  const targetMonth = parseInt(req.query.month, 10);
  const targetYear = parseInt(req.query.year, 10);
  const accNum = parseAccountNumber(req.query.accountNumber);

  if (isNaN(targetMonth) || targetMonth < 0 || targetMonth > 11 || isNaN(targetYear) || targetYear < 1970 || targetYear > 2100 || isNaN(accNum)) {
    return res.status(400).send('Invalid query parameters.');
  }

  try {
    const accountRes = await db.query('SELECT "ownerId" FROM accounts WHERE "accountNumber" = $1 LIMIT 1', [accNum]);
    if (accountRes.rowCount === 0) return res.status(404).send('Account not found.');

    if (!req.isAdmin && String(accountRes.rows[0].ownerId) !== String(req.user._id)) {
      return res.status(403).send('Unauthorized access to account logs.');
    }

    const startDate = new Date(targetYear, targetMonth, 1);
    const endDate = new Date(targetYear, targetMonth + 1, 1);

    const listRes = await db.query(
      `SELECT * FROM transactions
       WHERE ("accountNumber" = $1 OR "fromAccount" = $1 OR "toAccount" = $1)
         AND date >= $2 AND date < $3
       ORDER BY date ASC`,
      [accNum, startDate, endDate]
    );
    return res.json(listRes.rows);
  } catch (err) {
    return sendRouteError(res, err, 'Error loading monthly transactions.');
  }
});

app.get('/analytics/summary', authenticate, requireLogin, requireUser, async (req, res) => {
  try {
    const accountsRes = await db.query('SELECT "accountNumber", balance, status FROM accounts WHERE "ownerId" = $1', [req.user._id]);
    const accounts = accountsRes.rows;
    const accNums = accounts.map((a) => a.accountNumber);

    if (accNums.length === 0) {
      return res.json({ success: true, totalSpending: 0, totalIncome: 0, totalBalance: 0 });
    }

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const txnsRes = await db.query(
      `SELECT type, "fromAccount", "toAccount", amount
       FROM transactions
       WHERE ("accountNumber" = ANY($1::int[]) OR "fromAccount" = ANY($1::int[]) OR "toAccount" = ANY($1::int[]))
         AND date >= $2 AND status = 'success'`,
      [accNums, startOfMonth]
    );

    const accSet = new Set(accNums);
    let totalSpending = 0;
    let totalIncome = 0;

    for (const t of txnsRes.rows) {
      if (t.type === 'deposit') {
        totalIncome += t.amount;
      } else if (t.type === 'withdrawal') {
        totalSpending += t.amount;
      } else if (t.type === 'transfer') {
        const isSender = accSet.has(t.fromAccount);
        const isReceiver = accSet.has(t.toAccount);
        // Transfers between a user's own accounts are net neutral
        if (isSender && !isReceiver) totalSpending += t.amount;
        else if (!isSender && isReceiver) totalIncome += t.amount;
      }
    }

    const totalBalance = accounts
      .filter((a) => a.status !== 'closed')
      .reduce((sum, a) => sum + a.balance, 0);

    return res.json({
      success: true,
      totalSpending: roundMoney(totalSpending),
      totalIncome: roundMoney(totalIncome),
      totalBalance: roundMoney(totalBalance)
    });
  } catch (err) {
    return sendRouteError(res, err, 'Error loading analytics.');
  }
});

// --- Beneficiary Directory ---

app.get('/beneficiaries', authenticate, requireLogin, requireUser, async (req, res) => {
  try {
    const listRes = await db.query('SELECT * FROM beneficiaries WHERE "userId" = $1 ORDER BY "addedDate" DESC', [req.user._id]);
    return res.json(listRes.rows);
  } catch (err) {
    return sendRouteError(res, err, 'Error loading beneficiaries.');
  }
});

app.post('/beneficiaries', authenticate, requireLogin, requireUser, async (req, res) => {
  const name = sanitizeText(req.body?.name, '', 255);
  const accNum = parseAccountNumber(req.body?.accountNumber);
  const bankName = sanitizeText(req.body?.bankName, 'MiniBank', 255);

  if (!name || isNaN(accNum)) {
    return res.status(400).send('Name and valid account number are required.');
  }

  try {
    if (bankName === 'MiniBank') {
      const targetRes = await db.query('SELECT 1 FROM accounts WHERE "accountNumber" = $1 AND status <> $2 LIMIT 1', [accNum, 'closed']);
      if (targetRes.rowCount === 0) {
        return res.status(400).send('MiniBank recipient account number does not exist or is closed.');
      }
    }

    const insertRes = await db.query(
      `INSERT INTO beneficiaries ("_id", "userId", name, "accountNumber", "bankName", "addedDate")
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [db.generateId(), req.user._id, name, accNum, bankName, new Date()]
    );

    await logAction(req.user._id, req.user.username, 'add_beneficiary', { name, accountNumber: accNum }, req);
    return res.json({ success: true, beneficiary: insertRes.rows[0] });
  } catch (err) {
    if (err && err.code === '23505') {
      return res.status(400).send('Beneficiary already saved.');
    }
    return sendRouteError(res, err, 'Error adding beneficiary.');
  }
});

app.delete('/beneficiaries/:id', authenticate, requireLogin, requireUser, async (req, res) => {
  try {
    const result = await db.query('DELETE FROM beneficiaries WHERE "_id" = $1 AND "userId" = $2', [req.params.id, req.user._id]);
    if (result.rowCount === 0) return res.status(404).send('Beneficiary not found.');
    return res.json({ success: true });
  } catch (err) {
    return sendRouteError(res, err, 'Error deleting beneficiary.');
  }
});

// --- Notifications ---

app.get('/notifications', authenticate, requireLogin, async (req, res) => {
  if (req.isAdmin) return res.json([]);
  try {
    const listRes = await db.query('SELECT * FROM notifications WHERE "userId" = $1 ORDER BY timestamp DESC', [req.user._id]);
    return res.json(listRes.rows);
  } catch (err) {
    return sendRouteError(res, err, 'Error loading notifications.');
  }
});

app.post('/notifications/read', authenticate, requireLogin, requireUser, async (req, res) => {
  try {
    await db.query('UPDATE notifications SET read = true WHERE "userId" = $1', [req.user._id]);
    return res.json({ success: true });
  } catch (err) {
    return sendRouteError(res, err, 'Error marking notifications read.');
  }
});

// --- Fixed Deposits & Recurring Deposits ---

app.get('/fixed-deposits', authenticate, requireLogin, requireUser, async (req, res) => {
  try {
    const listRes = await db.query('SELECT * FROM "fixedDeposits" WHERE "userId" = $1 ORDER BY "createdAt" DESC', [req.user._id]);
    return res.json(listRes.rows);
  } catch (err) {
    return sendRouteError(res, err, 'Error loading FDs.');
  }
});

app.post('/fixed-deposits', authenticate, requireLogin, requireUser, async (req, res) => {
  const accNum = parseAccountNumber(req.body?.accountNumber);
  const fdAmt = parsePositiveAmount(req.body?.amount);
  const months = parsePositiveInt(req.body?.durationMonths, 360);
  const rate = parseInterestRate(req.body?.interestRate, { allowZero: true, max: 50 });

  if (isNaN(accNum) || isNaN(fdAmt) || isNaN(months) || isNaN(rate)) {
    return res.status(400).send('Invalid input parameters.');
  }

  return runIdempotent(req, res, 'create_fd', async (client) => {
    const account = await lockAccount(client, accNum);
    if (!account) throw new HttpError(404, 'Source account not found.');
    if (String(account.ownerId) !== String(req.user._id)) throw new HttpError(403, 'Unauthorized account debit.');
    if (account.status === 'closed') throw new HttpError(400, 'Source account is closed.');
    if (account.status === 'frozen') throw new HttpError(403, 'Source account is frozen.');

    const debitRes = await client.query(
      `UPDATE accounts SET balance = balance - $1::numeric(15,2)
       WHERE "accountNumber" = $2 AND balance >= $1::numeric(15,2) AND status = 'active'`,
      [fdAmt, accNum]
    );
    if (debitRes.rowCount === 0) throw new HttpError(400, 'Insufficient funds to lock FD.');

    const maturityAmount = calculateFdMaturity(fdAmt, rate, months);
    const createdAt = new Date();
    const maturesAt = new Date(createdAt);
    maturesAt.setMonth(maturesAt.getMonth() + months);

    await recordTransaction(client, {
      type: 'withdrawal',
      accountNumber: accNum,
      amount: fdAmt,
      description: `Locked FD for ${months} Months`,
      performedBy: req.user.username,
      date: createdAt
    });

    const fdRes = await client.query(
      `INSERT INTO "fixedDeposits" ("_id", "userId", "accountNumber", principal, "interestRate", "durationMonths", "maturityAmount", status, "createdAt", "maturesAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, $9)
       RETURNING *`,
      [db.generateId(), req.user._id, accNum, fdAmt, rate, months, maturityAmount, createdAt, maturesAt]
    );
    const newFD = fdRes.rows[0];

    return {
      status: 200,
      body: { success: true, fixedDeposit: newFD },
      afterCommit: async () => {
        await logAction(req.user._id, req.user.username, 'create_fd', { principal: fdAmt, durationMonths: months, maturesAt }, req);
        await notifyUser(req.user._id, 'Fixed Deposit Placed', `Your FD of ₹${fdAmt.toFixed(2)} has been successfully created. Maturity: ₹${maturityAmount.toFixed(2)} on ${maturesAt.toLocaleDateString()}.`);
      }
    };
  });
});

app.get('/recurring-deposits', authenticate, requireLogin, requireUser, async (req, res) => {
  try {
    const listRes = await db.query('SELECT * FROM "recurringDeposits" WHERE "userId" = $1 ORDER BY "createdAt" DESC', [req.user._id]);
    return res.json(listRes.rows);
  } catch (err) {
    return sendRouteError(res, err, 'Error loading RDs.');
  }
});

app.post('/recurring-deposits', authenticate, requireLogin, requireUser, async (req, res) => {
  const accNum = parseAccountNumber(req.body?.accountNumber);
  const deposit = parsePositiveAmount(req.body?.monthlyDeposit);
  const months = parsePositiveInt(req.body?.durationMonths, 360);
  const rate = parseInterestRate(req.body?.interestRate, { allowZero: true, max: 50 });

  if (isNaN(accNum) || isNaN(deposit) || isNaN(months) || isNaN(rate)) {
    return res.status(400).send('Invalid input parameters.');
  }

  return runIdempotent(req, res, 'create_rd', async (client) => {
    const account = await lockAccount(client, accNum);
    if (!account) throw new HttpError(404, 'Source account not found.');
    if (String(account.ownerId) !== String(req.user._id)) throw new HttpError(403, 'Unauthorized account access.');
    if (account.status === 'closed') throw new HttpError(400, 'Source account is closed.');
    if (account.status === 'frozen') throw new HttpError(403, 'Source account is frozen.');

    const debitRes = await client.query(
      `UPDATE accounts SET balance = balance - $1::numeric(15,2)
       WHERE "accountNumber" = $2 AND balance >= $1::numeric(15,2) AND status = 'active'`,
      [deposit, accNum]
    );
    if (debitRes.rowCount === 0) throw new HttpError(400, 'Insufficient funds for the initial RD deposit.');

    const estimatedMaturity = calculateRdMaturity(deposit, rate, months);
    const createdAt = new Date();

    await recordTransaction(client, {
      type: 'withdrawal',
      accountNumber: accNum,
      amount: deposit,
      description: 'Initial RD Deposit - Month 1',
      performedBy: req.user.username,
      date: createdAt
    });

    const rdRes = await client.query(
      `INSERT INTO "recurringDeposits" ("_id", "userId", "accountNumber", "monthlyDeposit", "interestRate", "durationMonths", "totalPaid", "monthsPaid", "estimatedMaturity", status, "createdAt", "lastPaymentDate")
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, 'active', $9, $9)
       RETURNING *`,
      [db.generateId(), req.user._id, accNum, deposit, rate, months, deposit, estimatedMaturity, createdAt]
    );
    const newRD = rdRes.rows[0];

    return {
      status: 200,
      body: { success: true, recurringDeposit: newRD },
      afterCommit: async () => {
        await logAction(req.user._id, req.user.username, 'create_rd', { monthlyDeposit: deposit, durationMonths: months }, req);
        await notifyUser(req.user._id, 'Recurring Deposit Started', `Your RD of ₹${deposit.toFixed(2)}/month has started. Estimated maturity: ₹${estimatedMaturity.toFixed(2)}.`);
      }
    };
  });
});

app.post('/recurring-deposits/:id/pay', authenticate, requireLogin, requireUser, async (req, res) => {
  return runIdempotent(req, res, `rd_pay_${req.params.id}`, async (client) => {
    // Lock the RD row first so simultaneous installment clicks serialize cleanly
    const rdRes = await client.query(
      'SELECT * FROM "recurringDeposits" WHERE "_id" = $1 AND "userId" = $2 FOR UPDATE',
      [req.params.id, req.user._id]
    );
    if (rdRes.rowCount === 0) throw new HttpError(404, 'RD contract not found.');
    const rd = rdRes.rows[0];

    if (rd.status !== 'active' || rd.monthsPaid >= rd.durationMonths) {
      throw new HttpError(400, 'RD is no longer active.');
    }

    const account = await lockAccount(client, rd.accountNumber);
    if (!account) throw new HttpError(404, 'Associated account not found.');
    if (account.status === 'closed') throw new HttpError(400, 'Associated account is closed.');
    if (account.status === 'frozen') throw new HttpError(403, 'Associated account is frozen.');

    const debitRes = await client.query(
      `UPDATE accounts SET balance = balance - $1::numeric(15,2)
       WHERE "accountNumber" = $2 AND balance >= $1::numeric(15,2) AND status = 'active'`,
      [rd.monthlyDeposit, rd.accountNumber]
    );
    if (debitRes.rowCount === 0) throw new HttpError(400, 'Insufficient funds for monthly RD payment.');

    const nextPaid = rd.monthsPaid + 1;
    const isCompleted = nextPaid >= rd.durationMonths;
    const now = new Date();

    await client.query(
      `UPDATE "recurringDeposits"
       SET "totalPaid" = "totalPaid" + $1::numeric(15,2),
           "monthsPaid" = $2,
           "lastPaymentDate" = $3,
           status = $4
       WHERE "_id" = $5`,
      [rd.monthlyDeposit, nextPaid, now, isCompleted ? 'completed' : 'active', rd._id]
    );

    await recordTransaction(client, {
      type: 'withdrawal',
      accountNumber: rd.accountNumber,
      amount: rd.monthlyDeposit,
      description: `RD Installment - Month ${nextPaid}`,
      performedBy: req.user.username,
      date: now
    });

    if (isCompleted) {
      await client.query(
        'UPDATE accounts SET balance = balance + $1::numeric(15,2) WHERE "accountNumber" = $2',
        [rd.estimatedMaturity, rd.accountNumber]
      );
      await recordTransaction(client, {
        type: 'deposit',
        accountNumber: rd.accountNumber,
        amount: rd.estimatedMaturity,
        description: 'RD Maturity Credit',
        performedBy: 'system',
        date: now
      });
    }

    return {
      status: 200,
      body: { success: true, completed: isCompleted },
      afterCommit: async () => {
        await logAction(req.user._id, req.user.username, 'rd_payment', { rdId: rd._id, installment: nextPaid }, req);
        if (isCompleted) {
          await notifyUser(req.user._id, 'Recurring Deposit Matured', `Your RD contract is complete. Maturity funds of ₹${rd.estimatedMaturity.toFixed(2)} credited back to account ${rd.accountNumber}.`);
        } else {
          await notifyUser(req.user._id, 'RD Installment Paid', `RD installment for month ${nextPaid} (₹${rd.monthlyDeposit.toFixed(2)}) processed.`);
        }
      }
    };
  });
});

// --- Loans ---

app.get('/loans', authenticate, requireLogin, requireUser, async (req, res) => {
  try {
    const listRes = await db.query('SELECT * FROM loans WHERE "userId" = $1 ORDER BY "createdAt" DESC', [req.user._id]);
    return res.json(listRes.rows);
  } catch (err) {
    return sendRouteError(res, err, 'Error loading loans.');
  }
});

app.post('/loans', authenticate, requireLogin, requireUser, async (req, res) => {
  const loanAmt = parsePositiveAmount(req.body?.amount);
  const months = parsePositiveInt(req.body?.durationMonths, 360);
  const rate = parseInterestRate(req.body?.interestRate, { allowZero: true, max: 50 });
  const targetAcc = parseAccountNumber(req.body?.targetAccount);
  const purpose = sanitizeText(req.body?.purpose, 'Personal', 255);

  if (isNaN(loanAmt) || isNaN(months) || isNaN(rate) || isNaN(targetAcc)) {
    return res.status(400).send('Invalid loan request parameters.');
  }

  try {
    const accountRes = await db.query(
      'SELECT status FROM accounts WHERE "accountNumber" = $1 AND "ownerId" = $2 LIMIT 1',
      [targetAcc, req.user._id]
    );
    if (accountRes.rowCount === 0) return res.status(400).send('Invalid target account.');
    if (accountRes.rows[0].status === 'closed') return res.status(400).send('Target account is closed.');

    const monthlyEmi = calculateMonthlyEmi(loanAmt, rate, months);
    const createdAt = new Date();
    const loanRes = await db.query(
      `INSERT INTO loans ("_id", "userId", amount, "durationMonths", "interestRate", "monthlyEmi", purpose, "targetAccount", status, "createdAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9)
       RETURNING *`,
      [db.generateId(), req.user._id, loanAmt, months, rate, monthlyEmi, purpose, targetAcc, createdAt]
    );

    await logAction(req.user._id, req.user.username, 'apply_loan', { amount: loanAmt, purpose }, req);
    await notifyUser(req.user._id, 'Loan Application Submitted', `Your loan application of ₹${loanAmt.toFixed(2)} is pending review.`);

    return res.json({ success: true, loan: loanRes.rows[0] });
  } catch (err) {
    return sendRouteError(res, err, 'Error applying for loan.');
  }
});

// --- Scheduled Transfers ---

app.post('/transfers/schedule', authenticate, requireLogin, requireUser, async (req, res) => {
  const fromAcc = parseAccountNumber(req.body?.from);
  const toAcc = parseAccountNumber(req.body?.to);
  const tfAmt = parsePositiveAmount(req.body?.amount);
  const description = sanitizeText(req.body?.description, 'Scheduled Wire', 255);
  const scheduledDate = req.body?.scheduledDate;

  if (isNaN(fromAcc) || isNaN(toAcc) || isNaN(tfAmt) || !scheduledDate) {
    return res.status(400).send('All fields are required and amount must be positive (max 2 decimals).');
  }
  if (fromAcc === toAcc) {
    return res.status(400).send('Cannot transfer to the same account.');
  }

  const executionDate = new Date(scheduledDate);
  if (isNaN(executionDate.getTime()) || executionDate <= new Date()) {
    return res.status(400).send('Invalid execution date. Must be set in the future.');
  }

  try {
    const senderRes = await db.query(
      'SELECT status FROM accounts WHERE "accountNumber" = $1 AND "ownerId" = $2 LIMIT 1',
      [fromAcc, req.user._id]
    );
    const receiverRes = await db.query('SELECT status FROM accounts WHERE "accountNumber" = $1 LIMIT 1', [toAcc]);

    if (senderRes.rowCount === 0) return res.status(400).send('Invalid funding account.');
    if (receiverRes.rowCount === 0) return res.status(400).send('Recipient account not found.');
    if (senderRes.rows[0].status === 'closed') return res.status(400).send('Funding account is closed.');
    if (senderRes.rows[0].status === 'frozen') return res.status(400).send('Funding account is frozen.');
    if (receiverRes.rows[0].status === 'closed') return res.status(400).send('Recipient account is closed.');

    const insertRes = await db.query(
      `INSERT INTO "scheduledTransfers" ("_id", "userId", "fromAccount", "toAccount", amount, description, "scheduledDate", status, "createdAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8)
       RETURNING *`,
      [db.generateId(), req.user._id, fromAcc, toAcc, tfAmt, description, executionDate, new Date()]
    );

    await logAction(req.user._id, req.user.username, 'schedule_transfer', { from: fromAcc, to: toAcc, amount: tfAmt, date: executionDate }, req);
    await notifyUser(req.user._id, 'Transfer Scheduled', `A transfer of ₹${tfAmt.toFixed(2)} to Account ${toAcc} has been scheduled for ${executionDate.toLocaleDateString()}.`);

    return res.json({
      success: true,
      message: `Successfully scheduled transfer for ${executionDate.toLocaleDateString()}.`,
      transfer: insertRes.rows[0]
    });
  } catch (err) {
    return sendRouteError(res, err, 'Error scheduling transfer.');
  }
});

app.get('/transfers/scheduled', authenticate, requireLogin, requireUser, async (req, res) => {
  try {
    const listRes = await db.query(
      'SELECT * FROM "scheduledTransfers" WHERE "userId" = $1 ORDER BY "scheduledDate" ASC',
      [req.user._id]
    );
    return res.json(listRes.rows);
  } catch (err) {
    return sendRouteError(res, err, 'Error loading scheduled transfers.');
  }
});

app.delete('/transfers/scheduled/:id', authenticate, requireLogin, requireUser, async (req, res) => {
  try {
    // Atomic delete guarantees a transfer already claimed by the scheduler cannot be cancelled
    const delRes = await db.query(
      `DELETE FROM "scheduledTransfers"
       WHERE "_id" = $1 AND "userId" = $2 AND status = 'pending'
       RETURNING *`,
      [req.params.id, req.user._id]
    );
    if (delRes.rowCount === 0) {
      const checkRes = await db.query(
        'SELECT status FROM "scheduledTransfers" WHERE "_id" = $1 AND "userId" = $2 LIMIT 1',
        [req.params.id, req.user._id]
      );
      if (checkRes.rowCount === 0) return res.status(404).send('Scheduled transfer not found.');
      return res.status(400).send('Only pending transfers can be cancelled.');
    }

    const transfer = delRes.rows[0];
    await logAction(req.user._id, req.user.username, 'cancel_scheduled_transfer', { id: transfer._id }, req);
    await notifyUser(req.user._id, 'Scheduled Transfer Cancelled', `Your scheduled transfer of ₹${transfer.amount.toFixed(2)} to Account ${transfer.toAccount} has been cancelled.`);

    return res.json({ success: true });
  } catch (err) {
    return sendRouteError(res, err, 'Error cancelling scheduled transfer.');
  }
});

// --- Background Scheduled Transfer Processor ---

async function claimNextDueScheduledTransfer() {
  const res = await db.query(
    `UPDATE "scheduledTransfers"
     SET status = 'processing'
     WHERE "_id" = (
       SELECT "_id" FROM "scheduledTransfers"
       WHERE status = 'pending' AND "scheduledDate" <= NOW()
       ORDER BY "scheduledDate" ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING *`
  );
  return res.rows[0] || null;
}

async function processScheduledTransfers() {
  if (isProcessingScheduled) return;
  isProcessingScheduled = true;

  try {
    while (true) {
      const transfer = await claimNextDueScheduledTransfer();
      if (!transfer) break;
      await executeScheduledTransfer(transfer);
    }
  } catch (err) {
    console.error('Error in scheduled transfer processor:', err.message);
  } finally {
    isProcessingScheduled = false;
  }
}

async function executeScheduledTransfer(transfer) {
  const { _id, fromAccount, toAccount, amount, description, userId } = transfer;

  try {
    const result = await db.withTransaction(async (client) => {
      const { senderAcc, receiverAcc, txn } = await performTransferInTx(client, {
        fromAccount,
        toAccount,
        amount,
        description: `[Scheduled] ${description || 'Future Wire'}`,
        performedBy: 'system'
      });

      await client.query(
        `UPDATE "scheduledTransfers"
         SET status = 'executed', "transactionId" = $1, "executedAt" = NOW()
         WHERE "_id" = $2`,
        [txn.transactionId, _id]
      );

      return { senderAcc, receiverAcc, txn };
    });

    const { senderAcc, receiverAcc, txn } = result;
    await notifyUser(senderAcc.ownerId, 'Scheduled Transfer Executed', `Your scheduled transfer of ₹${amount.toFixed(2)} to Account ${toAccount} succeeded. (Ref: ${txn.transactionId})`);
    await notifyUser(receiverAcc.ownerId, 'Scheduled Transfer Received', `You received ₹${amount.toFixed(2)} from Account ${fromAccount} via scheduled transfer. (Ref: ${txn.transactionId})`);
    await logAction(senderAcc.ownerId, 'system', 'execute_scheduled_transfer', { from: fromAccount, to: toAccount, amount, transactionId: txn.transactionId }, null);
  } catch (err) {
    console.error(`Scheduled transfer ${_id} failed:`, err.message);
    await db.query(
      `UPDATE "scheduledTransfers"
       SET status = 'failed', "failureReason" = $1, "failedAt" = NOW()
       WHERE "_id" = $2 AND status = 'processing'`,
      [err.message, _id]
    );
    await notifyUser(userId, 'Scheduled Transfer Failed', `Your scheduled transfer of ₹${Number(amount).toFixed(2)} to Account ${toAccount} failed. Reason: ${err.message}`);
    await logAction(userId, 'system', 'failed_scheduled_transfer', { from: fromAccount, to: toAccount, amount, reason: err.message }, null);
  }
}

// --- Admin Routes ---

app.get('/admin/summary', authenticate, requireLogin, requireAdmin, async (req, res) => {
  try {
    const [usersRes, accountsRes, txnsRes, sumRes] = await Promise.all([
      db.query("SELECT COUNT(*)::int AS count FROM users WHERE role = 'user'"),
      db.query('SELECT COUNT(*)::int AS count FROM accounts'),
      db.query('SELECT COUNT(*)::int AS count FROM transactions'),
      db.query('SELECT COALESCE(SUM(balance), 0) AS "totalBalance" FROM accounts')
    ]);

    return res.json({
      totalUsers: usersRes.rows[0].count,
      totalAccounts: accountsRes.rows[0].count,
      totalTxns: txnsRes.rows[0].count,
      totalDepositPool: roundMoney(sumRes.rows[0].totalBalance)
    });
  } catch (err) {
    return sendRouteError(res, err, 'Error fetching admin summary.');
  }
});

app.get('/admin/users', authenticate, requireLogin, requireAdmin, async (req, res) => {
  try {
    const [usersRes, accountsRes] = await Promise.all([
      db.query(`SELECT "_id", name, username, email, mobile, status, "createdAt" FROM users WHERE role = 'user' ORDER BY "createdAt" DESC`),
      db.query('SELECT * FROM accounts ORDER BY "createdAt" ASC')
    ]);

    const accountsByOwner = new Map();
    for (const acc of accountsRes.rows) {
      const key = String(acc.ownerId);
      if (!accountsByOwner.has(key)) accountsByOwner.set(key, []);
      accountsByOwner.get(key).push(acc);
    }

    const result = usersRes.rows.map((u) => ({
      ...u,
      passwordProtected: true,
      accounts: accountsByOwner.get(String(u._id)) || []
    }));

    return res.json(result);
  } catch (err) {
    return sendRouteError(res, err, 'Error loading user listing.');
  }
});

app.get('/admin/audit-logs', authenticate, requireLogin, requireAdmin, async (req, res) => {
  try {
    const logsRes = await db.query('SELECT * FROM "auditLogs" ORDER BY timestamp DESC LIMIT 100');
    return res.json(logsRes.rows);
  } catch (err) {
    return sendRouteError(res, err, 'Error loading system audit logs.');
  }
});

async function setAccountStatus(req, res, targetStatus, actionName) {
  const accNum = parseAccountNumber(req.body?.accountNumber);
  if (isNaN(accNum)) return res.status(400).send('Invalid account number.');

  try {
    const acc = await db.withTransaction(async (client) => {
      const row = await lockAccount(client, accNum);
      if (!row) throw new HttpError(404, 'Account not found.');
      if (row.status === 'closed') throw new HttpError(400, 'Cannot modify status of a closed account.');

      await client.query('UPDATE accounts SET status = $1 WHERE "accountNumber" = $2', [targetStatus, accNum]);
      return row;
    });

    await logAction(null, 'admin', actionName, { accountNumber: accNum }, req);
    const title = targetStatus === 'frozen' ? 'Account Frozen' : 'Account Active';
    const message = targetStatus === 'frozen'
      ? `Your account ${accNum} has been frozen by the administrator. Contact support.`
      : `Your account ${accNum} has been un-frozen and is active.`;
    await notifyUser(acc.ownerId, title, message);

    return res.json({
      success: true,
      message: targetStatus === 'frozen' ? `Account ${accNum} frozen.` : `Account ${accNum} activated.`
    });
  } catch (err) {
    return sendRouteError(res, err, `Error updating account status to ${targetStatus}.`);
  }
}

app.post('/admin/freeze-account', authenticate, requireLogin, requireAdmin, (req, res) =>
  setAccountStatus(req, res, 'frozen', 'freeze_account')
);

app.post('/admin/unfreeze-account', authenticate, requireLogin, requireAdmin, (req, res) =>
  setAccountStatus(req, res, 'active', 'unfreeze_account')
);

async function setUserStatus(req, res, targetStatus, actionName) {
  const userId = sanitizeText(req.body?.userId, '', 24);
  if (!userId) return res.status(400).send('User ID required.');

  try {
    const querySql = targetStatus === 'suspended'
      ? 'UPDATE users SET status = $1, token = NULL WHERE "_id" = $2 AND role = \'user\''
      : 'UPDATE users SET status = $1 WHERE "_id" = $2 AND role = \'user\'';
    const result = await db.query(querySql, [targetStatus, userId]);
    if (result.rowCount === 0) return res.status(404).send('User not found.');

    await logAction(null, 'admin', actionName, { userId }, req);
    return res.json({
      success: true,
      message: targetStatus === 'suspended' ? 'User suspended.' : 'User status restored to active.'
    });
  } catch (err) {
    return sendRouteError(res, err, `Error updating user status to ${targetStatus}.`);
  }
}

app.post('/admin/suspend-user', authenticate, requireLogin, requireAdmin, (req, res) =>
  setUserStatus(req, res, 'suspended', 'suspend_user')
);

app.post('/admin/activate-user', authenticate, requireLogin, requireAdmin, (req, res) =>
  setUserStatus(req, res, 'active', 'activate_user')
);

app.post('/admin/loans/:id/review', authenticate, requireLogin, requireAdmin, async (req, res) => {
  const action = req.body?.action;
  const remarks = sanitizeText(req.body?.remarks, '', 500);
  if (!['approved', 'rejected'].includes(action)) {
    return res.status(400).send('Invalid loan review action.');
  }

  try {
    const loan = await db.withTransaction(async (client) => {
      // Lock the loan row to prevent concurrent double approval / double disbursement
      const loanRes = await client.query('SELECT * FROM loans WHERE "_id" = $1 FOR UPDATE', [req.params.id]);
      if (loanRes.rowCount === 0) throw new HttpError(404, 'Loan application not found.');
      const currentLoan = loanRes.rows[0];
      if (currentLoan.status !== 'pending') throw new HttpError(400, 'Loan is already reviewed.');

      if (action === 'approved') {
        const account = await lockAccount(client, currentLoan.targetAccount);
        if (!account || account.status === 'closed') {
          throw new HttpError(400, 'Cannot disburse loan to a missing or closed account.');
        }

        await client.query(
          'UPDATE accounts SET balance = balance + $1::numeric(15,2) WHERE "accountNumber" = $2',
          [currentLoan.amount, currentLoan.targetAccount]
        );
        await recordTransaction(client, {
          type: 'deposit',
          accountNumber: currentLoan.targetAccount,
          amount: currentLoan.amount,
          description: 'Approved Loan Credit',
          performedBy: 'admin'
        });
      }

      await client.query(
        'UPDATE loans SET status = $1, "reviewedAt" = NOW(), "reviewRemarks" = $2 WHERE "_id" = $3',
        [action, remarks, currentLoan._id]
      );

      return currentLoan;
    });

    if (action === 'approved') {
      await notifyUser(loan.userId, 'Loan Approved', `Congratulations! Your loan of ₹${loan.amount.toFixed(2)} has been approved and credited. EMI: ₹${loan.monthlyEmi.toFixed(2)}/mo.`);
      await logAction(null, 'admin', 'approve_loan', { loanId: loan._id, amount: loan.amount }, req);
    } else {
      await notifyUser(loan.userId, 'Loan Application Rejected', `Your loan application of ₹${loan.amount.toFixed(2)} was rejected. Remarks: ${remarks || 'None'}`);
      await logAction(null, 'admin', 'reject_loan', { loanId: loan._id, amount: loan.amount }, req);
    }

    return res.json({ success: true, status: action });
  } catch (err) {
    return sendRouteError(res, err, 'Error reviewing loan.');
  }
});

app.get('/admin/transfers/scheduled', authenticate, requireLogin, requireAdmin, async (req, res) => {
  try {
    const listRes = await db.query('SELECT * FROM "scheduledTransfers" ORDER BY "scheduledDate" ASC');
    return res.json(listRes.rows);
  } catch (err) {
    return sendRouteError(res, err, 'Error loading system-wide scheduled transfers.');
  }
});

app.get('/admin/raw-db', authenticate, requireLogin, requireAdmin, async (req, res) => {
  try {
    const [
      users,
      accounts,
      transactions,
      beneficiaries,
      otps,
      notifications,
      auditLogs,
      fixedDeposits,
      recurringDeposits,
      loans,
      scheduledTransfers
    ] = await Promise.all([
      db.query('SELECT "_id", name, username, email, mobile, role, status, preferences, "createdAt" FROM users'),
      db.query('SELECT * FROM accounts'),
      db.query('SELECT * FROM transactions'),
      db.query('SELECT * FROM beneficiaries'),
      db.query('SELECT "_id", "userId", action, "expiresAt", verified FROM otps'),
      db.query('SELECT * FROM notifications'),
      db.query('SELECT * FROM "auditLogs"'),
      db.query('SELECT * FROM "fixedDeposits"'),
      db.query('SELECT * FROM "recurringDeposits"'),
      db.query('SELECT * FROM loans'),
      db.query('SELECT * FROM "scheduledTransfers"')
    ]);

    return res.json({
      users: users.rows,
      accounts: accounts.rows,
      transactions: transactions.rows,
      beneficiaries: beneficiaries.rows,
      otps: otps.rows,
      notifications: notifications.rows,
      auditLogs: auditLogs.rows,
      fixedDeposits: fixedDeposits.rows,
      recurringDeposits: recurringDeposits.rows,
      loans: loans.rows,
      scheduledTransfers: scheduledTransfers.rows
    });
  } catch (err) {
    return sendRouteError(res, err, 'Error loading raw database collections.');
  }
});

// --- Global Express Error Handler (malformed JSON, unexpected errors) ---

app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).send('Invalid JSON payload.');
  }
  console.error('Unhandled Express error:', err && err.message ? err.message : err);
  return res.status(500).send('Internal server error.');
});

// --- Server Lifecycle ---

async function start() {
  try {
    await db.initDb();
  } catch (err) {
    console.error('Database connection / initialization failed:', err.message);
    process.exit(1);
  }

  scheduleIntervalHandle = setInterval(processScheduledTransfers, SCHEDULE_POLL_MS);

  const port = process.env.PORT || 3000;
  const server = app.listen(port, () => {
    console.log('Server running on port', port);
  });

  const shutdown = async () => {
    if (scheduleIntervalHandle) {
      clearInterval(scheduleIntervalHandle);
      scheduleIntervalHandle = null;
    }
    server.close(async () => {
      await db.closePool();
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return server;
}

if (require.main === module) {
  start();
}

module.exports = {
  app,
  start,
  performTransferInTx,
  processScheduledTransfers,
  lockAccount,
  lockAccounts,
  parsePositiveAmount,
  parseAccountNumber,
  calculateFdMaturity,
  calculateRdMaturity,
  calculateMonthlyEmi
};

require('dotenv').config();
const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const db = require('./db');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

// Basic security headers without extra middleware packages
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(express.static('public'));

const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
if (!ADMIN_PASSWORD) {
  console.warn('WARNING: ADMIN_PASSWORD is not set. Admin login is disabled.');
}

const VALID_ACCOUNT_TYPES = new Set(['Savings', 'Current', 'Salary']);
const DEFAULT_PREFERENCES = {
  notifyEmail: true,
  alertTransfer: true,
  alertDeposit: true,
  alertWithdraw: true
};
const MAX_MONEY_AMOUNT = 1_000_000_000;
const SCHEDULE_POLL_MS = 10_000;

let currentAdminToken = null;
let scheduleTimer = null;
let isProcessingScheduled = false;

// --- Small Helpers ---

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const generateToken = () => crypto.randomBytes(32).toString('hex');
const generateTxnId = () => 'TXN-' + crypto.randomBytes(4).toString('hex').toUpperCase();
const hashPayload = (payload) => crypto.createHash('sha256').update(JSON.stringify(payload ?? {})).digest('hex');
const roundMoney = (val) => Math.round((Number(val) + Number.EPSILON) * 100) / 100;

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function parseAccountNumber(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return NaN;
  const str = String(val).trim();
  if (!/^\d{1,9}$/.test(str)) return NaN;
  const num = Number(str);
  return Number.isSafeInteger(num) && num > 0 ? num : NaN;
}

function parsePositiveAmount(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return NaN;
  const str = String(val).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(str)) return NaN;
  const num = Number(str);
  return Number.isFinite(num) && num > 0 && num <= MAX_MONEY_AMOUNT ? roundMoney(num) : NaN;
}

function parsePositiveInt(val, max = 360) {
  if (val === null || val === undefined || typeof val === 'boolean') return NaN;
  const str = String(val).trim();
  if (!/^\d+$/.test(str)) return NaN;
  const num = Number(str);
  return Number.isSafeInteger(num) && num > 0 && num <= max ? num : NaN;
}

function parseInterestRate(val, max = 50) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return NaN;
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 && num <= max ? roundMoney(num) : NaN;
}

function cleanText(val, fallback = '', maxLen = 255) {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim();
  return trimmed ? trimmed.slice(0, maxLen) : fallback;
}

const isValidEmail = (email) =>
  typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());

function formatUser(user, accounts) {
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

function handleError(res, err, fallbackMessage) {
  if (err instanceof HttpError) return res.status(err.status).send(err.message);
  if (err && err.code === '23505') return res.status(400).send('A record with that unique value already exists.');
  console.error(fallbackMessage, err?.message || err);
  return res.status(500).send(fallbackMessage);
}

function calculateFdMaturity(principal, annualRate, months) {
  return roundMoney(principal * Math.pow(1 + (annualRate / 100) / 4, 4 * (months / 12)));
}

function calculateMonthlyEmi(principal, annualRate, months) {
  const r = annualRate / 100 / 12;
  if (r === 0) return roundMoney(principal / months);
  const factor = Math.pow(1 + r, months);
  return roundMoney((principal * r * factor) / (factor - 1));
}

// --- Post-Commit Audit & Notification Helpers ---

async function logAction(userId, username, action, details, req) {
  try {
    const ip = req ? (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown') : '127.0.0.1';
    const body = typeof details === 'object' && details !== null ? details : { message: String(details) };
    await db.query(
      `INSERT INTO "auditLogs" ("_id", "userId", "username", "action", "details", "ipAddress", "timestamp")
       VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      [db.generateId(), userId ? String(userId) : 'system', username || 'system', action, JSON.stringify(body), String(ip).slice(0, 50)]
    );
  } catch (err) {
    console.error('Audit log error:', err.message);
  }
}

async function notifyUser(userId, title, message) {
  try {
    await db.query(
      `INSERT INTO notifications ("_id", "userId", "title", "message", "read", "timestamp")
       VALUES ($1, $2, $3, $4, false, NOW())`,
      [db.generateId(), String(userId), title, message]
    );
  } catch (err) {
    console.error('Notification error:', err.message);
  }
}

// --- Database Transaction, Locking & Idempotency Helpers ---

async function generateAccountNumber(client = db) {
  for (let i = 0; i < 25; i++) {
    const num = crypto.randomInt(100000, 1_000_000);
    const exists = await client.query('SELECT 1 FROM accounts WHERE "accountNumber" = $1 LIMIT 1', [num]);
    if (exists.rowCount === 0) return num;
  }
  throw new Error('Could not generate a unique account number.');
}

async function lockAccount(client, accountNumber) {
  const res = await client.query('SELECT * FROM accounts WHERE "accountNumber" = $1 FOR UPDATE', [accountNumber]);
  return res.rows[0] || null;
}

// Always lock accounts in ascending order so opposing transfers (A->B & B->A) cannot deadlock
async function lockAccounts(client, accountNumbers) {
  const sorted = [...new Set(accountNumbers)].sort((a, b) => a - b);
  const res = await client.query(
    'SELECT * FROM accounts WHERE "accountNumber" = ANY($1::int[]) ORDER BY "accountNumber" ASC FOR UPDATE',
    [sorted]
  );
  return new Map(res.rows.map((row) => [row.accountNumber, row]));
}

async function recordTransaction(client, { type, accountNumber = null, fromAccount = null, toAccount = null, amount, description, performedBy }) {
  const res = await client.query(
    `INSERT INTO transactions ("_id", "transactionId", type, "accountNumber", "fromAccount", "toAccount", amount, description, status, "performedBy", date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'success', $9, NOW())
     RETURNING *`,
    [db.generateId(), generateTxnId(), type, accountNumber, fromAccount, toAccount, amount, description, performedBy]
  );
  return res.rows[0];
}

async function performTransferInTx(client, { fromAccount, toAccount, amount, description, performedBy, ownerId = null }) {
  if (fromAccount === toAccount) {
    throw new HttpError(400, 'Cannot transfer to the same account.');
  }

  const accounts = await lockAccounts(client, [fromAccount, toAccount]);
  const sender = accounts.get(fromAccount);
  const receiver = accounts.get(toAccount);

  if (!sender) throw new HttpError(404, 'Sender account not found.');
  if (!receiver) throw new HttpError(404, 'Recipient account not found.');
  if (ownerId && String(sender.ownerId) !== String(ownerId)) {
    throw new HttpError(403, 'You do not own the sender account.');
  }
  if (sender.status === 'closed') throw new HttpError(400, 'Sender account is closed.');
  if (sender.status === 'frozen') throw new HttpError(403, 'Sender account is frozen.');
  if (receiver.status === 'closed') throw new HttpError(400, 'Recipient account is closed.');

  const debit = await client.query(
    `UPDATE accounts SET balance = balance - $1::numeric(15,2)
     WHERE "accountNumber" = $2 AND balance >= $1::numeric(15,2) AND status = 'active'`,
    [amount, fromAccount]
  );
  if (debit.rowCount === 0) throw new HttpError(400, 'Insufficient balance or inactive sender account.');

  const credit = await client.query(
    `UPDATE accounts SET balance = balance + $1::numeric(15,2)
     WHERE "accountNumber" = $2 AND status <> 'closed'`,
    [amount, toAccount]
  );
  if (credit.rowCount === 0) throw new HttpError(400, 'Recipient account is unavailable.');

  const txn = await recordTransaction(client, {
    type: 'transfer',
    fromAccount,
    toAccount,
    amount,
    description,
    performedBy
  });

  return { sender, receiver, txn };
}

// Runs a financial handler inside a transaction with optional PostgreSQL-backed Idempotency-Key.
// Concurrent requests sharing a key block on the INSERT until the first commits or rolls back.
async function runIdempotent(req, res, scope, fn) {
  const key = req.get('idempotency-key')?.trim() || null;
  if (key && key.length > 128) {
    return res.status(400).send('Idempotency-Key must be 128 characters or fewer.');
  }

  const userId = req.isAdmin ? 'admin' : String(req.user._id);
  const requestHash = key ? hashPayload(req.body) : null;

  try {
    const result = await db.withTransaction(async (client) => {
      if (key) {
        const claim = await client.query(
          `INSERT INTO idempotency_keys ("key", "scope", "userId", "requestHash", "status")
           VALUES ($1, $2, $3, $4, 'processing')
           ON CONFLICT ("key", "scope", "userId") DO NOTHING
           RETURNING "key"`,
          [key, scope, userId, requestHash]
        );

        if (claim.rowCount === 0) {
          const prevRes = await client.query(
            `SELECT "requestHash", "status", "responseStatus", "responseBody"
             FROM idempotency_keys
             WHERE "key" = $1 AND "scope" = $2 AND "userId" = $3`,
            [key, scope, userId]
          );
          const prev = prevRes.rows[0];
          if (!prev) throw new HttpError(409, 'Duplicate request conflict. Please retry.');
          if (prev.requestHash !== requestHash) {
            throw new HttpError(409, 'Idempotency-Key was already used with a different request payload.');
          }
          if (prev.status === 'completed') {
            return { replayed: true, status: prev.responseStatus, body: prev.responseBody };
          }
          throw new HttpError(409, 'A request with this Idempotency-Key is still processing.');
        }
      }

      const out = await fn(client);
      const status = out.status || 200;

      if (key) {
        await client.query(
          `UPDATE idempotency_keys
           SET "status" = 'completed', "responseStatus" = $1, "responseBody" = $2
           WHERE "key" = $3 AND "scope" = $4 AND "userId" = $5`,
          [status, JSON.stringify(out.body), key, scope, userId]
        );
      }

      return { replayed: false, status, body: out.body, afterCommit: out.afterCommit };
    });

    if (!result.replayed && typeof result.afterCommit === 'function') {
      await result.afterCommit();
    }
    if (result.replayed) res.setHeader('Idempotency-Replayed', 'true');
    return res.status(result.status).json(result.body);
  } catch (err) {
    return handleError(res, err, `Error processing ${scope}.`);
  }
}

// --- Auth Middleware ---

async function authenticate(req, res, next) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) return next();

  const token = auth.slice(7).trim();
  if (!token) return next();

  if (currentAdminToken && timingSafeEqual(token, currentAdminToken)) {
    req.isAdmin = true;
    return next();
  }

  try {
    const userRes = await db.query(
      'SELECT "_id", name, username, email, mobile, role, status, preferences, "createdAt" FROM users WHERE token = $1 LIMIT 1',
      [token]
    );
    if (userRes.rowCount > 0) {
      if (userRes.rows[0].status === 'suspended') {
        return res.status(403).send('Your account has been suspended by the administrator.');
      }
      req.user = userRes.rows[0];
      req.isAdmin = false;
    }
  } catch (err) {
    return res.status(500).send('Authentication error.');
  }
  return next();
}

const requireLogin = (req, res, next) =>
  req.user || req.isAdmin ? next() : res.status(401).send('Unauthorized: Login required.');

const requireAdmin = (req, res, next) =>
  req.isAdmin ? next() : res.status(403).send('Forbidden: Admin access required.');

const requireUser = (req, res, next) =>
  req.user && !req.isAdmin ? next() : res.status(403).send('Forbidden: Standard user access required.');

// --- Auth & Profile Routes ---

app.post('/signup', async (req, res) => {
  const name = cleanText(req.body?.name);
  const username = cleanText(req.body?.username, '', 100);
  const email = cleanText(req.body?.email).toLowerCase();
  const mobile = cleanText(req.body?.mobile, '', 50);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!name || !username || !email || !mobile || !password) {
    return res.status(400).send('All fields are required.');
  }
  if (!isValidEmail(email)) return res.status(400).send('Please provide a valid email address.');
  if (password.length < 6) return res.status(400).send('Password must be at least 6 characters long.');

  try {
    const hash = await bcrypt.hash(password, 10);
    const token = generateToken();
    const userId = db.generateId();

    const accountNumber = await db.withTransaction(async (client) => {
      const dup = await client.query('SELECT 1 FROM users WHERE username = $1 OR email = $2 LIMIT 1', [username, email]);
      if (dup.rowCount > 0) throw new HttpError(400, 'Username or Email already registered.');

      // Never store plaintext passwords
      await client.query(
        `INSERT INTO users ("_id", name, username, email, mobile, password, "passwordPlain", role, status, token, preferences, "createdAt")
         VALUES ($1, $2, $3, $4, $5, $6, NULL, 'user', 'active', $7, $8, NOW())`,
        [userId, name, username, email, mobile, hash, token, JSON.stringify(DEFAULT_PREFERENCES)]
      );

      const accNum = await generateAccountNumber(client);
      await client.query(
        `INSERT INTO accounts ("_id", "ownerId", "accountNumber", type, balance, status, "createdAt")
         VALUES ($1, $2, $3, 'Savings', 0, 'active', NOW())`,
        [db.generateId(), userId, accNum]
      );
      return accNum;
    });

    await logAction(userId, username, 'signup', { accountNumber }, req);
    await notifyUser(userId, 'Welcome to MiniBank!', `Your Savings Account (${accountNumber}) has been opened automatically.`);

    return res.json({
      success: true,
      token,
      user: { _id: userId, name, username, email, mobile, role: 'user', status: 'active' }
    });
  } catch (err) {
    if (err?.code === '23505') return res.status(400).send('Username or Email already registered.');
    return handleError(res, err, 'Error during signup.');
  }
});

app.post('/login', async (req, res) => {
  const username = cleanText(req.body?.username, '', 100);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!username || !password) return res.status(400).send('Username and password are required.');

  try {
    const userRes = await db.query('SELECT * FROM users WHERE username = $1 LIMIT 1', [username]);
    const user = userRes.rows[0];
    if (!user) {
      await logAction(null, username, 'failed_login', 'Invalid username', req);
      return res.status(401).send('Invalid credentials.');
    }
    if (user.status === 'suspended') {
      await logAction(user._id, username, 'failed_login', 'Suspended user login attempt', req);
      return res.status(403).send('Your account has been suspended by the administrator.');
    }
    if (!(await bcrypt.compare(password, user.password))) {
      await logAction(user._id, username, 'failed_login', 'Incorrect password', req);
      return res.status(401).send('Invalid credentials.');
    }

    const token = generateToken();
    await db.query('UPDATE users SET token = $1 WHERE "_id" = $2', [token, user._id]);
    await logAction(user._id, username, 'login', 'Logged in', req);

    const accountsRes = await db.query('SELECT * FROM accounts WHERE "ownerId" = $1 ORDER BY "createdAt" ASC', [user._id]);
    return res.json({ success: true, token, user: formatUser(user, accountsRes.rows) });
  } catch (err) {
    return handleError(res, err, 'Error during login.');
  }
});

app.post('/admin-login', async (req, res) => {
  if (!ADMIN_PASSWORD) return res.status(503).send('Admin login is not configured on this server.');
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!password) return res.status(400).send('Admin password required.');

  if (timingSafeEqual(password, ADMIN_PASSWORD)) {
    currentAdminToken = generateToken();
    await logAction(null, 'admin', 'admin_login', 'Admin logged in', req);
    return res.json({ success: true, admin: true, token: currentAdminToken });
  }

  await logAction(null, 'admin', 'failed_admin_login', 'Failed admin login', req);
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
    return handleError(res, err, 'Error during logout.');
  }
});

app.get('/me', authenticate, requireLogin, async (req, res) => {
  if (req.isAdmin) {
    return res.json({ admin: true, user: { name: 'System Administrator', username: 'admin', role: 'admin' } });
  }
  try {
    const accountsRes = await db.query('SELECT * FROM accounts WHERE "ownerId" = $1 ORDER BY "createdAt" ASC', [req.user._id]);
    return res.json({ success: true, user: formatUser(req.user, accountsRes.rows) });
  } catch (err) {
    return handleError(res, err, 'Error loading profile.');
  }
});

app.put('/me', authenticate, requireLogin, requireUser, async (req, res) => {
  const fields = [];
  const vals = [];
  const changes = {};

  if (req.body?.name !== undefined) {
    const name = cleanText(req.body.name);
    if (!name) return res.status(400).send('Name cannot be empty.');
    fields.push(`name = $${vals.push(name)}`);
    changes.name = name;
  }
  if (req.body?.email !== undefined) {
    const email = cleanText(req.body.email).toLowerCase();
    if (!isValidEmail(email)) return res.status(400).send('Please provide a valid email address.');
    fields.push(`email = $${vals.push(email)}`);
    changes.email = email;
  }
  if (req.body?.mobile !== undefined) {
    const mobile = cleanText(req.body.mobile, '', 50);
    if (!mobile) return res.status(400).send('Mobile number cannot be empty.');
    fields.push(`mobile = $${vals.push(mobile)}`);
    changes.mobile = mobile;
  }
  if (fields.length === 0) return res.status(400).send('No fields to update.');

  vals.push(req.user._id);
  try {
    const userRes = await db.query(
      `UPDATE users SET ${fields.join(', ')} WHERE "_id" = $${vals.length}
       RETURNING "_id", name, username, email, mobile, role, status, preferences, "createdAt"`,
      vals
    );
    await logAction(req.user._id, req.user.username, 'profile_update', changes, req);
    const accountsRes = await db.query('SELECT * FROM accounts WHERE "ownerId" = $1 ORDER BY "createdAt" ASC', [req.user._id]);
    return res.json({ success: true, user: formatUser(userRes.rows[0], accountsRes.rows) });
  } catch (err) {
    if (err?.code === '23505') return res.status(400).send('Email is already registered to another user.');
    return handleError(res, err, 'Error updating profile.');
  }
});

app.put('/me/preferences', authenticate, requireLogin, requireUser, async (req, res) => {
  const update = {
    notifyEmail: !!req.body?.notifyEmail,
    alertTransfer: !!req.body?.alertTransfer,
    alertDeposit: !!req.body?.alertDeposit,
    alertWithdraw: !!req.body?.alertWithdraw
  };
  try {
    const userRes = await db.query(
      `UPDATE users SET preferences = $1 WHERE "_id" = $2
       RETURNING "_id", name, username, email, mobile, role, status, preferences, "createdAt"`,
      [JSON.stringify(update), req.user._id]
    );
    await logAction(req.user._id, req.user.username, 'update_preferences', update, req);
    const accountsRes = await db.query('SELECT * FROM accounts WHERE "ownerId" = $1 ORDER BY "createdAt" ASC', [req.user._id]);
    return res.json({ success: true, user: formatUser(userRes.rows[0], accountsRes.rows) });
  } catch (err) {
    return handleError(res, err, 'Error updating preferences.');
  }
});

app.post('/change-password', authenticate, requireLogin, requireUser, async (req, res) => {
  const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
  if (!currentPassword || !newPassword) return res.status(400).send('Current and new passwords are required.');
  if (newPassword.length < 6) return res.status(400).send('New password must be at least 6 characters long.');

  try {
    const userRes = await db.query('SELECT password FROM users WHERE "_id" = $1 LIMIT 1', [req.user._id]);
    if (userRes.rowCount === 0) return res.status(404).send('User not found.');
    if (!(await bcrypt.compare(currentPassword, userRes.rows[0].password))) {
      return res.status(400).send('Incorrect current password.');
    }

    const hash = await bcrypt.hash(newPassword, 10);
    await db.query('UPDATE users SET password = $1, "passwordPlain" = NULL WHERE "_id" = $2', [hash, req.user._id]);
    await logAction(req.user._id, req.user.username, 'change_password', 'Password updated', req);
    return res.json({ success: true, message: 'Password updated successfully.' });
  } catch (err) {
    return handleError(res, err, 'Error changing password.');
  }
});

// --- Account Routes ---

app.post('/accounts', authenticate, requireLogin, requireUser, async (req, res) => {
  const { type } = req.body || {};
  if (!VALID_ACCOUNT_TYPES.has(type)) {
    return res.status(400).send('Invalid account type. Choose Savings, Current, or Salary.');
  }
  try {
    const accountNumber = await generateAccountNumber();
    const insertRes = await db.query(
      `INSERT INTO accounts ("_id", "ownerId", "accountNumber", type, balance, status, "createdAt")
       VALUES ($1, $2, $3, $4, 0, 'active', NOW())
       RETURNING *`,
      [db.generateId(), req.user._id, accountNumber, type]
    );
    await logAction(req.user._id, req.user.username, 'open_account', { accountNumber, type }, req);
    await notifyUser(req.user._id, 'New Account Opened', `Your new ${type} Account (${accountNumber}) is active.`);
    return res.json({ success: true, account: insertRes.rows[0] });
  } catch (err) {
    return handleError(res, err, 'Error creating account.');
  }
});

app.post('/accounts/:accountNumber/close', authenticate, requireLogin, requireUser, async (req, res) => {
  const accNum = parseAccountNumber(req.params.accountNumber);
  if (isNaN(accNum)) return res.status(400).send('Invalid account number.');

  try {
    await db.withTransaction(async (client) => {
      const userAccsRes = await client.query(
        'SELECT * FROM accounts WHERE "ownerId" = $1 ORDER BY "accountNumber" ASC FOR UPDATE',
        [req.user._id]
      );
      const account = userAccsRes.rows.find((a) => a.accountNumber === accNum);
      if (!account) throw new HttpError(404, 'Account not found or you do not own it.');
      if (account.status === 'closed') throw new HttpError(400, 'Account is already closed.');

      const activeCount = userAccsRes.rows.filter((a) => a.status === 'active').length;
      if (activeCount <= 1 && account.status === 'active') {
        throw new HttpError(400, 'Closure denied: You must keep at least one active account.');
      }
      if (roundMoney(account.balance) !== 0) {
        throw new HttpError(400, 'Closure denied: Balance must be exactly ₹0.00.');
      }

      const fd = await client.query('SELECT 1 FROM "fixedDeposits" WHERE "accountNumber" = $1 AND status = \'active\' LIMIT 1', [accNum]);
      if (fd.rowCount > 0) throw new HttpError(400, 'Closure denied: An active Fixed Deposit is linked to this account.');

      const loan = await client.query('SELECT 1 FROM loans WHERE "targetAccount" = $1 AND status IN (\'pending\', \'approved\') LIMIT 1', [accNum]);
      if (loan.rowCount > 0) throw new HttpError(400, 'Closure denied: A pending or active loan is linked to this account.');

      const sched = await client.query(
        'SELECT 1 FROM "scheduledTransfers" WHERE ("fromAccount" = $1 OR "toAccount" = $1) AND status IN (\'pending\', \'processing\') LIMIT 1',
        [accNum]
      );
      if (sched.rowCount > 0) throw new HttpError(400, 'Closure denied: A pending scheduled transfer is linked to this account.');

      await client.query('UPDATE accounts SET status = \'closed\' WHERE "accountNumber" = $1', [accNum]);
    });

    await logAction(req.user._id, req.user.username, 'close_account', { accountNumber: accNum }, req);
    await notifyUser(req.user._id, 'Account Closed', `Your account ${accNum} has been closed.`);
    return res.json({ success: true, message: `Account ${accNum} has been closed.` });
  } catch (err) {
    return handleError(res, err, 'Error closing account.');
  }
});

// --- Deposit, Withdrawal & Transfer Routes ---

app.post('/deposit', authenticate, requireLogin, async (req, res) => {
  const accNum = parseAccountNumber(req.body?.accountNumber);
  const amount = parsePositiveAmount(req.body?.amount);
  const description = cleanText(req.body?.description, 'Cash Deposit');
  if (isNaN(accNum) || isNaN(amount)) {
    return res.status(400).send('Invalid account number or positive amount (max 2 decimals) required.');
  }

  return runIdempotent(req, res, 'deposit', async (client) => {
    const account = await lockAccount(client, accNum);
    if (!account) throw new HttpError(404, 'Account not found.');
    if (!req.isAdmin && String(account.ownerId) !== String(req.user._id)) {
      throw new HttpError(403, 'Not authorized to deposit to this account.');
    }
    if (account.status === 'closed') throw new HttpError(400, 'Cannot deposit into a closed account.');

    await client.query('UPDATE accounts SET balance = balance + $1::numeric(15,2) WHERE "accountNumber" = $2', [amount, accNum]);
    const performedBy = req.isAdmin ? 'admin' : req.user.username;
    const txn = await recordTransaction(client, { type: 'deposit', accountNumber: accNum, amount, description, performedBy });

    return {
      status: 200,
      body: { success: true, message: `Successfully deposited ₹${amount} into account ${accNum}.`, transaction: txn },
      afterCommit: async () => {
        await logAction(req.isAdmin ? null : req.user._id, performedBy, 'deposit', { accountNumber: accNum, amount, transactionId: txn.transactionId }, req);
        await notifyUser(account.ownerId, 'Deposit Received', `₹${amount} credited to account ${accNum}. (Ref: ${txn.transactionId})`);
      }
    };
  });
});

app.post('/withdraw', authenticate, requireLogin, async (req, res) => {
  const accNum = parseAccountNumber(req.body?.accountNumber);
  const amount = parsePositiveAmount(req.body?.amount);
  const description = cleanText(req.body?.description, 'Cash Withdrawal');
  if (isNaN(accNum) || isNaN(amount)) {
    return res.status(400).send('Invalid account number or positive amount (max 2 decimals) required.');
  }

  return runIdempotent(req, res, 'withdraw', async (client) => {
    const account = await lockAccount(client, accNum);
    if (!account) throw new HttpError(404, 'Account not found.');
    if (req.isAdmin || String(account.ownerId) !== String(req.user._id)) {
      throw new HttpError(403, 'Not authorized to withdraw from this account.');
    }
    if (account.status === 'closed') throw new HttpError(400, 'This account is closed.');
    if (account.status === 'frozen') throw new HttpError(403, 'This account is frozen. Withdrawals are blocked.');

    const update = await client.query(
      `UPDATE accounts SET balance = balance - $1::numeric(15,2)
       WHERE "accountNumber" = $2 AND balance >= $1::numeric(15,2) AND status = 'active'`,
      [amount, accNum]
    );
    if (update.rowCount === 0) throw new HttpError(400, 'Insufficient balance.');

    const txn = await recordTransaction(client, { type: 'withdrawal', accountNumber: accNum, amount, description, performedBy: req.user.username });
    return {
      status: 200,
      body: { success: true, message: `Successfully withdrew ₹${amount} from account ${accNum}.`, transaction: txn },
      afterCommit: async () => {
        await logAction(req.user._id, req.user.username, 'withdrawal', { accountNumber: accNum, amount, transactionId: txn.transactionId }, req);
        await notifyUser(req.user._id, 'Withdrawal Alert', `₹${amount} withdrawn from account ${accNum}. (Ref: ${txn.transactionId})`);
      }
    };
  });
});

app.post('/transfer/initiate', authenticate, requireLogin, requireUser, async (req, res) => {
  const fromAccount = parseAccountNumber(req.body?.from);
  const toAccount = parseAccountNumber(req.body?.to);
  const amount = parsePositiveAmount(req.body?.amount);
  const description = cleanText(req.body?.description, 'Wire Transfer');

  if (isNaN(fromAccount) || isNaN(toAccount) || isNaN(amount)) {
    return res.status(400).send('All fields are required and amount must be positive (max 2 decimals).');
  }
  if (fromAccount === toAccount) {
    return res.status(400).send('Cannot transfer to the same account.');
  }

  return runIdempotent(req, res, 'transfer', async (client) => {
    const { sender, receiver, txn } = await performTransferInTx(client, {
      fromAccount,
      toAccount,
      amount,
      description,
      performedBy: req.user.username,
      ownerId: req.user._id
    });

    return {
      status: 200,
      body: { success: true, message: `Successfully transferred ₹${amount} to account ${toAccount}.`, transaction: txn },
      afterCommit: async () => {
        await logAction(req.user._id, req.user.username, 'transfer', { from: fromAccount, to: toAccount, amount, transactionId: txn.transactionId }, req);
        await notifyUser(sender.ownerId, 'Transfer Sent', `Sent ₹${amount} to account ${toAccount}. (Ref: ${txn.transactionId})`);
        await notifyUser(receiver.ownerId, 'Transfer Received', `Received ₹${amount} from account ${fromAccount}. (Ref: ${txn.transactionId})`);
      }
    };
  });
});

// --- Transaction History ---

app.get('/transactions', authenticate, requireLogin, async (req, res) => {
  try {
    if (req.isAdmin) {
      const all = await db.query('SELECT * FROM transactions ORDER BY date DESC');
      return res.json(all.rows);
    }

    const accs = await db.query('SELECT "accountNumber" FROM accounts WHERE "ownerId" = $1', [req.user._id]);
    const accNums = accs.rows.map((a) => a.accountNumber);
    if (accNums.length === 0) return res.json([]);

    const txns = await db.query(
      `SELECT * FROM transactions
       WHERE "accountNumber" = ANY($1::int[]) OR "fromAccount" = ANY($1::int[]) OR "toAccount" = ANY($1::int[])
       ORDER BY date DESC`,
      [accNums]
    );
    return res.json(txns.rows);
  } catch (err) {
    return handleError(res, err, 'Error loading transactions.');
  }
});

app.get('/transactions/monthly', authenticate, requireLogin, async (req, res) => {
  const month = parseInt(req.query.month, 10);
  const year = parseInt(req.query.year, 10);
  const accNum = parseAccountNumber(req.query.accountNumber);

  if (isNaN(month) || month < 0 || month > 11 || isNaN(year) || year < 1970 || year > 2100 || isNaN(accNum)) {
    return res.status(400).send('Invalid query parameters.');
  }
  try {
    const accRes = await db.query('SELECT "ownerId" FROM accounts WHERE "accountNumber" = $1 LIMIT 1', [accNum]);
    if (accRes.rowCount === 0) return res.status(404).send('Account not found.');
    if (!req.isAdmin && String(accRes.rows[0].ownerId) !== String(req.user._id)) {
      return res.status(403).send('Unauthorized access to account logs.');
    }

    const startDate = new Date(year, month, 1);
    const endDate = new Date(year, month + 1, 1);
    const txns = await db.query(
      `SELECT * FROM transactions
       WHERE ("accountNumber" = $1 OR "fromAccount" = $1 OR "toAccount" = $1)
         AND date >= $2 AND date < $3
       ORDER BY date ASC`,
      [accNum, startDate, endDate]
    );
    return res.json(txns.rows);
  } catch (err) {
    return handleError(res, err, 'Error loading monthly transactions.');
  }
});

// Monthly income/spending summary and all-time breakdown for dashboard charts
app.get('/analytics/summary', authenticate, requireLogin, requireUser, async (req, res) => {
  try {
    const accountsRes = await db.query('SELECT "accountNumber", balance, status FROM accounts WHERE "ownerId" = $1', [req.user._id]);
    const accounts = accountsRes.rows;
    const accNums = accounts.map((a) => a.accountNumber);

    const breakdown = { deposits: 0, withdrawals: 0, transfersIn: 0, transfersOut: 0 };
    if (accNums.length === 0) {
      return res.json({ success: true, totalSpending: 0, totalIncome: 0, totalBalance: 0, breakdown });
    }

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const txnsRes = await db.query(
      `SELECT type, "fromAccount", "toAccount", amount, date
       FROM transactions
       WHERE ("accountNumber" = ANY($1::int[]) OR "fromAccount" = ANY($1::int[]) OR "toAccount" = ANY($1::int[]))
         AND status = 'success'`,
      [accNums]
    );

    const ownSet = new Set(accNums);
    let totalSpending = 0;
    let totalIncome = 0;

    for (const t of txnsRes.rows) {
      const thisMonth = new Date(t.date) >= startOfMonth;
      if (t.type === 'deposit') {
        breakdown.deposits += t.amount;
        if (thisMonth) totalIncome += t.amount;
      } else if (t.type === 'withdrawal') {
        breakdown.withdrawals += t.amount;
        if (thisMonth) totalSpending += t.amount;
      } else if (t.type === 'transfer') {
        const sentByMe = ownSet.has(t.fromAccount);
        const receivedByMe = ownSet.has(t.toAccount);
        // Transfers between a user's own accounts are net neutral for income/spending
        if (sentByMe && !receivedByMe) {
          breakdown.transfersOut += t.amount;
          if (thisMonth) totalSpending += t.amount;
        } else if (!sentByMe && receivedByMe) {
          breakdown.transfersIn += t.amount;
          if (thisMonth) totalIncome += t.amount;
        }
      }
    }

    const totalBalance = accounts
      .filter((a) => a.status !== 'closed')
      .reduce((sum, a) => sum + a.balance, 0);

    return res.json({
      success: true,
      totalSpending: roundMoney(totalSpending),
      totalIncome: roundMoney(totalIncome),
      totalBalance: roundMoney(totalBalance),
      breakdown: {
        deposits: roundMoney(breakdown.deposits),
        withdrawals: roundMoney(breakdown.withdrawals),
        transfersIn: roundMoney(breakdown.transfersIn),
        transfersOut: roundMoney(breakdown.transfersOut)
      }
    });
  } catch (err) {
    return handleError(res, err, 'Error loading analytics.');
  }
});

// --- Notifications ---

app.get('/notifications', authenticate, requireLogin, async (req, res) => {
  if (req.isAdmin) return res.json([]);
  try {
    const list = await db.query('SELECT * FROM notifications WHERE "userId" = $1 ORDER BY timestamp DESC', [req.user._id]);
    return res.json(list.rows);
  } catch (err) {
    return handleError(res, err, 'Error loading notifications.');
  }
});

app.post('/notifications/read', authenticate, requireLogin, requireUser, async (req, res) => {
  try {
    await db.query('UPDATE notifications SET read = true WHERE "userId" = $1', [req.user._id]);
    return res.json({ success: true });
  } catch (err) {
    return handleError(res, err, 'Error marking notifications read.');
  }
});

// --- Fixed Deposits ---

app.get('/fixed-deposits', authenticate, requireLogin, requireUser, async (req, res) => {
  try {
    const list = await db.query('SELECT * FROM "fixedDeposits" WHERE "userId" = $1 ORDER BY "createdAt" DESC', [req.user._id]);
    return res.json(list.rows);
  } catch (err) {
    return handleError(res, err, 'Error loading Fixed Deposits.');
  }
});

app.post('/fixed-deposits', authenticate, requireLogin, requireUser, async (req, res) => {
  const accNum = parseAccountNumber(req.body?.accountNumber);
  const amount = parsePositiveAmount(req.body?.amount);
  const months = parsePositiveInt(req.body?.durationMonths);
  const rate = parseInterestRate(req.body?.interestRate);

  if (isNaN(accNum) || isNaN(amount) || isNaN(months) || isNaN(rate)) {
    return res.status(400).send('Invalid input parameters.');
  }

  return runIdempotent(req, res, 'create_fd', async (client) => {
    const account = await lockAccount(client, accNum);
    if (!account) throw new HttpError(404, 'Source account not found.');
    if (String(account.ownerId) !== String(req.user._id)) throw new HttpError(403, 'Unauthorized account debit.');
    if (account.status === 'closed') throw new HttpError(400, 'Source account is closed.');
    if (account.status === 'frozen') throw new HttpError(403, 'Source account is frozen.');

    const debit = await client.query(
      `UPDATE accounts SET balance = balance - $1::numeric(15,2)
       WHERE "accountNumber" = $2 AND balance >= $1::numeric(15,2) AND status = 'active'`,
      [amount, accNum]
    );
    if (debit.rowCount === 0) throw new HttpError(400, 'Insufficient funds to lock FD.');

    const maturityAmount = calculateFdMaturity(amount, rate, months);
    const createdAt = new Date();
    const maturesAt = new Date(createdAt);
    maturesAt.setMonth(maturesAt.getMonth() + months);

    await recordTransaction(client, {
      type: 'withdrawal',
      accountNumber: accNum,
      amount,
      description: `Locked FD for ${months} Months`,
      performedBy: req.user.username
    });

    const fdRes = await client.query(
      `INSERT INTO "fixedDeposits" ("_id", "userId", "accountNumber", principal, "interestRate", "durationMonths", "maturityAmount", status, "createdAt", "maturesAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, $9)
       RETURNING *`,
      [db.generateId(), req.user._id, accNum, amount, rate, months, maturityAmount, createdAt, maturesAt]
    );

    return {
      status: 200,
      body: { success: true, fixedDeposit: fdRes.rows[0] },
      afterCommit: async () => {
        await logAction(req.user._id, req.user.username, 'create_fd', { principal: amount, durationMonths: months, maturesAt }, req);
        await notifyUser(req.user._id, 'Fixed Deposit Placed', `FD of ₹${amount.toFixed(2)} created. Maturity: ₹${maturityAmount.toFixed(2)} on ${maturesAt.toLocaleDateString()}.`);
      }
    };
  });
});

// --- Loans ---

app.get('/loans', authenticate, requireLogin, requireUser, async (req, res) => {
  try {
    const list = await db.query('SELECT * FROM loans WHERE "userId" = $1 ORDER BY "createdAt" DESC', [req.user._id]);
    return res.json(list.rows);
  } catch (err) {
    return handleError(res, err, 'Error loading loans.');
  }
});

app.post('/loans', authenticate, requireLogin, requireUser, async (req, res) => {
  const amount = parsePositiveAmount(req.body?.amount);
  const months = parsePositiveInt(req.body?.durationMonths);
  const rate = parseInterestRate(req.body?.interestRate);
  const targetAccount = parseAccountNumber(req.body?.targetAccount);
  const purpose = cleanText(req.body?.purpose, 'Personal');

  if (isNaN(amount) || isNaN(months) || isNaN(rate) || isNaN(targetAccount)) {
    return res.status(400).send('Invalid loan request parameters.');
  }
  try {
    const accRes = await db.query('SELECT status FROM accounts WHERE "accountNumber" = $1 AND "ownerId" = $2 LIMIT 1', [targetAccount, req.user._id]);
    if (accRes.rowCount === 0) return res.status(400).send('Invalid target account.');
    if (accRes.rows[0].status === 'closed') return res.status(400).send('Target account is closed.');

    const monthlyEmi = calculateMonthlyEmi(amount, rate, months);
    const loanRes = await db.query(
      `INSERT INTO loans ("_id", "userId", amount, "durationMonths", "interestRate", "monthlyEmi", purpose, "targetAccount", status, "createdAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', NOW())
       RETURNING *`,
      [db.generateId(), req.user._id, amount, months, rate, monthlyEmi, purpose, targetAccount]
    );
    await logAction(req.user._id, req.user.username, 'apply_loan', { amount, purpose }, req);
    await notifyUser(req.user._id, 'Loan Application Submitted', `Loan application for ₹${amount.toFixed(2)} is pending review.`);
    return res.json({ success: true, loan: loanRes.rows[0] });
  } catch (err) {
    return handleError(res, err, 'Error applying for loan.');
  }
});

// --- Scheduled Transfers ---

app.post('/transfers/schedule', authenticate, requireLogin, requireUser, async (req, res) => {
  const fromAccount = parseAccountNumber(req.body?.from);
  const toAccount = parseAccountNumber(req.body?.to);
  const amount = parsePositiveAmount(req.body?.amount);
  const description = cleanText(req.body?.description, 'Scheduled Wire');
  const executionDate = new Date(req.body?.scheduledDate);

  if (isNaN(fromAccount) || isNaN(toAccount) || isNaN(amount) || !req.body?.scheduledDate) {
    return res.status(400).send('All fields are required and amount must be positive (max 2 decimals).');
  }
  if (fromAccount === toAccount) return res.status(400).send('Cannot transfer to the same account.');
  if (isNaN(executionDate.getTime()) || executionDate <= new Date()) {
    return res.status(400).send('Execution date must be in the future.');
  }

  try {
    const senderRes = await db.query('SELECT status FROM accounts WHERE "accountNumber" = $1 AND "ownerId" = $2 LIMIT 1', [fromAccount, req.user._id]);
    const receiverRes = await db.query('SELECT status FROM accounts WHERE "accountNumber" = $1 LIMIT 1', [toAccount]);
    if (senderRes.rowCount === 0) return res.status(400).send('Invalid funding account.');
    if (receiverRes.rowCount === 0) return res.status(400).send('Recipient account not found.');
    if (senderRes.rows[0].status === 'closed') return res.status(400).send('Funding account is closed.');
    if (senderRes.rows[0].status === 'frozen') return res.status(400).send('Funding account is frozen.');
    if (receiverRes.rows[0].status === 'closed') return res.status(400).send('Recipient account is closed.');

    const insertRes = await db.query(
      `INSERT INTO "scheduledTransfers" ("_id", "userId", "fromAccount", "toAccount", amount, description, "scheduledDate", status, "createdAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', NOW())
       RETURNING *`,
      [db.generateId(), req.user._id, fromAccount, toAccount, amount, description, executionDate]
    );
    await logAction(req.user._id, req.user.username, 'schedule_transfer', { from: fromAccount, to: toAccount, amount, date: executionDate }, req);
    await notifyUser(req.user._id, 'Transfer Scheduled', `₹${amount.toFixed(2)} to account ${toAccount} scheduled for ${executionDate.toLocaleDateString()}.`);
    return res.json({ success: true, message: `Scheduled transfer for ${executionDate.toLocaleDateString()}.`, transfer: insertRes.rows[0] });
  } catch (err) {
    return handleError(res, err, 'Error scheduling transfer.');
  }
});

app.get('/transfers/scheduled', authenticate, requireLogin, requireUser, async (req, res) => {
  try {
    const list = await db.query('SELECT * FROM "scheduledTransfers" WHERE "userId" = $1 ORDER BY "scheduledDate" ASC', [req.user._id]);
    return res.json(list.rows);
  } catch (err) {
    return handleError(res, err, 'Error loading scheduled transfers.');
  }
});

app.delete('/transfers/scheduled/:id', authenticate, requireLogin, requireUser, async (req, res) => {
  try {
    const del = await db.query(
      `DELETE FROM "scheduledTransfers" WHERE "_id" = $1 AND "userId" = $2 AND status = 'pending' RETURNING *`,
      [req.params.id, req.user._id]
    );
    if (del.rowCount === 0) {
      const check = await db.query('SELECT status FROM "scheduledTransfers" WHERE "_id" = $1 AND "userId" = $2 LIMIT 1', [req.params.id, req.user._id]);
      if (check.rowCount === 0) return res.status(404).send('Scheduled transfer not found.');
      return res.status(400).send('Only pending transfers can be cancelled.');
    }
    const t = del.rows[0];
    await logAction(req.user._id, req.user.username, 'cancel_scheduled_transfer', { id: t._id }, req);
    await notifyUser(req.user._id, 'Scheduled Transfer Cancelled', `Cancelled scheduled transfer of ₹${t.amount.toFixed(2)} to account ${t.toAccount}.`);
    return res.json({ success: true });
  } catch (err) {
    return handleError(res, err, 'Error cancelling scheduled transfer.');
  }
});

// Claim and execute due scheduled transfers safely across multiple workers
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
    console.error('Scheduled transfer processor error:', err.message);
  } finally {
    isProcessingScheduled = false;
  }
}

async function executeScheduledTransfer(transfer) {
  const { _id, fromAccount, toAccount, amount, description, userId } = transfer;
  try {
    const { sender, receiver, txn } = await db.withTransaction(async (client) => {
      const result = await performTransferInTx(client, {
        fromAccount,
        toAccount,
        amount,
        description: `[Scheduled] ${description || 'Future Wire'}`,
        performedBy: 'system'
      });
      await client.query(
        `UPDATE "scheduledTransfers" SET status = 'executed', "transactionId" = $1, "executedAt" = NOW() WHERE "_id" = $2`,
        [result.txn.transactionId, _id]
      );
      return result;
    });

    await notifyUser(sender.ownerId, 'Scheduled Transfer Executed', `₹${amount.toFixed(2)} sent to account ${toAccount}. (Ref: ${txn.transactionId})`);
    await notifyUser(receiver.ownerId, 'Scheduled Transfer Received', `₹${amount.toFixed(2)} received from account ${fromAccount}. (Ref: ${txn.transactionId})`);
    await logAction(sender.ownerId, 'system', 'execute_scheduled_transfer', { from: fromAccount, to: toAccount, amount, transactionId: txn.transactionId }, null);
  } catch (err) {
    console.error(`Scheduled transfer ${_id} failed:`, err.message);
    await db.query(
      `UPDATE "scheduledTransfers" SET status = 'failed', "failureReason" = $1, "failedAt" = NOW()
       WHERE "_id" = $2 AND status = 'processing'`,
      [err.message, _id]
    );
    await notifyUser(userId, 'Scheduled Transfer Failed', `Scheduled transfer of ₹${Number(amount).toFixed(2)} failed: ${err.message}`);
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
    return handleError(res, err, 'Error loading admin summary.');
  }
});

app.get('/admin/users', authenticate, requireLogin, requireAdmin, async (req, res) => {
  try {
    const [usersRes, accountsRes] = await Promise.all([
      db.query(`SELECT "_id", name, username, email, mobile, status, "createdAt" FROM users WHERE role = 'user' ORDER BY "createdAt" DESC`),
      db.query('SELECT * FROM accounts ORDER BY "createdAt" ASC')
    ]);
    const byOwner = new Map();
    for (const acc of accountsRes.rows) {
      const key = String(acc.ownerId);
      if (!byOwner.has(key)) byOwner.set(key, []);
      byOwner.get(key).push(acc);
    }
    return res.json(usersRes.rows.map((u) => ({ ...u, accounts: byOwner.get(String(u._id)) || [] })));
  } catch (err) {
    return handleError(res, err, 'Error loading users.');
  }
});

// Scoped replacement for the removed raw-db viewer (returns only one user's data, no secrets)
app.get('/admin/users/:id/details', authenticate, requireLogin, requireAdmin, async (req, res) => {
  try {
    const userRes = await db.query(
      'SELECT "_id", name, username, email, mobile, status, "createdAt" FROM users WHERE "_id" = $1 AND role = \'user\' LIMIT 1',
      [req.params.id]
    );
    if (userRes.rowCount === 0) return res.status(404).send('User not found.');
    const user = userRes.rows[0];

    const [accountsRes, fdsRes, loansRes] = await Promise.all([
      db.query('SELECT * FROM accounts WHERE "ownerId" = $1 ORDER BY "createdAt" ASC', [user._id]),
      db.query('SELECT * FROM "fixedDeposits" WHERE "userId" = $1 ORDER BY "createdAt" DESC', [user._id]),
      db.query('SELECT * FROM loans WHERE "userId" = $1 ORDER BY "createdAt" DESC', [user._id])
    ]);

    const accNums = accountsRes.rows.map((a) => a.accountNumber);
    const txnsRes = accNums.length
      ? await db.query(
          `SELECT * FROM transactions
           WHERE "accountNumber" = ANY($1::int[]) OR "fromAccount" = ANY($1::int[]) OR "toAccount" = ANY($1::int[])
           ORDER BY date DESC`,
          [accNums]
        )
      : { rows: [] };

    return res.json({
      user: { ...user, accounts: accountsRes.rows },
      transactions: txnsRes.rows,
      fixedDeposits: fdsRes.rows,
      loans: loansRes.rows
    });
  } catch (err) {
    return handleError(res, err, 'Error loading user details.');
  }
});

app.get('/admin/audit-logs', authenticate, requireLogin, requireAdmin, async (req, res) => {
  try {
    const logs = await db.query('SELECT * FROM "auditLogs" ORDER BY timestamp DESC LIMIT 100');
    return res.json(logs.rows);
  } catch (err) {
    return handleError(res, err, 'Error loading audit logs.');
  }
});

async function setAccountStatus(req, res, status, action) {
  const accNum = parseAccountNumber(req.body?.accountNumber);
  if (isNaN(accNum)) return res.status(400).send('Invalid account number.');
  try {
    const acc = await db.withTransaction(async (client) => {
      const row = await lockAccount(client, accNum);
      if (!row) throw new HttpError(404, 'Account not found.');
      if (row.status === 'closed') throw new HttpError(400, 'Cannot modify a closed account.');
      await client.query('UPDATE accounts SET status = $1 WHERE "accountNumber" = $2', [status, accNum]);
      return row;
    });
    await logAction(null, 'admin', action, { accountNumber: accNum }, req);
    await notifyUser(
      acc.ownerId,
      status === 'frozen' ? 'Account Frozen' : 'Account Active',
      status === 'frozen' ? `Your account ${accNum} has been frozen.` : `Your account ${accNum} is now active.`
    );
    return res.json({ success: true, message: `Account ${accNum} ${status === 'frozen' ? 'frozen' : 'activated'}.` });
  } catch (err) {
    return handleError(res, err, 'Error updating account status.');
  }
}

app.post('/admin/freeze-account', authenticate, requireLogin, requireAdmin, (req, res) =>
  setAccountStatus(req, res, 'frozen', 'freeze_account')
);
app.post('/admin/unfreeze-account', authenticate, requireLogin, requireAdmin, (req, res) =>
  setAccountStatus(req, res, 'active', 'unfreeze_account')
);

async function setUserStatus(req, res, status, action) {
  const userId = cleanText(req.body?.userId, '', 24);
  if (!userId) return res.status(400).send('User ID required.');
  try {
    const sql = status === 'suspended'
      ? 'UPDATE users SET status = $1, token = NULL WHERE "_id" = $2 AND role = \'user\''
      : 'UPDATE users SET status = $1 WHERE "_id" = $2 AND role = \'user\'';
    const result = await db.query(sql, [status, userId]);
    if (result.rowCount === 0) return res.status(404).send('User not found.');
    await logAction(null, 'admin', action, { userId }, req);
    return res.json({ success: true, message: status === 'suspended' ? 'User suspended.' : 'User activated.' });
  } catch (err) {
    return handleError(res, err, 'Error updating user status.');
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
  const remarks = cleanText(req.body?.remarks, '', 500);
  if (!['approved', 'rejected'].includes(action)) return res.status(400).send('Invalid loan review action.');

  try {
    const loan = await db.withTransaction(async (client) => {
      const loanRes = await client.query('SELECT * FROM loans WHERE "_id" = $1 FOR UPDATE', [req.params.id]);
      if (loanRes.rowCount === 0) throw new HttpError(404, 'Loan application not found.');
      const current = loanRes.rows[0];
      if (current.status !== 'pending') throw new HttpError(400, 'Loan is already reviewed.');

      if (action === 'approved') {
        const account = await lockAccount(client, current.targetAccount);
        if (!account || account.status === 'closed') {
          throw new HttpError(400, 'Cannot disburse loan to a missing or closed account.');
        }
        await client.query('UPDATE accounts SET balance = balance + $1::numeric(15,2) WHERE "accountNumber" = $2', [current.amount, current.targetAccount]);
        await recordTransaction(client, {
          type: 'deposit',
          accountNumber: current.targetAccount,
          amount: current.amount,
          description: 'Approved Loan Credit',
          performedBy: 'admin'
        });
      }

      await client.query(
        'UPDATE loans SET status = $1, "reviewedAt" = NOW(), "reviewRemarks" = $2 WHERE "_id" = $3',
        [action, remarks, current._id]
      );
      return current;
    });

    if (action === 'approved') {
      await notifyUser(loan.userId, 'Loan Approved', `Loan of ₹${loan.amount.toFixed(2)} credited. EMI: ₹${loan.monthlyEmi.toFixed(2)}/mo.`);
      await logAction(null, 'admin', 'approve_loan', { loanId: loan._id, amount: loan.amount }, req);
    } else {
      await notifyUser(loan.userId, 'Loan Rejected', `Loan of ₹${loan.amount.toFixed(2)} was rejected. Remarks: ${remarks || 'None'}`);
      await logAction(null, 'admin', 'reject_loan', { loanId: loan._id, amount: loan.amount }, req);
    }
    return res.json({ success: true, status: action });
  } catch (err) {
    return handleError(res, err, 'Error reviewing loan.');
  }
});

app.get('/admin/transfers/scheduled', authenticate, requireLogin, requireAdmin, async (req, res) => {
  try {
    const list = await db.query('SELECT * FROM "scheduledTransfers" ORDER BY "scheduledDate" ASC');
    return res.json(list.rows);
  } catch (err) {
    return handleError(res, err, 'Error loading scheduled transfers.');
  }
});

// --- Global Error Handler ---

app.use((err, req, res, next) => {
  if (err?.type === 'entity.parse.failed') return res.status(400).send('Invalid JSON payload.');
  console.error('Unhandled error:', err?.message || err);
  return res.status(500).send('Internal server error.');
});

// --- Server Startup & Graceful Shutdown ---

async function start() {
  try {
    await db.initDb();
  } catch (err) {
    console.error('Database initialization failed:', err.message);
    process.exit(1);
  }

  scheduleTimer = setInterval(processScheduledTransfers, SCHEDULE_POLL_MS);
  const port = process.env.PORT || 3000;
  const server = app.listen(port, () => console.log(`Server running on port ${port}`));

  const shutdown = () => {
    if (scheduleTimer) clearInterval(scheduleTimer);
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
  parsePositiveAmount,
  calculateMonthlyEmi
};

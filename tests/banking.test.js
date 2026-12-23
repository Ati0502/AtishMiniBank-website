require('dotenv').config();
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

if (!process.env.ADMIN_PASSWORD) {
  process.env.ADMIN_PASSWORD = 'test-admin-password-12345';
}

const db = require('../db');
const {
  app,
  performTransferInTx,
  processScheduledTransfers,
  parsePositiveAmount,
  calculateMonthlyEmi
} = require('../server');

const RUN_ID = crypto.randomBytes(4).toString('hex');
const PREFIX = `audit_test_${RUN_ID}_`;

let server;
let baseUrl;
let adminToken;
let preExistingSnapshot;

const createdUserIds = [];
const createdAccountNumbers = [];
const createdIdempotencyKeys = [];

async function api(path, { method = 'GET', token = null, body = undefined, headers = {} } = {}) {
  const reqHeaders = { 'content-type': 'application/json', ...headers };
  if (token) reqHeaders.authorization = `Bearer ${token}`;
  if (headers['Idempotency-Key']) createdIdempotencyKeys.push(headers['Idempotency-Key']);

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });

  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.ok, text, json };
}

async function signupTestUser(label, password = 'TestPassword123!') {
  const username = `${PREFIX}${label}`;
  const res = await api('/signup', {
    method: 'POST',
    body: {
      name: `Test User ${label}`,
      username,
      email: `${username}@example.test`,
      mobile: '9999900000',
      password
    }
  });
  assert.equal(res.status, 200, `Signup failed for ${label}: ${res.text}`);
  createdUserIds.push(res.json.user._id);

  const meRes = await api('/me', { token: res.json.token });
  assert.equal(meRes.status, 200);
  const primaryAccount = meRes.json.user.accounts[0];
  createdAccountNumbers.push(primaryAccount.accountNumber);

  return { token: res.json.token, user: meRes.json.user, accountNumber: primaryAccount.accountNumber };
}

async function getBalance(accountNumber) {
  const res = await db.query('SELECT balance FROM accounts WHERE "accountNumber" = $1', [accountNumber]);
  assert.equal(res.rowCount, 1);
  return res.rows[0].balance;
}

describe('MiniBank Simplified ACID & Concurrency Suite', () => {
  before(async () => {
    await db.initDb();

    const snapRes = await db.query('SELECT COUNT(*)::int AS cnt, COALESCE(SUM(balance), 0)::numeric(15,2) AS total FROM accounts');
    const userCountRes = await db.query('SELECT COUNT(*)::int AS cnt FROM users');
    preExistingSnapshot = {
      accountsCount: snapRes.rows[0].cnt,
      totalBalance: Number(snapRes.rows[0].total),
      usersCount: userCountRes.rows[0].cnt
    };

    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const adminRes = await api('/admin-login', {
      method: 'POST',
      body: { password: process.env.ADMIN_PASSWORD }
    });
    assert.equal(adminRes.status, 200);
    adminToken = adminRes.json.token;
  });

  after(async () => {
    try {
      if (createdAccountNumbers.length > 0) {
        await db.query(
          `DELETE FROM transactions
           WHERE "accountNumber" = ANY($1::int[]) OR "fromAccount" = ANY($1::int[]) OR "toAccount" = ANY($1::int[])`,
          [createdAccountNumbers]
        );
      }
      if (createdIdempotencyKeys.length > 0) {
        await db.query('DELETE FROM idempotency_keys WHERE "key" = ANY($1::text[])', [createdIdempotencyKeys]);
      }
      if (createdUserIds.length > 0) {
        await db.query('DELETE FROM "auditLogs" WHERE "userId" = ANY($1::text[]) OR "username" LIKE $2', [createdUserIds, `${PREFIX}%`]);
        await db.query('DELETE FROM "auditLogs" WHERE "details"->>\'userId\' = ANY($1::text[])', [createdUserIds]);
        await db.query('DELETE FROM users WHERE "_id" = ANY($1::text[])', [createdUserIds]);
      }
      if (createdAccountNumbers.length > 0) {
        await db.query(
          `DELETE FROM "auditLogs"
           WHERE "username" = 'admin' AND ("details"->>'accountNumber')::text = ANY($1::text[])`,
          [createdAccountNumbers.map(String)]
        );
      }

      const snapAfter = await db.query('SELECT COUNT(*)::int AS cnt, COALESCE(SUM(balance), 0)::numeric(15,2) AS total FROM accounts');
      const userCountAfter = await db.query('SELECT COUNT(*)::int AS cnt FROM users');
      assert.equal(snapAfter.rows[0].cnt, preExistingSnapshot.accountsCount);
      assert.equal(Number(snapAfter.rows[0].total), preExistingSnapshot.totalBalance);
      assert.equal(userCountAfter.rows[0].cnt, preExistingSnapshot.usersCount);
    } finally {
      if (server) await new Promise((resolve) => server.close(resolve));
      await db.closePool();
    }
  });

  test('unit helpers: strict amount parsing & 0% interest EMI', () => {
    assert.equal(parsePositiveAmount(100), 100);
    assert.equal(parsePositiveAmount('100.25'), 100.25);
    assert.ok(Number.isNaN(parsePositiveAmount(0)));
    assert.ok(Number.isNaN(parsePositiveAmount(-50)));
    assert.ok(Number.isNaN(parsePositiveAmount('10.123')));
    assert.ok(Number.isNaN(parsePositiveAmount('1e5')));
    assert.ok(Number.isNaN(parsePositiveAmount(Infinity)));
    assert.equal(calculateMonthlyEmi(12000, 0, 12), 1000);
  });

  test('signup atomicity, no plaintext password, and duplicate rejection', async () => {
    const u = await signupTestUser('signup');
    const row = (await db.query('SELECT "passwordPlain", password FROM users WHERE "_id" = $1', [u.user._id])).rows[0];
    assert.equal(row.passwordPlain, null);
    assert.ok(row.password.startsWith('$2'));

    const dup = await api('/signup', {
      method: 'POST',
      body: { name: 'Dup', username: u.user.username, email: u.user.email, mobile: '9999900001', password: 'TestPassword123!' }
    });
    assert.equal(dup.status, 400);
  });

  test('deposit, withdraw, invalid amounts, and insufficient balance', async () => {
    const u = await signupTestUser('basic');
    for (const bad of [0, -100, 'abc', '10.999', null, '1e3']) {
      const r = await api('/deposit', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: bad } });
      assert.equal(r.status, 400);
    }

    assert.equal((await api('/deposit', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: 500.25 } })).status, 200);
    assert.equal(await getBalance(u.accountNumber), 500.25);

    assert.equal((await api('/withdraw', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: 150.25 } })).status, 200);
    assert.equal(await getBalance(u.accountNumber), 350);

    assert.equal((await api('/withdraw', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: 350.01 } })).status, 400);
    assert.equal(await getBalance(u.accountNumber), 350);
  });

  test('direct transfers (including high-value > ₹1,000) and invalid rejections', async () => {
    const a = await signupTestUser('tf_a');
    const b = await signupTestUser('tf_b');
    await api('/deposit', { method: 'POST', token: a.token, body: { accountNumber: a.accountNumber, amount: 2500 } });

    assert.equal((await api('/transfer/initiate', { method: 'POST', token: a.token, body: { from: a.accountNumber, to: a.accountNumber, amount: 100 } })).status, 400);
    assert.equal((await api('/transfer/initiate', { method: 'POST', token: a.token, body: { from: a.accountNumber, to: 999999, amount: 100 } })).status, 404);
    assert.equal((await api('/transfer/initiate', { method: 'POST', token: b.token, body: { from: a.accountNumber, to: b.accountNumber, amount: 100 } })).status, 403);

    const highVal = await api('/transfer/initiate', { method: 'POST', token: a.token, body: { from: a.accountNumber, to: b.accountNumber, amount: 1500.5, description: 'Direct wire' } });
    assert.equal(highVal.status, 200);
    assert.equal(highVal.json.success, true);
    assert.equal(await getBalance(a.accountNumber), 999.5);
    assert.equal(await getBalance(b.accountNumber), 1500.5);
  });

  test('atomicity rollback on failure after debit, credit, and txn insert', async () => {
    const a = await signupTestUser('rb_a');
    const b = await signupTestUser('rb_b');
    await api('/deposit', { method: 'POST', token: a.token, body: { accountNumber: a.accountNumber, amount: 400 } });
    const beforeCount = (await db.query('SELECT COUNT(*)::int AS c FROM transactions WHERE "fromAccount" = $1 OR "toAccount" = $2', [a.accountNumber, b.accountNumber])).rows[0].c;

    await assert.rejects(
      () => db.withTransaction(async (client) => {
        await performTransferInTx(client, { fromAccount: a.accountNumber, toAccount: b.accountNumber, amount: 175, description: 'Rollback test', performedBy: a.user.username, ownerId: a.user._id });
        throw new Error('Simulated crash');
      }),
      /Simulated crash/
    );

    assert.equal(await getBalance(a.accountNumber), 400);
    assert.equal(await getBalance(b.accountNumber), 0);
    const afterCount = (await db.query('SELECT COUNT(*)::int AS c FROM transactions WHERE "fromAccount" = $1 OR "toAccount" = $2', [a.accountNumber, b.accountNumber])).rows[0].c;
    assert.equal(afterCount, beforeCount);
  });

  test('concurrency: 10 simultaneous ₹200 withdrawals on ₹500 account', async () => {
    const u = await signupTestUser('conc_wdr');
    await api('/deposit', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: 500 } });

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        api('/withdraw', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: 200 } })
      )
    );
    assert.equal(results.filter((r) => r.status === 200).length, 2);
    assert.equal(results.filter((r) => r.status === 400).length, 8);
    assert.equal(await getBalance(u.accountNumber), 100);
  });

  test('concurrency: 16 simultaneous opposing transfers (A⇄B, deadlock-free)', async () => {
    const a = await signupTestUser('opp_a');
    const b = await signupTestUser('opp_b');
    await api('/deposit', { method: 'POST', token: a.token, body: { accountNumber: a.accountNumber, amount: 1000 } });
    await api('/deposit', { method: 'POST', token: b.token, body: { accountNumber: b.accountNumber, amount: 1000 } });

    const jobs = [];
    for (let i = 0; i < 8; i++) {
      jobs.push(api('/transfer/initiate', { method: 'POST', token: a.token, body: { from: a.accountNumber, to: b.accountNumber, amount: 150 } }));
      jobs.push(api('/transfer/initiate', { method: 'POST', token: b.token, body: { from: b.accountNumber, to: a.accountNumber, amount: 150 } }));
    }
    const results = await Promise.all(jobs);
    assert.equal(results.filter((r) => r.status >= 500).length, 0);

    const finalA = await getBalance(a.accountNumber);
    const finalB = await getBalance(b.accountNumber);
    assert.ok(finalA >= 0 && finalB >= 0);
    assert.equal(finalA + finalB, 2000);
  });

  test('concurrency: mixed deposits & withdrawals preserve exact balance', async () => {
    const u = await signupTestUser('mix');
    await api('/deposit', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: 500 } });

    const results = await Promise.all([
      ...Array.from({ length: 6 }, () => api('/deposit', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: 100 } })),
      ...Array.from({ length: 6 }, () => api('/withdraw', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: 50 } }))
    ]);
    assert.ok(results.every((r) => r.status === 200));
    assert.equal(await getBalance(u.accountNumber), 800);
  });

  test('idempotency: concurrent duplicates execute once & mismatch returns 409', async () => {
    const u = await signupTestUser('idem');
    const dst = await signupTestUser('idem_dst');

    const depKey = `dep-${RUN_ID}-${crypto.randomBytes(4).toString('hex')}`;
    const deps = await Promise.all(Array.from({ length: 5 }, () =>
      api('/deposit', { method: 'POST', token: u.token, headers: { 'Idempotency-Key': depKey }, body: { accountNumber: u.accountNumber, amount: 500 } })
    ));
    assert.ok(deps.every((r) => r.status === 200));
    const txnId = deps[0].json.transaction.transactionId;
    assert.ok(deps.every((r) => r.json.transaction.transactionId === txnId));
    assert.equal(await getBalance(u.accountNumber), 500);

    const mismatch = await api('/deposit', { method: 'POST', token: u.token, headers: { 'Idempotency-Key': depKey }, body: { accountNumber: u.accountNumber, amount: 999 } });
    assert.equal(mismatch.status, 409);

    const tfKey = `tf-${RUN_ID}-${crypto.randomBytes(4).toString('hex')}`;
    const tfs = await Promise.all(Array.from({ length: 4 }, () =>
      api('/transfer/initiate', { method: 'POST', token: u.token, headers: { 'Idempotency-Key': tfKey }, body: { from: u.accountNumber, to: dst.accountNumber, amount: 200 } })
    ));
    assert.ok(tfs.every((r) => r.status === 200));
    assert.equal(await getBalance(u.accountNumber), 300);
    assert.equal(await getBalance(dst.accountNumber), 200);
  });

  test('concurrency: FD creation, loan approval, and scheduled transfers execute safely', async () => {
    const a = await signupTestUser('prod_a');
    const b = await signupTestUser('prod_b');
    await api('/deposit', { method: 'POST', token: a.token, body: { accountNumber: a.accountNumber, amount: 2000 } });

    // FD atomicity
    const fdRes = await api('/fixed-deposits', {
      method: 'POST',
      token: a.token,
      body: { accountNumber: a.accountNumber, amount: 500, durationMonths: 12, interestRate: 6 }
    });
    assert.equal(fdRes.status, 200);
    assert.equal(await getBalance(a.accountNumber), 1500);

    // Concurrent loan approval
    const loanRes = await api('/loans', {
      method: 'POST',
      token: a.token,
      body: { amount: 1000, durationMonths: 12, interestRate: 8, purpose: 'Test', targetAccount: a.accountNumber }
    });
    assert.equal(loanRes.status, 200);
    const loanId = loanRes.json.loan._id;

    const approvals = await Promise.all([
      api(`/admin/loans/${loanId}/review`, { method: 'POST', token: adminToken, body: { action: 'approved' } }),
      api(`/admin/loans/${loanId}/review`, { method: 'POST', token: adminToken, body: { action: 'approved' } }),
      api(`/admin/loans/${loanId}/review`, { method: 'POST', token: adminToken, body: { action: 'approved' } })
    ]);
    assert.equal(approvals.filter((r) => r.status === 200).length, 1);
    assert.equal(await getBalance(a.accountNumber), 2500);

    // Concurrent scheduled transfer execution
    const schedId = db.generateId();
    await db.query(
      `INSERT INTO "scheduledTransfers" ("_id", "userId", "fromAccount", "toAccount", amount, description, "scheduledDate", status)
       VALUES ($1, $2, $3, $4, 300, 'Due wire', NOW() - INTERVAL '1 minute', 'pending')`,
      [schedId, a.user._id, a.accountNumber, b.accountNumber]
    );
    await Promise.all([processScheduledTransfers(), processScheduledTransfers()]);
    const sched = (await db.query('SELECT status FROM "scheduledTransfers" WHERE "_id" = $1', [schedId])).rows[0];
    assert.equal(sched.status, 'executed');
    assert.equal(await getBalance(a.accountNumber), 2200);
    assert.equal(await getBalance(b.accountNumber), 300);
  });

  test('security, removed routes return 404, DB CHECK constraints, admin details & logout', async () => {
    const u = await signupTestUser('sec');

    // Removed endpoints must return 404
    for (const removed of ['/beneficiaries', '/recurring-deposits', '/admin/raw-db']) {
      assert.equal((await api(removed, { token: removed.startsWith('/admin') ? adminToken : u.token })).status, 404, `${removed} should be 404`);
    }
    assert.equal((await api('/transfer/verify', { method: 'POST', token: u.token, body: { otpCode: '123456' } })).status, 404);

    // Analytics summary accurately excludes self-transfers from income/spending
    const a2 = (await api('/accounts', { method: 'POST', token: u.token, body: { type: 'Salary' } })).json.account.accountNumber;
    createdAccountNumbers.push(a2);
    await api('/deposit', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: 300 } });
    await api('/withdraw', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: 80 } });
    await api('/transfer/initiate', { method: 'POST', token: u.token, body: { from: u.accountNumber, to: a2, amount: 100 } });
    const analytics = await api('/analytics/summary', { token: u.token });
    assert.equal(analytics.status, 200);
    assert.equal(analytics.json.totalIncome, 300);
    assert.equal(analytics.json.totalSpending, 80);
    assert.equal(analytics.json.totalBalance, 220);
    assert.equal(analytics.json.breakdown.transfersOut, 0);
    assert.equal(analytics.json.breakdown.transfersIn, 0);

    // Account closure rules & closed deposit rejection
    const acc2 = (await api('/accounts', { method: 'POST', token: u.token, body: { type: 'Current' } })).json.account.accountNumber;
    createdAccountNumbers.push(acc2);
    await api('/deposit', { method: 'POST', token: u.token, body: { accountNumber: acc2, amount: 50 } });
    assert.equal((await api(`/accounts/${acc2}/close`, { method: 'POST', token: u.token })).status, 400);
    await api('/withdraw', { method: 'POST', token: u.token, body: { accountNumber: acc2, amount: 50 } });
    assert.equal((await api(`/accounts/${acc2}/close`, { method: 'POST', token: u.token })).status, 200);
    assert.equal((await api('/deposit', { method: 'POST', token: u.token, body: { accountNumber: acc2, amount: 10 } })).status, 400);

    // DB CHECK constraints reject negative balance and negative transaction
    await assert.rejects(() => db.query('UPDATE accounts SET balance = -1 WHERE "accountNumber" = $1', [u.accountNumber]), (e) => e.code === '23514');
    await assert.rejects(
      () => db.query(`INSERT INTO transactions ("_id", "transactionId", type, "accountNumber", amount, status) VALUES ($1, $2, 'deposit', $3, -5, 'success')`, [db.generateId(), 'TXN-NEG-' + RUN_ID, u.accountNumber]),
      (e) => e.code === '23514'
    );

    // Auth & secret redaction on new scoped admin details endpoint
    assert.equal((await api('/me')).status, 401);
    assert.equal((await api(`/admin/users/${u.user._id}/details`, { token: u.token })).status, 403);
    const detail = await api(`/admin/users/${u.user._id}/details`, { token: adminToken });
    assert.equal(detail.status, 200);
    assert.equal(detail.json.user.password, undefined);
    assert.equal(detail.json.user.passwordPlain, undefined);
    assert.equal(detail.json.user.token, undefined);

    // Logout revokes token
    assert.equal((await api('/logout', { method: 'POST', token: u.token })).status, 200);
    assert.equal((await api('/me', { token: u.token })).status, 401);
  });
});

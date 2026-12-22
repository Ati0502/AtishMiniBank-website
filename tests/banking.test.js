require('dotenv').config();
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

// Ensure admin password is present for test suite if not set in env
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

// Track all created test entities for safe, exact cleanup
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
  return { status: res.status, ok: res.ok, text, json, headers: res.headers };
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

  return {
    token: res.json.token,
    user: meRes.json.user,
    accountNumber: primaryAccount.accountNumber
  };
}

async function getBalance(accountNumber) {
  const res = await db.query('SELECT balance FROM accounts WHERE "accountNumber" = $1', [accountNumber]);
  assert.equal(res.rowCount, 1, `Account ${accountNumber} not found`);
  return res.rows[0].balance;
}

describe('MiniBank ACID, Concurrency, Security & Functional Suite', () => {
  before(async () => {
    await db.initDb();

    // Snapshot existing non-test data so we can prove zero interference
    const snapRes = await db.query(
      `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(balance), 0)::numeric(15,2) AS total
       FROM accounts`
    );
    const userCountRes = await db.query('SELECT COUNT(*)::int AS cnt FROM users');
    preExistingSnapshot = {
      accountsCount: snapRes.rows[0].cnt,
      totalBalance: Number(snapRes.rows[0].total),
      usersCount: userCountRes.rows[0].cnt
    };

    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const adminRes = await api('/admin-login', {
      method: 'POST',
      body: { password: process.env.ADMIN_PASSWORD }
    });
    assert.equal(adminRes.status, 200, `Admin login failed: ${adminRes.text}`);
    adminToken = adminRes.json.token;
  });

  after(async () => {
    try {
      if (createdAccountNumbers.length > 0) {
        await db.query(
          `DELETE FROM transactions
           WHERE "accountNumber" = ANY($1::int[])
              OR "fromAccount" = ANY($1::int[])
              OR "toAccount" = ANY($1::int[])`,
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
      // Clean up test admin login/logout/review audit entries created in this run
      if (createdAccountNumbers.length > 0) {
        await db.query(
          `DELETE FROM "auditLogs"
           WHERE "username" = 'admin'
             AND ("details"->>'accountNumber')::text = ANY($1::text[])`,
          [createdAccountNumbers.map(String)]
        );
      }

      // Verify existing data is 100% untouched
      const snapAfter = await db.query(
        `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(balance), 0)::numeric(15,2) AS total
         FROM accounts`
      );
      const userCountAfter = await db.query('SELECT COUNT(*)::int AS cnt FROM users');
      assert.equal(snapAfter.rows[0].cnt, preExistingSnapshot.accountsCount, 'Pre-existing account count changed!');
      assert.equal(Number(snapAfter.rows[0].total), preExistingSnapshot.totalBalance, 'Pre-existing total balance changed!');
      assert.equal(userCountAfter.rows[0].cnt, preExistingSnapshot.usersCount, 'Pre-existing user count changed!');
    } finally {
      if (server) {
        await new Promise((resolve) => server.close(resolve));
      }
      await db.closePool();
    }
  });

  test('unit helpers: strict amount parsing & EMI with 0% interest', () => {
    assert.equal(parsePositiveAmount(100), 100);
    assert.equal(parsePositiveAmount('100.25'), 100.25);
    assert.ok(Number.isNaN(parsePositiveAmount(0)));
    assert.ok(Number.isNaN(parsePositiveAmount(-50)));
    assert.ok(Number.isNaN(parsePositiveAmount('10.123')));
    assert.ok(Number.isNaN(parsePositiveAmount('1e5')));
    assert.ok(Number.isNaN(parsePositiveAmount(Infinity)));
    assert.ok(Number.isNaN(parsePositiveAmount(null)));
    assert.equal(calculateMonthlyEmi(12000, 0, 12), 1000);
  });

  test('signup atomicity, no plaintext password stored, and duplicate rejection', async () => {
    const u = await signupTestUser('signup1');

    // Verify passwordPlain is NULL in database
    const rowRes = await db.query('SELECT "passwordPlain", password FROM users WHERE "_id" = $1', [u.user._id]);
    assert.equal(rowRes.rows[0].passwordPlain, null);
    assert.ok(rowRes.rows[0].password.startsWith('$2'));

    // Duplicate signup must return 400
    const dup = await api('/signup', {
      method: 'POST',
      body: {
        name: 'Duplicate',
        username: u.user.username,
        email: u.user.email,
        mobile: '9999900001',
        password: 'TestPassword123!'
      }
    });
    assert.equal(dup.status, 400);
  });

  test('deposit, withdraw, invalid amounts, and insufficient balance', async () => {
    const u = await signupTestUser('basic_ops');

    // Invalid amounts
    for (const bad of [0, -100, 'abc', '10.999', null, '1e3']) {
      const r = await api('/deposit', {
        method: 'POST',
        token: u.token,
        body: { accountNumber: u.accountNumber, amount: bad }
      });
      assert.equal(r.status, 400, `Expected 400 for deposit amount ${bad}`);
    }

    // Valid deposit
    const dep = await api('/deposit', {
      method: 'POST',
      token: u.token,
      body: { accountNumber: u.accountNumber, amount: 500.25, description: 'Initial deposit' }
    });
    assert.equal(dep.status, 200);
    assert.equal(await getBalance(u.accountNumber), 500.25);

    // Valid withdrawal
    const wdr = await api('/withdraw', {
      method: 'POST',
      token: u.token,
      body: { accountNumber: u.accountNumber, amount: 150.25, description: 'ATM cash' }
    });
    assert.equal(wdr.status, 200);
    assert.equal(await getBalance(u.accountNumber), 350);

    // Insufficient balance withdrawal
    const over = await api('/withdraw', {
      method: 'POST',
      token: u.token,
      body: { accountNumber: u.accountNumber, amount: 350.01 }
    });
    assert.equal(over.status, 400);
    assert.equal(await getBalance(u.accountNumber), 350);
  });

  test('successful fund transfer and invalid account / self-transfer rejection', async () => {
    const a = await signupTestUser('tf_a');
    const b = await signupTestUser('tf_b');

    await api('/deposit', { method: 'POST', token: a.token, body: { accountNumber: a.accountNumber, amount: 800 } });

    // Self transfer
    const selfRes = await api('/transfer/initiate', {
      method: 'POST',
      token: a.token,
      body: { from: a.accountNumber, to: a.accountNumber, amount: 100 }
    });
    assert.equal(selfRes.status, 400);

    // Invalid recipient
    const invRes = await api('/transfer/initiate', {
      method: 'POST',
      token: a.token,
      body: { from: a.accountNumber, to: 999999, amount: 100 }
    });
    assert.equal(invRes.status, 404);

    // Unauthorized sender
    const unauthRes = await api('/transfer/initiate', {
      method: 'POST',
      token: b.token,
      body: { from: a.accountNumber, to: b.accountNumber, amount: 100 }
    });
    assert.equal(unauthRes.status, 403);

    // Valid transfer
    const okRes = await api('/transfer/initiate', {
      method: 'POST',
      token: a.token,
      body: { from: a.accountNumber, to: b.accountNumber, amount: 250.5, description: 'Rent split' }
    });
    assert.equal(okRes.status, 200);
    assert.equal(await getBalance(a.accountNumber), 549.5);
    assert.equal(await getBalance(b.accountNumber), 250.5);
  });

  test('atomicity rollback when a failure occurs after debit and credit in a transfer', async () => {
    const a = await signupTestUser('rollback_a');
    const b = await signupTestUser('rollback_b');

    await api('/deposit', { method: 'POST', token: a.token, body: { accountNumber: a.accountNumber, amount: 400 } });
    const txnCountBefore = (await db.query(
      'SELECT COUNT(*)::int AS c FROM transactions WHERE "fromAccount" = $1 OR "toAccount" = $2',
      [a.accountNumber, b.accountNumber]
    )).rows[0].c;

    // Perform a real DB transfer and force a failure AFTER debit, credit, and txn insert
    await assert.rejects(
      () => db.withTransaction(async (client) => {
        await performTransferInTx(client, {
          fromAccount: a.accountNumber,
          toAccount: b.accountNumber,
          amount: 175,
          description: 'Should roll back completely',
          performedBy: a.user.username,
          ownerId: a.user._id
        });
        throw new Error('Simulated crash before commit');
      }),
      /Simulated crash before commit/
    );

    // Both balances and transaction history must be completely untouched
    assert.equal(await getBalance(a.accountNumber), 400);
    assert.equal(await getBalance(b.accountNumber), 0);
    const txnCountAfter = (await db.query(
      'SELECT COUNT(*)::int AS c FROM transactions WHERE "fromAccount" = $1 OR "toAccount" = $2',
      [a.accountNumber, b.accountNumber]
    )).rows[0].c;
    assert.equal(txnCountAfter, txnCountBefore);
  });

  test('concurrency: 10 simultaneous withdrawals of ₹200 from ₹500 account', async () => {
    const u = await signupTestUser('conc_wdr');
    await api('/deposit', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: 500 } });

    const attempts = Array.from({ length: 10 }, () =>
      api('/withdraw', {
        method: 'POST',
        token: u.token,
        body: { accountNumber: u.accountNumber, amount: 200, description: 'Concurrent withdrawal' }
      })
    );
    const results = await Promise.all(attempts);

    const successes = results.filter((r) => r.status === 200);
    const failures = results.filter((r) => r.status === 400);

    assert.equal(successes.length, 2, `Expected exactly 2 successes, got ${successes.length}`);
    assert.equal(failures.length, 8, `Expected exactly 8 failures, got ${failures.length}`);
    assert.equal(await getBalance(u.accountNumber), 100);

    const txnCount = (await db.query(
      `SELECT COUNT(*)::int AS c FROM transactions WHERE "accountNumber" = $1 AND type = 'withdrawal'`,
      [u.accountNumber]
    )).rows[0].c;
    assert.equal(txnCount, 2);
  });

  test('concurrency: multiple simultaneous unidirectional AND bidirectional transfers (deadlock-free)', async () => {
    const a = await signupTestUser('conc_tf_a');
    const b = await signupTestUser('conc_tf_b');
    await api('/deposit', { method: 'POST', token: a.token, body: { accountNumber: a.accountNumber, amount: 1000 } });
    await api('/deposit', { method: 'POST', token: b.token, body: { accountNumber: b.accountNumber, amount: 1000 } });

    // Fire 8 simultaneous A->B and 8 simultaneous B->A transfers of ₹150 each
    const jobs = [];
    for (let i = 0; i < 8; i++) {
      jobs.push(api('/transfer/initiate', {
        method: 'POST',
        token: a.token,
        body: { from: a.accountNumber, to: b.accountNumber, amount: 150, description: `A->B #${i}` }
      }));
      jobs.push(api('/transfer/initiate', {
        method: 'POST',
        token: b.token,
        body: { from: b.accountNumber, to: a.accountNumber, amount: 150, description: `B->A #${i}` }
      }));
    }

    const results = await Promise.all(jobs);
    const unexpected500 = results.filter((r) => r.status >= 500);
    assert.equal(unexpected500.length, 0, `Unexpected server errors: ${unexpected500.map((r) => r.text).join('; ')}`);

    const finalA = await getBalance(a.accountNumber);
    const finalB = await getBalance(b.accountNumber);
    assert.ok(finalA >= 0 && finalB >= 0, 'Negative balance detected!');
    assert.equal(finalA + finalB, 2000, 'Conservation of money violated!');

    // Reconcile balances directly against committed transaction ledger
    const txns = (await db.query(
      `SELECT type, "accountNumber", "fromAccount", "toAccount", amount
       FROM transactions
       WHERE "accountNumber" IN ($1, $2) OR "fromAccount" IN ($1, $2) OR "toAccount" IN ($1, $2)`,
      [a.accountNumber, b.accountNumber]
    )).rows;

    let ledgerA = 0;
    let ledgerB = 0;
    for (const t of txns) {
      if (t.type === 'deposit') {
        if (t.accountNumber === a.accountNumber) ledgerA += t.amount;
        if (t.accountNumber === b.accountNumber) ledgerB += t.amount;
      } else if (t.type === 'transfer') {
        if (t.fromAccount === a.accountNumber) ledgerA -= t.amount;
        if (t.toAccount === a.accountNumber) ledgerA += t.amount;
        if (t.fromAccount === b.accountNumber) ledgerB -= t.amount;
        if (t.toAccount === b.accountNumber) ledgerB += t.amount;
      }
    }
    assert.equal(finalA, ledgerA, 'Account A balance does not match ledger!');
    assert.equal(finalB, ledgerB, 'Account B balance does not match ledger!');
  });

  test('concurrency: mixed simultaneous deposits and withdrawals preserve exact balance', async () => {
    const u = await signupTestUser('conc_mix');
    await api('/deposit', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: 500 } });

    const ops = [
      ...Array.from({ length: 6 }, () => api('/deposit', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: 100 } })),
      ...Array.from({ length: 6 }, () => api('/withdraw', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: 50 } }))
    ];
    const results = await Promise.all(ops);
    assert.ok(results.every((r) => r.status === 200), 'All mixed deposit/withdraw ops should succeed');

    // 500 + 6*100 - 6*50 = 800
    assert.equal(await getBalance(u.accountNumber), 800);
  });

  test('idempotency: concurrent duplicate requests execute exactly once and payload mismatch returns 409', async () => {
    const u = await signupTestUser('idem');
    const a2 = await signupTestUser('idem_dst');

    const depKey = `dep-${RUN_ID}-${crypto.randomBytes(4).toString('hex')}`;
    const dupDeps = await Promise.all(Array.from({ length: 5 }, () =>
      api('/deposit', {
        method: 'POST',
        token: u.token,
        headers: { 'Idempotency-Key': depKey },
        body: { accountNumber: u.accountNumber, amount: 500, description: 'Idempotent deposit' }
      })
    ));

    assert.ok(dupDeps.every((r) => r.status === 200), 'All idempotent deposit retries should return 200');
    const firstTxnId = dupDeps[0].json.transaction.transactionId;
    assert.ok(dupDeps.every((r) => r.json.transaction.transactionId === firstTxnId), 'All retries must return the same transactionId');
    assert.equal(await getBalance(u.accountNumber), 500, 'Deposit must execute exactly once');

    // Same key with DIFFERENT payload must return 409 Conflict
    const mismatch = await api('/deposit', {
      method: 'POST',
      token: u.token,
      headers: { 'Idempotency-Key': depKey },
      body: { accountNumber: u.accountNumber, amount: 999, description: 'Tampered payload' }
    });
    assert.equal(mismatch.status, 409);

    // Concurrent duplicate transfer with same Idempotency-Key
    const tfKey = `tf-${RUN_ID}-${crypto.randomBytes(4).toString('hex')}`;
    const dupTfs = await Promise.all(Array.from({ length: 4 }, () =>
      api('/transfer/initiate', {
        method: 'POST',
        token: u.token,
        headers: { 'Idempotency-Key': tfKey },
        body: { from: u.accountNumber, to: a2.accountNumber, amount: 200, description: 'Idempotent transfer' }
      })
    ));
    assert.ok(dupTfs.every((r) => r.status === 200));
    assert.equal(await getBalance(u.accountNumber), 300);
    assert.equal(await getBalance(a2.accountNumber), 200);
  });

  test('high-value transfer OTP: concurrent verification executes exactly once', async () => {
    const a = await signupTestUser('otp_a');
    const b = await signupTestUser('otp_b');
    await api('/deposit', { method: 'POST', token: a.token, body: { accountNumber: a.accountNumber, amount: 3000 } });

    const init = await api('/transfer/initiate', {
      method: 'POST',
      token: a.token,
      body: { from: a.accountNumber, to: b.accountNumber, amount: 1200, description: 'High value wire' }
    });
    assert.equal(init.status, 200);
    assert.equal(init.json.otpRequired, true);
    assert.ok(init.json.mockOtp);

    const verifies = await Promise.all([
      api('/transfer/verify', { method: 'POST', token: a.token, body: { otpCode: init.json.mockOtp } }),
      api('/transfer/verify', { method: 'POST', token: a.token, body: { otpCode: init.json.mockOtp } }),
      api('/transfer/verify', { method: 'POST', token: a.token, body: { otpCode: init.json.mockOtp } })
    ]);

    assert.equal(verifies.filter((r) => r.status === 200).length, 1, 'OTP must be usable exactly once');
    assert.equal(verifies.filter((r) => r.status === 400).length, 2);
    assert.equal(await getBalance(a.accountNumber), 1800);
    assert.equal(await getBalance(b.accountNumber), 1200);
  });

  test('concurrency: RD final installment and admin loan approval execute exactly once', async () => {
    const u = await signupTestUser('rd_loan');
    await api('/deposit', { method: 'POST', token: u.token, body: { accountNumber: u.accountNumber, amount: 2000 } });

    // 2-month RD: month 1 paid at creation, month 2 triggers maturity
    const rdRes = await api('/recurring-deposits', {
      method: 'POST',
      token: u.token,
      body: { accountNumber: u.accountNumber, monthlyDeposit: 500, durationMonths: 2, interestRate: 6 }
    });
    assert.equal(rdRes.status, 200);
    const rdId = rdRes.json.recurringDeposit._id;
    const expectedMaturity = rdRes.json.recurringDeposit.estimatedMaturity;

    const rdPays = await Promise.all([
      api(`/recurring-deposits/${rdId}/pay`, { method: 'POST', token: u.token }),
      api(`/recurring-deposits/${rdId}/pay`, { method: 'POST', token: u.token }),
      api(`/recurring-deposits/${rdId}/pay`, { method: 'POST', token: u.token })
    ]);
    assert.equal(rdPays.filter((r) => r.status === 200).length, 1, 'Final RD payment must succeed exactly once');
    // Balance: 2000 - 500 (month 1) - 500 (month 2) + expectedMaturity
    assert.equal(await getBalance(u.accountNumber), Math.round((1000 + expectedMaturity) * 100) / 100);

    // Loan concurrent approval
    const loanRes = await api('/loans', {
      method: 'POST',
      token: u.token,
      body: { amount: 1000, durationMonths: 12, interestRate: 8, purpose: 'Audit test', targetAccount: u.accountNumber }
    });
    assert.equal(loanRes.status, 200);
    const loanId = loanRes.json.loan._id;

    const balBeforeLoan = await getBalance(u.accountNumber);
    const approvals = await Promise.all([
      api(`/admin/loans/${loanId}/review`, { method: 'POST', token: adminToken, body: { action: 'approved', remarks: 'ok' } }),
      api(`/admin/loans/${loanId}/review`, { method: 'POST', token: adminToken, body: { action: 'approved', remarks: 'ok' } }),
      api(`/admin/loans/${loanId}/review`, { method: 'POST', token: adminToken, body: { action: 'approved', remarks: 'ok' } })
    ]);
    assert.equal(approvals.filter((r) => r.status === 200).length, 1, 'Loan must be approved and credited exactly once');
    assert.equal(await getBalance(u.accountNumber), Math.round((balBeforeLoan + 1000) * 100) / 100);
  });

  test('concurrency: scheduled transfer processor executes a due transfer exactly once', async () => {
    const a = await signupTestUser('sched_a');
    const b = await signupTestUser('sched_b');
    await api('/deposit', { method: 'POST', token: a.token, body: { accountNumber: a.accountNumber, amount: 500 } });

    const schedId = db.generateId();
    await db.query(
      `INSERT INTO "scheduledTransfers" ("_id", "userId", "fromAccount", "toAccount", amount, description, "scheduledDate", status)
       VALUES ($1, $2, $3, $4, 200, 'Due test transfer', NOW() - INTERVAL '1 minute', 'pending')`,
      [schedId, a.user._id, a.accountNumber, b.accountNumber]
    );

    await Promise.all([processScheduledTransfers(), processScheduledTransfers()]);

    const row = (await db.query('SELECT status, "transactionId" FROM "scheduledTransfers" WHERE "_id" = $1', [schedId])).rows[0];
    assert.equal(row.status, 'executed');
    assert.ok(row.transactionId);
    assert.equal(await getBalance(a.accountNumber), 300);
    assert.equal(await getBalance(b.accountNumber), 200);
  });

  test('security, DB constraints, account closure, and logout revocation', async () => {
    const u = await signupTestUser('sec');

    // Open a second account and verify closing rules
    const acc2Res = await api('/accounts', { method: 'POST', token: u.token, body: { type: 'Current' } });
    assert.equal(acc2Res.status, 200);
    const acc2 = acc2Res.json.account.accountNumber;
    createdAccountNumbers.push(acc2);

    // Deposit and try to close non-zero account
    await api('/deposit', { method: 'POST', token: u.token, body: { accountNumber: acc2, amount: 50 } });
    const badClose = await api(`/accounts/${acc2}/close`, { method: 'POST', token: u.token });
    assert.equal(badClose.status, 400);

    // Withdraw to 0 and close successfully
    await api('/withdraw', { method: 'POST', token: u.token, body: { accountNumber: acc2, amount: 50 } });
    const goodClose = await api(`/accounts/${acc2}/close`, { method: 'POST', token: u.token });
    assert.equal(goodClose.status, 200);

    // Depositing into closed account must fail
    const depClosed = await api('/deposit', { method: 'POST', token: u.token, body: { accountNumber: acc2, amount: 10 } });
    assert.equal(depClosed.status, 400);

    // DB-level CHECK constraint prevents negative balances directly
    await assert.rejects(
      () => db.query('UPDATE accounts SET balance = -1 WHERE "accountNumber" = $1', [u.accountNumber]),
      (err) => err.code === '23514'
    );

    // DB-level CHECK constraint prevents non-positive transactions directly
    await assert.rejects(
      () => db.query(
        `INSERT INTO transactions ("_id", "transactionId", type, "accountNumber", amount, status)
         VALUES ($1, $2, 'deposit', $3, -5, 'success')`,
        [db.generateId(), 'TXN-BAD-' + RUN_ID, u.accountNumber]
      ),
      (err) => err.code === '23514'
    );

    // Unauthorized and non-admin access blocked
    assert.equal((await api('/me')).status, 401);
    assert.equal((await api('/admin/users', { token: u.token })).status, 403);
    assert.equal((await api('/admin/raw-db', { token: u.token })).status, 403);

    // Admin endpoints redact secrets
    const adminUsers = await api('/admin/users', { token: adminToken });
    assert.equal(adminUsers.status, 200);
    const found = adminUsers.json.find((x) => x._id === u.user._id);
    assert.ok(found);
    assert.equal(found.password, undefined);
    assert.equal(found.passwordPlain, undefined);
    assert.equal(found.token, undefined);

    const rawDb = await api('/admin/raw-db', { token: adminToken });
    assert.equal(rawDb.status, 200);
    for (const userRow of rawDb.json.users) {
      assert.equal(userRow.password, undefined);
      assert.equal(userRow.passwordPlain, undefined);
      assert.equal(userRow.token, undefined);
    }

    // Logout revokes user token immediately
    const logoutRes = await api('/logout', { method: 'POST', token: u.token });
    assert.equal(logoutRes.status, 200);
    assert.equal((await api('/me', { token: u.token })).status, 401);
  });
});

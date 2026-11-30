import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { database, closeDatabase } from '../lib/pay/db';
import { schema } from '../lib/pay/schema';
import { advanceStoreganiseDelivery } from '../lib/storeganise/delivery-workflow';
import { canRecoverStoreganiseDelivery, isFinalStoreganiseState, isTransientStoreganiseError } from '../lib/storeganise/delivery-state';

const sessionId = '11111111-1111-4111-8111-111111111111';
interface Delivery {
  status: string;
  last_error: string | null;
  next_attempt_at: Date;
  lease_until: Date | null;
}

/** Calls the real step, not Workflow start/sleep. All database and HTTP work is
 * intercepted; any query beyond the eligibility read fails the test. */
function fixture(t: TestContext) {
  const values = { DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/unused', STOREGANISE_PAY_ENABLED: 'true' };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  const state = {
    row: { status: 'pending', last_error: null, next_attempt_at: new Date(), lease_until: null } as Delivery | undefined,
    unavailable: false,
    reads: 0,
    requests: 0,
    logs: [] as unknown[][],
    unexpectedQueries: [] as string[],
  };
  const pool = database();
  t.mock.method(pool, 'query', async (sql: string) => {
    if (sql === schema) return { rows: [], rowCount: 0 };
    if (!sql.startsWith('SELECT d.status,d.last_error,d.next_attempt_at,d.lease_until')) {
      state.unexpectedQueries.push(sql);
      throw new Error('A waiting/terminal step must not invoke sync or mutate the database');
    }
    state.reads++;
    if (state.unavailable) throw new Error('Simulated database outage');
    return { rows: state.row ? [structuredClone(state.row)] : [], rowCount: state.row ? 1 : 0 };
  });
  t.mock.method(globalThis, 'fetch', async () => {
    state.requests++;
    throw new Error('No bank, Workflow service or Storeganise request may leave this test');
  });
  t.mock.method(console, 'error', (...args: unknown[]) => { state.logs.push(args); });
  t.after(async () => {
    await closeDatabase();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    assert.equal(state.requests, 0);
    assert.deepEqual(state.unexpectedQueries, []);
  });
  return state;
}

test('delivery helpers distinguish terminal states from recoverable queue states', () => {
  for (const status of ['active', 'invoice_paid', 'sandbox_only']) {
    assert.equal(isFinalStoreganiseState(status), true);
    assert.equal(canRecoverStoreganiseDelivery(status), false);
  }
  for (const status of ['pending', 'sending', 'retry', 'awaiting_reservation', 'awaiting_move_in']) {
    assert.equal(isFinalStoreganiseState(status), false);
    assert.equal(canRecoverStoreganiseDelivery(status), true);
  }
  for (const status of [null, undefined, 'unknown']) assert.equal(canRecoverStoreganiseDelivery(status), false);
});

test('delivery helpers permit read recovery of transient failures but stop permanent mismatches', () => {
  for (const code of [
    'STOREGANISE_INVOICE_PREPARING', 'STOREGANISE_RESERVATION_PENDING', 'STOREGANISE_WRITE_UNCONFIRMED',
    'STOREGANISE_STEP_WRITE_UNCONFIRMED', 'STOREGANISE_BALANCE_NOT_SETTLED', 'STOREGANISE_SYNC_UNAVAILABLE',
    'STOREGANISE_NETWORK_ERROR', 'STOREGANISE_REQUEST_FAILED_429', 'STOREGANISE_REQUEST_FAILED_503',
    'STOREGANISE_INVALID_RESPONSE_201',
  ]) {
    assert.equal(isTransientStoreganiseError(code), true);
    assert.equal(canRecoverStoreganiseDelivery('review', code), true);
  }
  for (const code of [
    'STOREGANISE_IDENTITY_MISMATCH', 'DUPLICATE_STOREGANISE_PAYMENT', 'STOREGANISE_PAYMENT_MISMATCH',
    'INVOICE_CHANGED_AFTER_PAYMENT', 'STOREGANISE_REQUEST_FAILED_401', 'STOREGANISE_REQUEST_FAILED_404', null, undefined,
  ]) {
    assert.equal(isTransientStoreganiseError(code), false);
    assert.equal(canRecoverStoreganiseDelivery('review', code), false);
  }
});

for (const status of ['active', 'invoice_paid', 'sandbox_only']) {
  test(`delivery step stops at ${status} without invoking sync or making requests`, async t => {
    const f = fixture(t); f.row!.status = status;
    const result = await advanceStoreganiseDelivery(sessionId, 0, 0);
    assert.equal(result.finished, true);
    assert.equal(result.status, status);
    assert.equal(result.delayMs, 0);
    assert.equal(f.reads, 1);
    assert.deepEqual(f.logs, []);
  });
}

test('delivery step stops a permanent review without financial writes', async t => {
  const f = fixture(t);
  Object.assign(f.row!, { status: 'review', last_error: 'STOREGANISE_IDENTITY_MISMATCH' });
  const result = await advanceStoreganiseDelivery(sessionId, 0, 0);
  assert.equal(result.finished, true);
  assert.equal(result.status, 'review');
  assert.equal(result.code, 'STOREGANISE_IDENTITY_MISMATCH');
  assert.equal(f.reads, 1);
});

test('delivery step respects the future retry time for a preparing invoice', async t => {
  const f = fixture(t);
  Object.assign(f.row!, { status: 'awaiting_reservation', last_error: 'STOREGANISE_INVOICE_PREPARING',
    next_attempt_at: new Date(Date.now() + 45000) });
  const before = Date.now();
  const result = await advanceStoreganiseDelivery(sessionId, 0, 0);
  assert.equal(result.finished, false);
  assert.ok(result.delayMs >= 40000 && result.delayMs <= 45000);
  assert.ok(result.deadline >= before + 48 * 60 * 60 * 1000);
  assert.equal(f.reads, 1);
});

test('delivery step waits for an active lease even when its retry time has passed', async t => {
  const f = fixture(t);
  Object.assign(f.row!, { status: 'sending', next_attempt_at: new Date(Date.now() - 1000),
    lease_until: new Date(Date.now() + 60000) });
  const result = await advanceStoreganiseDelivery(sessionId, 0, 0);
  assert.equal(result.finished, false);
  assert.ok(result.delayMs >= 55000 && result.delayMs <= 60000);
  assert.equal(f.reads, 1);
});

test('delivery step keeps ambiguous financial-write review waiting for a read retry', async t => {
  const f = fixture(t);
  Object.assign(f.row!, { status: 'review', last_error: 'STOREGANISE_WRITE_UNCONFIRMED',
    next_attempt_at: new Date(Date.now() + 300000) });
  const result = await advanceStoreganiseDelivery(sessionId, 0, 0);
  assert.equal(result.finished, false);
  assert.ok(result.delayMs >= 295000 && result.delayMs <= 300000);
  assert.equal(f.reads, 1);
});

test('delivery step schedules recovery after a database outage instead of exhausting short SDK retries', async t => {
  const f = fixture(t); f.unavailable = true;
  const result = await advanceStoreganiseDelivery(sessionId, 0, 0);
  assert.equal(result.finished, false);
  assert.equal(result.code, 'RECOVERY_STEP_UNAVAILABLE');
  assert.equal(result.delayMs, 60000);
  assert.equal(f.reads, 1);
});

test('delivery step stops at its deadline without database or external work', async t => {
  const f = fixture(t);
  const result = await advanceStoreganiseDelivery(sessionId, Date.now() - 1000, 0);
  assert.equal(result.finished, true);
  assert.equal(result.code, 'RECOVERY_DEADLINE_REACHED');
  assert.equal(f.reads, 0);
});

test('delivery step waits when integration is disabled without reading or writing records', async t => {
  const f = fixture(t); process.env.STOREGANISE_PAY_ENABLED = 'false';
  const result = await advanceStoreganiseDelivery(sessionId, 0, 0);
  assert.equal(result.finished, false);
  assert.equal(result.code, 'STOREGANISE_PAY_DISABLED');
  assert.equal(result.delayMs, 300000);
  assert.equal(f.reads, 0);
});

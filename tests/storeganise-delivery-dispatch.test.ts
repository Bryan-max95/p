import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { NextRequest } from 'next/server';
import { database, closeDatabase } from '../lib/pay/db';
import { ensureStoreganiseRecovery, type StoreganiseRecoveryStarter } from '../lib/storeganise/delivery-dispatch';
import { GET, POST } from '../app/api/internal/storeganise-worker/route';

const sessionId = '11ef3b3c-d740-4c81-aad0-0fa520de063e';
const runId = 'wrun_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const retrySecret = 'test-retry-secret-not-real'.padEnd(40, 'x');

function fixture(t: TestContext) {
  const env = { DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/unused', STOREGANISE_API_KEY: 'test-api-key-not-real',
    VERCEL_DEPLOYMENT_ID: 'dpl_test', CRON_SECRET: '', PAY_RETRY_SECRET: retrySecret };
  const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const state = { delivery: { status: 'pending', last_error: null as string | null, gateway_transaction_id: 'test-approved-reference' },
    missing: false, queries: 0, starts: 0, sql: '', logs: [] as unknown[], calls: [] as Array<{
      args: [string]; options: { experimental_hook: { token: string } };
    }> };
  t.mock.method(console, 'error', (...parts: unknown[]) => { state.logs.push(parts); });
  t.mock.method(database(), 'query', async (sql: string, values?: unknown[]) => {
    if (sql.trim().startsWith('CREATE TABLE')) return { rows: [], rowCount: 0 };
    state.queries++; state.sql = sql;
    assert.deepEqual(values, [sessionId]);
    return { rows: state.missing ? [] : [structuredClone(state.delivery)], rowCount: state.missing ? 0 : 1 };
  });
  const starter: StoreganiseRecoveryStarter = async (_workflow, args, options) => {
    state.starts++; state.calls.push({ args, options }); return { runId };
  };
  t.after(async () => {
    t.mock.restoreAll(); await closeDatabase();
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  return { state, starter };
}

test('local recovery skips the database and remote starter', async t => {
  const f = fixture(t); delete process.env.VERCEL_DEPLOYMENT_ID;
  assert.deepEqual(await ensureStoreganiseRecovery(sessionId, f.starter), { status: 'local' });
  assert.equal(f.state.queries, 0); assert.equal(f.state.starts, 0);
});

test('durable start uses one opaque keyed token, with only the session UUID as workflow input', async t => {
  const f = fixture(t);
  assert.deepEqual(await ensureStoreganiseRecovery(sessionId, f.starter), { status: 'started', runId });
  assert.match(f.state.sql, /s\.status='succeeded'/);
  assert.match(f.state.sql, /s\.is_demo=false/);
  assert.match(f.state.sql, /s\.checkout_source='storeganise'/);
  assert.match(f.state.sql, /s\.gateway_transaction_id=d\.transaction_id/);
  assert.deepEqual(f.state.calls[0].args, [sessionId]);
  const token = f.state.calls[0].options.experimental_hook.token;
  assert.match(token, /^pay-sg-v1:[a-f0-9]{64}$/);
  assert.equal(token.includes(sessionId), false);
  assert.equal(token.includes(f.state.delivery.gateway_transaction_id), false);
  assert.deepEqual(Object.keys(f.state.calls[0].options), ['experimental_hook']);
  assert.deepEqual(Object.keys(f.state.calls[0].options.experimental_hook), ['token']);
});

test('the start token is stable for a payment and changes for another approved transaction', async t => {
  const f = fixture(t);
  await ensureStoreganiseRecovery(sessionId, f.starter);
  await ensureStoreganiseRecovery(sessionId, f.starter);
  assert.equal(f.state.calls[0].options.experimental_hook.token, f.state.calls[1].options.experimental_hook.token);
  f.state.delivery.gateway_transaction_id = 'another-test-reference';
  await ensureStoreganiseRecovery(sessionId, f.starter);
  assert.notEqual(f.state.calls[0].options.experimental_hook.token, f.state.calls[2].options.experimental_hook.token);
});

test('actual Vercel regional run IDs produced by the installed SDK are accepted', async t => {
  fixture(t);
  const rootRequire = createRequire(path.join(process.cwd(), 'package.json'));
  const workflowRequire = createRequire(rootRequire.resolve('workflow/api'));
  const coreRequire = createRequire(workflowRequire.resolve('@workflow/core/runtime/start'));
  const world = await import(pathToFileURL(coreRequire.resolve('@workflow/world-vercel')).href);
  const regionalId = 'wrun_' + world.createRunId({ region: 'iad1' });
  // The region is encoded inside the 26-character ULID, never a suffix.
  assert.match(regionalId, /^wrun_[4-7][0-9A-HJKMNP-TV-Z]{25}$/);
  assert.deepEqual(await ensureStoreganiseRecovery(sessionId, async () => ({ runId: regionalId })),
    { status: 'started', runId: regionalId });
  delete process.env.VERCEL_DEPLOYMENT_ID;
  assert.equal((await GET(request('GET', '?runId=' + regionalId))).status, 503, 'A regional ID passes request validation');
});

test('a duplicate hook start returns its existing owner without starting another run', async t => {
  const f = fixture(t);
  const { HookConflictError } = await import('workflow/errors');
  const starter: StoreganiseRecoveryStarter = async (_workflow, _args, options) => {
    f.state.starts++;
    throw new HookConflictError(options.experimental_hook.token, runId, { kind: 'start' });
  };
  assert.deepEqual(await ensureStoreganiseRecovery(sessionId, starter), { status: 'existing', runId });
  assert.equal(f.state.starts, 1); assert.equal(f.state.logs.length, 0);
});

test('completed and permanent-review deliveries do not start new durable runs', async t => {
  const f = fixture(t);
  for (const status of ['active', 'invoice_paid', 'sandbox_only', 'review']) {
    f.state.delivery.status = status; f.state.delivery.last_error = 'STOREGANISE_IDENTITY_MISMATCH';
    assert.deepEqual(await ensureStoreganiseRecovery(sessionId, f.starter), { status: 'skipped' });
  }
  assert.equal(f.state.starts, 0);
});

test('ambiguous prior delivery can start read-back recovery without retrying a bank operation', async t => {
  const f = fixture(t); f.state.delivery.status = 'review'; f.state.delivery.last_error = 'STOREGANISE_WRITE_UNCONFIRMED';
  assert.equal((await ensureStoreganiseRecovery(sessionId, f.starter)).status, 'started');
  assert.equal(f.state.starts, 1);
});

test('missing or invalid sessions cannot enqueue a workflow', async t => {
  const f = fixture(t);
  assert.deepEqual(await ensureStoreganiseRecovery('invalid', f.starter), { status: 'skipped' });
  assert.equal(f.state.queries, 0);
  f.state.missing = true;
  assert.deepEqual(await ensureStoreganiseRecovery(sessionId, f.starter), { status: 'skipped' });
  assert.equal(f.state.starts, 0);
});

test('SDK failures expose only a fixed error and never log a hook token, URL or bank reference', async t => {
  const f = fixture(t);
  const starter: StoreganiseRecoveryStarter = async (_workflow, _args, options) => {
    throw new Error('https://private.invalid/?token=' + options.experimental_hook.token + f.state.delivery.gateway_transaction_id);
  };
  await assert.rejects(ensureStoreganiseRecovery(sessionId, starter), /^Error: STOREGANISE_DURABLE_START_UNAVAILABLE$/);
  const logs = JSON.stringify(f.state.logs);
  assert.equal(logs.includes('https://'), false); assert.equal(logs.includes('pay-sg-v1:'), false);
  assert.equal(logs.includes(f.state.delivery.gateway_transaction_id), false);
});

test('a missing signing key stops before the remote start', async t => {
  const f = fixture(t); delete process.env.STOREGANISE_API_KEY;
  await assert.rejects(ensureStoreganiseRecovery(sessionId, f.starter), /STOREGANISE_DURABLE_START_UNAVAILABLE/);
  assert.equal(f.state.starts, 0);
});

const request = (method: string, suffix = '', body?: string, secret = retrySecret) => new NextRequest(
  'https://pay.example.test/api/internal/storeganise-worker' + suffix,
  { method, headers: { Authorization: 'Bearer ' + secret }, ...(body === undefined ? {} : { body }) },
);

test('worker inspection and probing require a strong internal secret', async t => {
  const f = fixture(t);
  for (const handler of [GET, POST]) {
    const response = await handler(request(handler === GET ? 'GET' : 'POST', '', undefined, 'wrong'));
    assert.equal(response.status, 401); assert.equal(response.headers.get('Cache-Control'), 'no-store');
  }
  process.env.PAY_RETRY_SECRET = 'short';
  assert.equal((await GET(request('GET', '', undefined, 'short'))).status, 401);
  assert.equal(f.state.queries, 0); assert.equal(f.state.starts, 0);
});

test('worker configuration check is authenticated and touches no payment data', async t => {
  const f = fixture(t);
  const response = await GET(request('GET'));
  assert.deepEqual(await response.json(), { configured: true });
  delete process.env.VERCEL_DEPLOYMENT_ID;
  assert.deepEqual(await (await GET(request('GET'))).json(), { configured: false });
  assert.equal(f.state.queries, 0);
});

test('worker status rejects malformed or repeated run IDs before loading the SDK', async t => {
  const f = fixture(t);
  for (const suffix of ['?runId=private-token', '?runId=' + runId + '&runId=' + runId]) {
    assert.equal((await GET(request('GET', suffix))).status, 400);
  }
  assert.equal(f.state.queries, 0);
});

test('probe accepts no payment command, customer data, oversized body or invalid JSON', async t => {
  const f = fixture(t);
  for (const body of ['{', 'null', '[]', '{"operation":"run"}', '{"operation":"probe","sessionId":"private"}']) {
    assert.equal((await POST(request('POST', '', body))).status, 400);
  }
  assert.equal((await POST(request('POST', '', 'x'.repeat(1025)))).status, 413);
  assert.equal(f.state.queries, 0);
});

test('a local runtime cannot start or inspect a remote probe', async t => {
  const f = fixture(t); delete process.env.VERCEL_DEPLOYMENT_ID;
  for (const body of [undefined, '{}', '{"operation":"probe"}']) assert.equal((await POST(request('POST', '', body))).status, 503);
  assert.equal((await GET(request('GET', '?runId=' + runId))).status, 503);
  assert.equal(f.state.queries, 0);
});

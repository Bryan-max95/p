import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { database, closeDatabase } from '../lib/pay/db';
import type { SessionRow } from '../lib/pay/types';
import { syncStoreganiseSession } from '../lib/storeganise/sync';

const owner = '100000000000000000000001', jobId = '200000000000000000000001';
const siteId = '300000000000000000000001', provisionalUnitId = '400000000000000000000001';
const assignedUnitId = '400000000000000000000002', typeId = '500000000000000000000001';
const rentalId = '600000000000000000000001', invoiceId = '700000000000000000000001';
const origin = 'https://new-booking-fixture.storeganise.com';
const transactionId = 'production-fixture-approved';

/** Isolated production-flow fixture. Every database and network call is mocked. */
function fixture(t: TestContext) {
  const env = { DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/unused', STOREGANISE_PAY_ENABLED: 'true',
    STOREGANISE_API_URL: origin + '/api/v1/admin', STOREGANISE_API_KEY: 'unit-test',
    CYBERSOURCE_ENVIRONMENT: 'production', STOREGANISE_COMPLETE_PAID_INVOICE_STEP: 'true',
    STOREGANISE_CARD_PAYMENT_METHOD: 'card' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const session: SessionRow = { id: '11111111-1111-4111-8111-111111111111', event_id: 'new-booking-test',
    launch_hash: 'unused', customer_id: owner, order_id: jobId, unit_id: provisionalUnitId,
    client_name: 'Synthetic fixture', unit_name: 'A1', concept: 'Synthetic reservation',
    currency: 'HNL', amount: '5381.44', reference_usd_amount: '199.00', usd_hnl_rate: '27.042400',
    fx_rate_date: '2026-11-30', fx_indicator_id: 620, environment: 'production', is_demo: false,
    bill_to: { firstName: 'Synthetic', lastName: 'Only', email: 'test@example.test', address1: 'Test',
      locality: 'Test', country: 'HN', postalCode: '34101' },
    checkout_source: 'storeganise', status: 'succeeded', gateway_transaction_id: transactionId,
    gateway_status: 'AUTHORIZED', paid_at: new Date(), portal_status: 'disabled', storeganise_status: 'pending',
    created_at: new Date(), expires_at: new Date(Date.now() + 1800000),
    storeganise_context: { kind: 'reservation', apiOrigin: origin, customerId: owner, siteId, jobId,
      unitId: provisionalUnitId, unitTypeId: typeId, selectedUnitId: provisionalUnitId,
      reservationAuthentication: 'profile-bridge' } };
  const steps = [
    { id: 'submit', type: 'await_submitOrder', state: 'ready', result: {} },
    { id: 'invoice', type: 'createInvoice', state: 'pending', result: { invoiceId } },
    { id: 'occupy', type: 'await_confirmMovedIn', state: 'pending', result: {} },
  ];
  const state = { lease: '', deliveryStatus: 'pending', attemptCount: 0, paymentStarted: false,
    jobOwner: owner, invoiceOwner: owner, rentalOwner: owner, unitOwner: owner,
    jobSite: siteId, invoiceSite: siteId, rentalSite: siteId, unitSite: siteId,
    jobType: typeId, unitType: typeId, jobState: 'ready', orderState: 'notSubmitted',
    unitId: provisionalUnitId as string | undefined, postSubmitUnitId: provisionalUnitId, unitState: 'reserved',
    invoiceExists: false, invoiceRentalId: rentalId as string | null, invoiceState: 'sent', balance: 199, total: 199,
    paymentTimeout: false, stepTimeout: false,
    payments: [] as Array<{ id: string; type: string; method: string; amount: number; notes: string; deleted?: boolean }> };
  const operations = new Set<string>();
  const writes: Array<{ path: string; method: string; body: Record<string, unknown> }> = [];
  const requests: Array<{ path: string; method: string }> = [];
  const runQuery = async (sql: string, values: unknown[] = []) => {
    const text = sql.trim().replace(/\s+/g, ' '); let rows: unknown[] = [];
    if (text.startsWith('SELECT * FROM pay_sessions WHERE id=')) rows = [session];
    else if (text.startsWith('UPDATE storeganise_deliveries d SET lease_token=')) {
      if (session.status === 'succeeded' && session.gateway_transaction_id && !state.lease &&
          !['active','invoice_paid','sandbox_only'].includes(state.deliveryStatus)) {
        state.lease = String(values[1]); state.attemptCount++;
        rows = [{ session_id: session.id, transaction_id: session.gateway_transaction_id,
          attempt_count: state.attemptCount, payment_write_started: state.paymentStarted, lease_token: state.lease }];
      }
    } else if (text.startsWith('UPDATE storeganise_deliveries SET status=')) {
      if (state.lease === values[1]) { state.lease = ''; state.deliveryStatus = String(values[2]); rows = [{ session_id: session.id }]; }
    } else if (text.startsWith('UPDATE pay_sessions SET storeganise_status=$2')) {
      session.storeganise_status = String(values[1]); session.storeganise_error = values[2] as string | null;
      if (values[3]) session.storeganise_payment_id = String(values[3]);
    } else if (text.startsWith('UPDATE storeganise_deliveries SET payment_write_started=true')) {
      if (!state.paymentStarted && values[1] === state.lease) { state.paymentStarted = true; rows = [{ session_id: session.id }]; }
    } else if (text.startsWith('INSERT INTO storeganise_step_operations')) {
      if (!operations.has(String(values[2]))) { operations.add(String(values[2])); rows = [{ step_id: values[2] }]; }
    } else if (text.startsWith('UPDATE storeganise_step_operations')) { /* Durable acknowledgement. */ }
    else if (text.startsWith('UPDATE pay_sessions SET invoice_id=')) {
      Object.assign(session, { invoice_id: values[1], unit_id: values[2], unit_name: values[3],
        storeganise_context: JSON.parse(String(values[4])) }); rows = [session];
    } else if (text.startsWith('SELECT id FROM pay_sessions WHERE invoice_id=')) rows = [];
    else if (text.startsWith('INSERT INTO pay_audit_events')) { /* Safe operator-independent transition audit. */ }
    else if (!['BEGIN','COMMIT','ROLLBACK'].includes(text) && !text.includes('pg_advisory_xact_lock') && !text.includes('CREATE TABLE IF NOT EXISTS')) {
      throw new Error(`Unhandled fixture query: ${text}`);
    }
    return { rows: structuredClone(rows), rowCount: rows.length };
  };
  const pool = database(); t.mock.method(pool, 'query', runQuery);
  t.mock.method(pool, 'connect', async () => ({ query: runQuery, release() {} }));
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(input)); assert.equal(target.origin, origin, 'Bank and other services must never be contacted');
    const path = target.pathname.replace('/api/v1/admin', ''), method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    requests.push({ path, method });
    if (method !== 'GET' && !path.endsWith('/previewInvoice')) writes.push({ path, method, body });
    if (path === `/jobs/${jobId}` && method === 'GET') return Response.json({ id: jobId, ownerId: state.jobOwner,
      type: 'unit_moveIn', state: state.jobState, steps, result: { siteId: state.jobSite, unitId: state.unitId,
        unitTypeId: state.jobType, orderState: state.orderState,
        ...(state.invoiceExists ? { invoiceId, unitRentalId: state.invoiceRentalId ?? undefined } : {}) } });
    if (path === `/jobs/${jobId}/operations/previewInvoice`) return Response.json({ total: state.total });
    if (path.startsWith(`/jobs/${jobId}/steps/`) && method === 'PUT') {
      const step = steps.find(item => item.id === path.split('/').at(-1));
      assert.ok(step); assert.equal(step.state, 'ready'); assert.deepEqual(body, { state: 'completed' });
      step.state = 'completed';
      if (step.id === 'submit') {
        state.orderState = 'submitted'; state.unitId = state.postSubmitUnitId; state.invoiceExists = true;
        steps[1].state = 'completed'; steps[2].state = 'ready';
      } else if (step.id === 'occupy') { state.unitState = 'occupied'; state.jobState = 'completed'; }
      if (state.stepTimeout) { state.stepTimeout = false; throw new Error('Simulated lost step response'); }
      return Response.json({});
    }
    if (path === `/invoices/${invoiceId}/payments` && method === 'POST') {
      assert.equal(state.invoiceExists, true); assert.ok(['sent','overdue','failed'].includes(state.invoiceState));
      assert.equal(state.balance, 199); assert.equal(body.amount, 199); assert.equal(body.type, 'manual'); assert.equal(body.method, 'card');
      assert.equal(state.payments.length, 0, 'No second financial record may be submitted');
      state.payments.push({ ...body, id: 'sg-fixture-payment' }); state.balance = 0;
      if (state.paymentTimeout) { state.paymentTimeout = false; throw new Error('Simulated lost payment response'); }
      return Response.json({});
    }
    if (path === `/invoices/${invoiceId}` && method === 'PUT') {
      assert.deepEqual(body, { state: 'paid' }); assert.equal(state.balance, 0); state.invoiceState = 'paid'; return Response.json({});
    }
    if (path === `/invoices/${invoiceId}` && method === 'GET') {
      assert.equal(state.invoiceExists, true);
      return Response.json({ id: invoiceId, sid: 'syntheticinvoice', owner: { id: state.invoiceOwner }, unitRentalId: state.invoiceRentalId,
        siteId: state.invoiceSite, currency: 'USD', state: state.invoiceState, balance: state.balance, total: state.total, payments: state.payments });
    }
    if (path === `/unit-rentals/${rentalId}`) return Response.json({ id: rentalId, ownerId: state.rentalOwner,
      unitId: state.unitId, siteId: state.rentalSite, state: 'reserved', moveInJobId: jobId });
    if ([`/units/${provisionalUnitId}`, `/units/${assignedUnitId}`].includes(path)) {
      const id = path.split('/').at(-1), assigned = id === state.unitId;
      return Response.json({ id, name: id === assignedUnitId ? 'B2' : 'A1', siteId: state.unitSite,
        unitTypeId: state.unitType, typeId: state.unitType, state: assigned ? state.unitState : 'available',
        ...(assigned ? { ownerId: state.unitOwner, rentalId } : {}) });
    }
    throw new Error(`Unexpected fixture request: ${method} ${path}`);
  });
  t.after(async () => { await closeDatabase(); for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const readyInvoice = () => { state.invoiceExists = true; state.orderState = 'submitted'; steps[0].state = 'completed'; steps[1].state = 'completed'; steps[2].state = 'ready'; };
  const existingPayment = () => ({ id: 'existing-payment', type: 'manual', method: 'card', amount: 199,
    notes: `Pay/CyberSource [production:${transactionId}]\nExisting approved sale` });
  const sync = () => syncStoreganiseSession(session.id);
  return { session, state, steps, writes, requests, readyInvoice, existingPayment, sync };
}

test('new booking waits for a draft invoice, then registers payment and activates once when sent', async t => {
  const f = fixture(t); f.state.invoiceState = 'draft';
  await f.sync();
  assert.equal(f.session.storeganise_status, 'awaiting_reservation');
  assert.equal(f.state.payments.length, 0); assert.equal(f.state.paymentStarted, false);
  f.state.invoiceState = 'sent'; await f.sync();
  assert.equal(f.session.storeganise_status, 'active'); assert.equal(f.state.invoiceState, 'paid');
  assert.equal(f.state.unitState, 'occupied'); assert.equal(f.state.payments.length, 1);
  assert.equal(f.writes.filter(write => write.path.endsWith('/submit')).length, 1);
  await f.sync(); assert.equal(f.state.payments.length, 1);
});

test('a zero-total draft without its rental or assigned unit waits before binding and later completes', async t => {
  const f = fixture(t); f.readyInvoice();
  Object.assign(f.state, { invoiceState: 'draft', total: 0, balance: 0, invoiceRentalId: null, unitId: undefined });
  await f.sync();
  assert.equal(f.session.storeganise_status, 'awaiting_reservation');
  assert.equal(f.state.payments.length, 0); assert.equal(f.state.paymentStarted, false);
  assert.equal(f.requests.some(request => request.path.startsWith('/unit-rentals/')), false);
  Object.assign(f.state, { invoiceState: 'sent', total: 199, balance: 199, invoiceRentalId: rentalId, unitId: assignedUnitId });
  await f.sync();
  assert.equal(f.session.storeganise_status, 'active'); assert.equal(f.session.unit_id, assignedUnitId);
  assert.equal(f.state.invoiceState, 'paid'); assert.equal(f.state.payments.length, 1);
});

test('a pending invoice with a provisional total is not treated as a permanent amount change', async t => {
  const f = fixture(t); f.readyInvoice();
  Object.assign(f.state, { invoiceState: 'pending', total: 200, balance: 200 });
  await f.sync();
  assert.equal(f.session.storeganise_status, 'awaiting_reservation');
  assert.equal(f.state.payments.length, 0); assert.equal(f.state.paymentStarted, false);
  Object.assign(f.state, { invoiceState: 'sent', total: 199, balance: 199 });
  await f.sync();
  assert.equal(f.session.storeganise_status, 'active'); assert.equal(f.state.payments.length, 1);
});

test('new booking binds the final assignment of the same verified job instead of its preliminary unit', async t => {
  const f = fixture(t); f.state.postSubmitUnitId = assignedUnitId;
  await f.sync();
  assert.equal(f.session.storeganise_status, 'active'); assert.equal(f.session.unit_id, assignedUnitId);
  assert.equal(f.session.storeganise_context?.unitId, assignedUnitId);
  assert.equal(f.session.storeganise_context?.invoiceId, invoiceId);
  assert.equal(f.state.payments.length, 1); assert.equal(f.state.invoiceState, 'paid');
  assert.equal(f.state.unitState, 'occupied');
  await f.sync(); assert.equal(f.state.payments.length, 1);
});

test('an invoice with another collection pending is left alone until that state clears', async t => {
  const f = fixture(t); f.state.invoiceState = 'pending';
  await f.sync();
  assert.equal(f.session.storeganise_status, 'awaiting_reservation');
  assert.equal(f.state.payments.length, 0); assert.equal(f.state.paymentStarted, false);
  f.state.invoiceState = 'sent'; await f.sync();
  assert.equal(f.session.storeganise_status, 'active'); assert.equal(f.state.payments.length, 1);
});

test('a failed native collection can be replaced by the existing approved external payment once', async t => {
  const f = fixture(t); f.state.invoiceState = 'failed';
  await f.sync();
  assert.equal(f.session.storeganise_status, 'active'); assert.equal(f.state.invoiceState, 'paid');
  assert.equal(f.state.payments.length, 1);
  assert.equal(f.writes.filter(write => write.path.endsWith('/payments')).length, 1);
});

test('a fixed invoice binding cannot follow a different assignment', async t => {
  const f = fixture(t); f.readyInvoice(); f.state.unitId = assignedUnitId;
  f.session.invoice_id = invoiceId;
  Object.assign(f.session.storeganise_context!, { kind: 'invoice', invoiceId, rentalId, unitId: provisionalUnitId });
  await f.sync();
  assert.equal(f.session.storeganise_status, 'review'); assert.equal(f.state.payments.length, 0);
  assert.equal(f.writes.filter(write => write.path.endsWith('/payments')).length, 0);
});

test('a reservation without a verified stored handoff cannot silently follow reassignment', async t => {
  const f = fixture(t); f.state.postSubmitUnitId = assignedUnitId;
  delete f.session.storeganise_context!.reservationAuthentication;
  await f.sync();
  assert.equal(f.session.storeganise_status, 'review'); assert.equal(f.state.payments.length, 0);
  assert.equal(f.writes.filter(write => write.path.endsWith('/payments')).length, 0);
});

for (const fault of ['job-owner','invoice-owner','rental-owner','unit-owner','site','type','unit-type','amount'] as const) {
  test(`new booking never applies a payment after a real ${fault} mismatch`, async t => {
    const f = fixture(t); f.readyInvoice();
    if (fault === 'job-owner') f.state.jobOwner = '100000000000000000000002';
    if (fault === 'invoice-owner') f.state.invoiceOwner = '100000000000000000000002';
    if (fault === 'rental-owner') f.state.rentalOwner = '100000000000000000000002';
    if (fault === 'unit-owner') f.state.unitOwner = '100000000000000000000002';
    if (fault === 'site') f.state.invoiceSite = '300000000000000000000002';
    if (fault === 'type') f.state.jobType = '500000000000000000000002';
    if (fault === 'unit-type') f.state.unitType = '500000000000000000000002';
    if (fault === 'amount') { f.state.total = 200; f.state.balance = 200; }
    await f.sync();
    assert.equal(f.session.storeganise_status, 'review'); assert.equal(f.state.payments.length, 0);
    assert.equal(f.writes.filter(write => write.path.endsWith('/payments')).length, 0);
    assert.equal(f.state.unitState, 'reserved');
  });
}

test('lost payment response is read back and finalized without a second payment submission', async t => {
  const f = fixture(t); f.state.paymentTimeout = true;
  await f.sync(); assert.equal(f.state.payments.length, 1);
  await f.sync();
  assert.equal(f.session.storeganise_status, 'active'); assert.equal(f.state.invoiceState, 'paid');
  assert.equal(f.state.payments.length, 1);
  assert.equal(f.writes.filter(write => write.path.endsWith('/payments')).length, 1);
});

test('a lost submit response resumes the observed job without replaying confirmation', async t => {
  const f = fixture(t); f.state.stepTimeout = true; f.state.postSubmitUnitId = assignedUnitId;
  await f.sync(); await f.sync();
  assert.equal(f.session.storeganise_status, 'active'); assert.equal(f.session.unit_id, assignedUnitId);
  assert.equal(f.writes.filter(write => write.path.endsWith('/submit')).length, 1);
  assert.equal(f.writes.filter(write => write.path.endsWith('/payments')).length, 1);
});

test('a paid invoice with the same transaction can recover a reservation binding without registering again', async t => {
  const f = fixture(t); f.readyInvoice(); f.state.invoiceState = 'paid'; f.state.balance = 0;
  f.state.payments.push(f.existingPayment()); f.state.paymentStarted = true;
  await f.sync();
  assert.equal(f.session.storeganise_status, 'active'); assert.equal(f.session.invoice_id, invoiceId);
  assert.equal(f.state.payments.length, 1);
  assert.equal(f.writes.filter(write => write.path.endsWith('/payments')).length, 0);
});

test('a different paid transaction cannot be claimed by this reservation', async t => {
  const f = fixture(t); f.readyInvoice(); f.state.invoiceState = 'paid'; f.state.balance = 0;
  f.state.payments.push({ ...f.existingPayment(), notes: 'Unrelated external payment' });
  await f.sync();
  assert.equal(f.session.storeganise_status, 'review');
  assert.equal(f.writes.filter(write => write.path.endsWith('/payments')).length, 0);
  assert.equal(f.state.unitState, 'reserved');
});

test('duplicate markers for the approved transaction require review instead of enabling the unit', async t => {
  const f = fixture(t); f.readyInvoice(); f.state.invoiceState = 'paid'; f.state.balance = 0;
  f.state.payments.push(f.existingPayment(), { ...f.existingPayment(), id: 'duplicate-payment' });
  await f.sync();
  assert.equal(f.session.storeganise_status, 'review'); assert.equal(f.state.unitState, 'reserved');
  assert.equal(f.writes.filter(write => write.path.endsWith('/payments')).length, 0);
});

test('unknown workflow steps remain with Storeganise even after the payment is recorded', async t => {
  const f = fixture(t); f.steps[2].type = 'identity_verify';
  await f.sync();
  assert.equal(f.session.storeganise_status, 'awaiting_move_in'); assert.equal(f.state.invoiceState, 'paid');
  assert.equal(f.state.payments.length, 1); assert.equal(f.steps[2].state, 'ready');
  assert.equal(f.writes.some(write => write.path.endsWith('/occupy')), false);
});

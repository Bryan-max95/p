import { randomUUID, timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
const runIdPattern = /^wrun_[0-9A-HJKMNP-TV-Z]{26}$/i;
function authorized(req: NextRequest) {
  const supplied = Buffer.from(req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '');
  return [process.env.CRON_SECRET, process.env.PAY_RETRY_SECRET].some(value => {
    const secret = Buffer.from(value ?? '');
    return secret.length >= 32 && secret.length === supplied.length && timingSafeEqual(secret, supplied);
  });
}
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers });

/** Operator-only verification of durable infrastructure. This endpoint never
 * reads payments, executes a delivery, or contacts a payment provider. */
export async function GET(req: NextRequest) {
  if (!authorized(req)) return json({ error: 'UNAUTHORIZED' }, 401);
  const ids = req.nextUrl.searchParams.getAll('runId');
  if (!ids.length) return json({ configured: Boolean(process.env.VERCEL_DEPLOYMENT_ID) });
  if (ids.length !== 1 || !runIdPattern.test(ids[0])) return json({ error: 'INVALID_WORKFLOW_RUN_ID' }, 400);
  if (!process.env.VERCEL_DEPLOYMENT_ID) return json({ error: 'DURABLE_WORKER_NOT_CONFIGURED' }, 503);
  try {
    const { getRun } = await import('workflow/api');
    const run = getRun(ids[0]);
    if (!await run.exists) return json({ error: 'WORKFLOW_RUN_NOT_FOUND' }, 404);
    const status = await run.status;
    return json({ runId: ids[0], status, ...(status === 'completed' ? { result: await run.returnValue } : {}) });
  } catch {
    console.error('[PAY_STOREGANISE_WORKER_PROBE]', { code: 'PROBE_STATUS_UNAVAILABLE' });
    return json({ error: 'WORKFLOW_STATUS_UNAVAILABLE' }, 503);
  }
}

export async function POST(req: NextRequest) {
  if (!authorized(req)) return json({ error: 'UNAUTHORIZED' }, 401);
  let input: unknown;
  try {
    const raw = await req.text();
    if (Buffer.byteLength(raw, 'utf8') > 1024) return json({ error: 'REQUEST_TOO_LARGE' }, 413);
    input = raw.trim() ? JSON.parse(raw) : {};
  } catch { return json({ error: 'INVALID_PROBE_REQUEST' }, 400); }
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => key !== 'operation') ||
      ('operation' in input && input.operation !== 'probe')) return json({ error: 'INVALID_PROBE_REQUEST' }, 400);
  if (!process.env.VERCEL_DEPLOYMENT_ID) return json({ error: 'DURABLE_WORKER_NOT_CONFIGURED' }, 503);
  try {
    const [{ start }, { probeStoreganiseWorker }] = await Promise.all([
      import('workflow/api'), import('@/lib/storeganise/delivery-workflow'),
    ]);
    // Exercise the same atomic admission used by payment recovery, rather
    // than reporting healthy when only ordinary workflow starts are enabled.
    const run = await start(probeStoreganiseWorker, [], { experimental_hook: { token: `pay-sg-probe:${randomUUID()}` } });
    if (!runIdPattern.test(run.runId)) throw new Error('INVALID_PROBE_RUN');
    return json({ runId: run.runId, status: 'queued' }, 202);
  } catch (error) {
    console.error('[PAY_STOREGANISE_WORKER_PROBE]', { code: 'PROBE_START_UNAVAILABLE' });
    const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' &&
      /^[A-Z0-9_]{1,100}$/.test(error.code) ? error.code : undefined;
    return json({ error: 'WORKFLOW_PROBE_UNAVAILABLE', ...(code ? { code } : {}) }, 503);
  }
}

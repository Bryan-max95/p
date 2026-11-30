import { createHmac } from 'node:crypto';
import { query } from '../pay/db';
import { canRecoverStoreganiseDelivery } from './delivery-state';
import { deliverStoreganisePayment } from './delivery-workflow';

const sessionIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const runIdPattern = /^wrun_[0-9A-HJKMNP-TV-Z]{26}$/i;

export type StoreganiseRecoveryStarter = (
  workflow: typeof deliverStoreganisePayment,
  args: [string],
  options: { experimental_hook: { token: string } },
) => Promise<{ runId: string }>;

export interface StoreganiseRecoveryStart {
  status: 'local' | 'skipped' | 'started' | 'existing';
  runId?: string;
}

/** Starting a durable run never charges a card. The existing delivery row and
 * worker still decide whether any Storeganise write is allowed. A keyed start
 * hook makes uncertain/duplicate requests converge on the same active run. */
export async function ensureStoreganiseRecovery(
  sessionId: string, starter?: StoreganiseRecoveryStarter,
): Promise<StoreganiseRecoveryStart> {
  // Local tests and development use the immediate worker without a remote run.
  // Check this before accessing Pay's database or loading the Workflow API.
  if (!process.env.VERCEL_DEPLOYMENT_ID) return { status: 'local' };
  if (!sessionIdPattern.test(sessionId)) return { status: 'skipped' };

  const result = await query<{
    status: string; last_error: string | null; gateway_transaction_id: string;
  }>(`SELECT d.status,d.last_error,s.gateway_transaction_id
    FROM storeganise_deliveries d JOIN pay_sessions s ON s.id=d.session_id
    WHERE d.session_id=$1 AND s.status='succeeded' AND s.is_demo=false
      AND s.checkout_source='storeganise' AND s.storeganise_context IS NOT NULL
      AND s.gateway_transaction_id=d.transaction_id`, [sessionId]);
  const delivery = result.rows[0];
  if (!delivery || !delivery.gateway_transaction_id ||
      !canRecoverStoreganiseDelivery(delivery.status, delivery.last_error)) return { status: 'skipped' };

  const key = process.env.STOREGANISE_API_KEY?.trim();
  if (!key || /\s/.test(key) || /^(TU_|YOUR_|CHANGE_ME|<)/i.test(key)) {
    console.error('[PAY_STOREGANISE_DISPATCH]', { sessionId, code: 'RECOVERY_KEY_UNAVAILABLE' });
    throw new Error('STOREGANISE_DURABLE_START_UNAVAILABLE');
  }
  // Neither the customer identity nor the bank reference is stored in the hook.
  const token = 'pay-sg-v1:' + createHmac('sha256', key)
    .update('storeganise-delivery-v1\0').update(sessionId).update('\0')
    .update(delivery.gateway_transaction_id).digest('hex');
  try {
    const start = starter ?? (async (workflow, args, options) => {
      const api = await import('workflow/api');
      return api.start(workflow, args, options);
    });
    const run = await start(deliverStoreganisePayment, [sessionId], { experimental_hook: { token } });
    if (!runIdPattern.test(run.runId)) throw new Error('INVALID_RECOVERY_RUN');
    return { status: 'started', runId: run.runId };
  } catch (error) {
    const { HookConflictError } = await import('workflow/errors');
    if (HookConflictError.is(error) && typeof error.conflictingRunId === 'string' && runIdPattern.test(error.conflictingRunId)) {
      return { status: 'existing', runId: error.conflictingRunId };
    }
    // SDK errors may carry hook tokens or service URLs. Never print them.
    console.error('[PAY_STOREGANISE_DISPATCH]', { sessionId, code: 'RECOVERY_START_UNAVAILABLE' });
    throw new Error('STOREGANISE_DURABLE_START_UNAVAILABLE');
  }
}

/** Fast first attempt plus a durable continuation that outlives the browser.
 * Dispatch failure must not prevent the already-approved payment being applied. */
export async function runStoreganiseRecovery(sessionId: string) {
  try { await ensureStoreganiseRecovery(sessionId); }
  catch { console.error('[PAY_STOREGANISE_DISPATCH]', { sessionId, code: 'RECOVERY_DISPATCH_UNAVAILABLE' }); }
  const { syncStoreganiseSession } = await import('./sync');
  await syncStoreganiseSession(sessionId, { durableWorker: true });
}

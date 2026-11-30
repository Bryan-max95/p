import { sleep } from 'workflow';
import { canRecoverStoreganiseDelivery, isFinalStoreganiseState } from './delivery-state';

interface DeliveryStepResult {
  finished: boolean;
  status: string;
  code?: string;
  deadline: number;
  delayMs: number;
}

/** Only a session UUID is recorded in Workflow. Card data and transaction
 * receipts remain in Pay. All financial idempotency stays in the existing
 * Storeganise delivery worker, including its lease and write-started flag. */
export async function deliverStoreganisePayment(sessionId: string) {
  'use workflow';

  let deadline = 0;
  // At most about 10,240 persisted step/timer events, below the default event
  // cap. The first steps retry quickly; long outages use at least 90 seconds.
  for (let iteration = 0; iteration < 2048; iteration++) {
    const result = await advanceStoreganiseDelivery(sessionId, deadline, iteration);
    deadline = result.deadline;
    if (result.finished) return { status: result.status, code: result.code };
    await sleep(result.delayMs);
  }
  return reportStoreganiseRecoveryLimit(sessionId);
}

/** Deployment readiness check: proves durable suspension and step execution
 * without a database, network request, payment or customer input. */
export async function probeStoreganiseWorker() {
  'use workflow';
  await sleep('2 seconds');
  return confirmStoreganiseWorkerProbe();
}

async function confirmStoreganiseWorkerProbe() {
  'use step';
  return { ok: true };
}

export async function advanceStoreganiseDelivery(
  sessionId: string, previousDeadline: number, iteration: number,
): Promise<DeliveryStepResult> {
  'use step';

  // Node/database imports must stay inside the step, outside Workflow's
  // deterministic orchestration environment. This step never calls a bank.
  const now = Date.now();
  const deadline = previousDeadline || now + 48 * 60 * 60 * 1000;
  const safeId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(sessionId);
  const finish = (status: string, code?: string): DeliveryStepResult => ({ finished: true, status, code, deadline, delayMs: 0 });
  const later = (delay: number, code?: string): DeliveryStepResult => ({
    finished: false, status: 'pending', code, deadline,
    delayMs: Math.max(1, Math.min(deadline - Date.now(), Math.max(iteration < 64 ? 15000 : 90000, Math.min(300000, delay)))),
  });
  if (!safeId) return finish('skipped', 'INVALID_SESSION_ID');
  if (now >= deadline) {
    console.error('[PAY_STOREGANISE_WORKFLOW]', { sessionId, code: 'RECOVERY_DEADLINE_REACHED' });
    return finish('review', 'RECOVERY_DEADLINE_REACHED');
  }
  if (process.env.STOREGANISE_PAY_ENABLED !== 'true') return later(300000, 'STOREGANISE_PAY_DISABLED');

  try {
    const { query } = await import('../pay/db');
    const { syncStoreganiseSession } = await import('./sync');
    interface PendingDelivery {
      status: string;
      last_error: string | null;
      next_attempt_at: Date;
      lease_until: Date | null;
    }
    const read = async () => (await query<PendingDelivery>(`SELECT d.status,d.last_error,d.next_attempt_at,d.lease_until
      FROM storeganise_deliveries d JOIN pay_sessions s ON s.id=d.session_id
      WHERE d.session_id=$1 AND s.status='succeeded' AND s.is_demo=false
        AND s.checkout_source='storeganise' AND s.storeganise_context IS NOT NULL
        AND s.gateway_transaction_id=d.transaction_id`, [sessionId])).rows[0];
    let delivery = await read();
    if (!delivery) return finish('skipped', 'DELIVERY_NOT_ELIGIBLE');
    if (isFinalStoreganiseState(delivery.status)) return finish(delivery.status);

    const stopForReview = (row: PendingDelivery) => {
      if (canRecoverStoreganiseDelivery(row.status, row.last_error)) return undefined;
      const code = /^[A-Z0-9_]{1,100}$/.test(row.last_error ?? '') ? row.last_error! : 'STOREGANISE_REVIEW_REQUIRED';
      console.error('[PAY_STOREGANISE_WORKFLOW]', { sessionId, code });
      return finish('review', code);
    };
    const review = stopForReview(delivery);
    if (review) return review;
    const dueAt = Math.max(new Date(delivery.next_attempt_at).getTime(),
      delivery.lease_until ? new Date(delivery.lease_until).getTime() : 0);
    if (dueAt > Date.now()) return later(dueAt - Date.now());

    await syncStoreganiseSession(sessionId, { durableWorker: true });
    delivery = await read();
    if (!delivery) return finish('skipped', 'DELIVERY_NOT_ELIGIBLE');
    if (isFinalStoreganiseState(delivery.status)) return finish(delivery.status);
    const finalReview = stopForReview(delivery);
    if (finalReview) return finalReview;
    const nextAt = Math.max(new Date(delivery.next_attempt_at).getTime(),
      delivery.lease_until ? new Date(delivery.lease_until).getTime() : 0);
    return later(nextAt - Date.now());
  } catch {
    // A database outage or terminated worker must not exhaust the SDK's short
    // step retry count. The existing durable row is authoritative on resumption.
    console.error('[PAY_STOREGANISE_WORKFLOW]', { sessionId, code: 'RECOVERY_STEP_UNAVAILABLE' });
    return later(60000, 'RECOVERY_STEP_UNAVAILABLE');
  }
}

async function reportStoreganiseRecoveryLimit(sessionId: string) {
  'use step';
  console.error('[PAY_STOREGANISE_WORKFLOW]', { sessionId, code: 'RECOVERY_ATTEMPT_LIMIT_REACHED' });
  return { status: 'review', code: 'RECOVERY_ATTEMPT_LIMIT_REACHED' };
}

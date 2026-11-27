import crypto from 'node:crypto';
import { z } from 'zod';
import { query, transaction } from './db';
import type { SessionRow } from './types';
import { billToSchema } from './billing-details';
import { needsLegacyPaymentReview } from './payment-state';
import { assertStoreganiseEnabled, StoreganiseIntegrationError } from '../storeganise/config';
import { getUser } from '../storeganise/records';
import { verifyStoreganiseCheckout } from '../storeganise/checkout';
import { SavedCardGateway } from '../cybersource/saved-card-gateway';
import { recoverMethodRegistrations } from '../storeganise/payment-methods';

export interface SavedMethod {
  id: string; gateway_token: string; brand: string; last4: string;
  exp_month: number; exp_year: number;
}
export interface SavedContext {
  id: string; session_id: string; method_id: string; capture_context: string;
  amount: string; currency: string; expires_at: Date; claimed_at: Date | null;
}

export function assertSavedSession(session: SessionRow) {
  const config = assertStoreganiseEnabled(), binding = session.storeganise_context;
  if (session.is_demo || session.checkout_source !== 'storeganise' || !binding ||
      binding.customerId !== session.customer_id || binding.apiOrigin !== config.url.origin ||
      session.environment !== config.environment || !/^[a-f0-9]{24}$/i.test(binding.siteId)) {
    throw new StoreganiseIntegrationError('SAVED_CARD_NOT_AVAILABLE', 403);
  }
  if (session.currency !== 'HNL') throw new StoreganiseIntegrationError('SESSION_CURRENCY_CHANGED');
  if (session.expires_at.getTime() <= Date.now()) throw new StoreganiseIntegrationError('INVALID_OR_EXPIRED_SESSION', 401);
  return binding;
}

function assertOpen(session: SessionRow) {
  assertSavedSession(session);
  if (!['open', 'declined'].includes(session.status) || needsLegacyPaymentReview(session)) {
    throw new StoreganiseIntegrationError('SAVED_CARD_PAYMENT_ALREADY_STARTED');
  }
}

export async function listCheckoutMethods(session: SessionRow) {
  const binding = assertSavedSession(session);
  if ((await getUser(session.customer_id)).isDisabled) throw new StoreganiseIntegrationError('CUSTOMER_DISABLED', 403);
  await recoverMethodRegistrations({ customer_id: session.customer_id, site_id: binding.siteId, api_origin: binding.apiOrigin, environment: session.environment });
  const result = await query<SavedMethod>(`SELECT id,brand,last4,exp_month,exp_year FROM pay_saved_methods
    WHERE customer_id=$1 AND site_id=$2 AND api_origin=$3 AND environment=$4 ORDER BY created_at DESC`,
  [session.customer_id, binding.siteId, binding.apiOrigin, session.environment]);
  return result.rows.map(method => ({ id: method.id, brand: method.brand, last4: method.last4,
    expMonth: method.exp_month, expYear: method.exp_year,
    expired: new Date(method.exp_year, method.exp_month, 1).getTime() <= Date.now() }));
}

export async function checkoutMethod(session: SessionRow, id: string) {
  const binding = assertSavedSession(session);
  z.string().uuid().parse(id);
  const method = (await query<SavedMethod>(`SELECT id,gateway_token,brand,last4,exp_month,exp_year FROM pay_saved_methods
    WHERE id=$1 AND customer_id=$2 AND site_id=$3 AND api_origin=$4 AND environment=$5`,
  [id, session.customer_id, binding.siteId, binding.apiOrigin, session.environment])).rows[0];
  if (!method) throw new StoreganiseIntegrationError('SAVED_CARD_NOT_FOUND', 404);
  if (new Date(method.exp_year, method.exp_month, 1).getTime() <= Date.now()) throw new StoreganiseIntegrationError('CARD_EXPIRED', 422);
  return method;
}

export const savedContextInput = z.object({ methodId: z.string().uuid(), billingDetails: billToSchema.optional(),
  language: z.enum(['es', 'en']).default('es') }).strict();

/** Tokenization only: no authorization/capture and no change to the normal card context. */
export async function createSavedContext(session: SessionRow, value: unknown) {
  const data = savedContextInput.parse(value);
  assertOpen(session);
  const method = await checkoutMethod(session, data.methodId);
  await verifyStoreganiseCheckout(session);
  const billTo = billToSchema.parse(data.billingDetails ?? session.bill_to);
  return transaction(async client => {
    const locked = (await client.query<SessionRow>('SELECT * FROM pay_sessions WHERE id=$1 FOR UPDATE', [session.id])).rows[0];
    if (!locked) throw new StoreganiseIntegrationError('INVALID_OR_EXPIRED_SESSION', 401);
    assertOpen(locked);
    if (locked.customer_id !== session.customer_id || locked.amount !== session.amount || locked.currency !== session.currency ||
        locked.invoice_id !== session.invoice_id || locked.storeganise_context?.siteId !== session.storeganise_context?.siteId) {
      throw new StoreganiseIntegrationError('INVOICE_AMOUNT_CHANGED');
    }
    const recent = await client.query<{ n: number }>(`SELECT count(*)::int n FROM pay_saved_card_contexts
      WHERE session_id=$1 AND created_at>now()-interval '10 minutes'`, [session.id]);
    if (recent.rows[0].n >= 6) throw new StoreganiseIntegrationError('SAVED_CARD_CONTEXT_RATE_LIMITED', 429);
    const contextId = crypto.randomUUID();
    const context = await new SavedCardGateway(session.environment).createSession(method, {
      reference: `RSS-saved-${contextId}`, amount: Number(session.amount).toFixed(2), currency: 'HNL', billTo, language: data.language,
    });
    const expires = new Date(Math.min(new Date(context.expiresAt).getTime(), locked.expires_at.getTime()));
    if (!Number.isFinite(expires.getTime()) || expires.getTime() <= Date.now()) throw new StoreganiseIntegrationError('SAVED_CARD_CONTEXT_EXPIRED');
    await client.query(`INSERT INTO pay_saved_card_contexts(id,session_id,method_id,capture_context,amount,currency,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, [contextId, session.id, method.id, context.captureContext, session.amount, session.currency, expires]);
    return { contextId, ...context };
  });
}

export async function savedContext(session: SessionRow, contextId: string, methodId: string, requireUnclaimed = false) {
  assertSavedSession(session);
  z.string().uuid().parse(contextId);
  const context = (await query<SavedContext>(`SELECT * FROM pay_saved_card_contexts
    WHERE id=$1 AND session_id=$2 AND method_id=$3 AND expires_at>now()`, [contextId, session.id, methodId])).rows[0];
  if (!context || Number(context.amount).toFixed(2) !== Number(session.amount).toFixed(2) || context.currency !== session.currency ||
      (requireUnclaimed && context.claimed_at)) throw new StoreganiseIntegrationError('SAVED_CARD_CONTEXT_INVALID');
  return context;
}

export async function claimSavedContext(id: string, sessionId: string) {
  const claimed = await query(`UPDATE pay_saved_card_contexts SET claimed_at=now()
    WHERE id=$1 AND session_id=$2 AND claimed_at IS NULL AND expires_at>now() RETURNING id`, [id, sessionId]);
  if (!claimed.rowCount) throw new StoreganiseIntegrationError('SAVED_CARD_CONTEXT_INVALID');
}

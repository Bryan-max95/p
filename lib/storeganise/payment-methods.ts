import crypto from 'node:crypto';
import { z } from 'zod';
import { query, transaction } from '../pay/db';
import { CyberSourceGateway, GatewayError } from '../cybersource/gateway';
import { billToSchema } from '../pay/billing-details';
import { assertStoreganiseEnabled, assertStoreganiseTestCustomer, StoreganiseIntegrationError } from './config';
import { getUser, sgId } from './records';
import { storeganiseGet } from './client';
import { methodReturnUrl, validateMethodReturn } from './payment-method-return';
import { bridgeHash } from './bridge-protocol';

export interface MethodSession {
  id: string; customer_id: string; site_id: string; api_origin: string; environment: 'production' | 'sandbox';
  client_name: string; return_url: string; expires_at: Date; status: string;
  capture_context: string | null; method_id: string | null;
  registration_result?: unknown; registration_error?: string | null; registration_diagnostic_id?: string | null;
}
const input = z.object({ userId: sgId, siteId: sgId.optional(), returnUrl: z.string().url().optional() });

/** A missing browser hint is resolved only against the operator's real sites.
 * No arbitrary first site when the account has multiple sites. */
export async function resolveMethodOwner(value: unknown) {
  const ids = input.parse(value);
  const config = assertStoreganiseEnabled();
  assertStoreganiseTestCustomer(ids.userId);
  const user = await getUser(ids.userId);
  if (user.isDisabled) throw new StoreganiseIntegrationError('CUSTOMER_DISABLED', 403);
  const sites = z.array(z.object({ id: sgId, state: z.string().optional() }).passthrough())
    .parse(await storeganiseGet('/sites'))
    .filter(site => !['archived', 'deleted', 'disabled'].includes(site.state ?? ''));
  const configured = process.env.STOREGANISE_PAYMENT_METHOD_SITE_ID?.trim() || undefined;
  const siteId = ids.siteId ?? (configured ? sgId.parse(configured) : sites.length === 1 ? sites[0].id : undefined);
  if (!siteId) throw new StoreganiseIntegrationError('PAYMENT_SITE_REQUIRED', 409);
  if (!sites.some(site => site.id === siteId)) throw new StoreganiseIntegrationError('STOREGANISE_SITE_MISMATCH', 403);
  const target = validateMethodReturn(ids.returnUrl);
  return { ...config, user, siteId, returnUrl: target?.href ?? new URL('/account/billing', config.url.origin).href };
}

export async function openPaymentMethodCheckout(value: unknown) {
  const owner = await resolveMethodOwner(value);
  return createMethodSession(owner);
}

export async function createMethodSession(owner: Awaited<ReturnType<typeof resolveMethodOwner>>) {
  const id = crypto.randomUUID(), token = crypto.randomBytes(32).toString('base64url');
  await query(`INSERT INTO pay_method_sessions
    (id,launch_hash,customer_id,site_id,api_origin,environment,client_name,return_url,expires_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '30 minutes')`,
  [id, bridgeHash(token), owner.user.id, owner.siteId, owner.url.origin, owner.environment,
    `${owner.user.firstName} ${owner.user.lastName}`.trim(), owner.returnUrl]);
  const url = new URL('/', process.env.PAY_PUBLIC_URL);
  url.searchParams.set('session', token);
  url.searchParams.set('flow', 'payment_method');
  return { sessionId: id, url: url.href };
}

export function publicMethodSession(session: MethodSession) {
  return { id: session.id, purpose: 'payment_method' as const, clientName: session.client_name,
    status: session.status, returnUrl: methodReturnUrl(session.return_url),
    registrationCode: session.registration_error ?? undefined,
    supportId: session.registration_diagnostic_id ?? undefined };
}

const registrationReceipt = z.object({ gatewayToken: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  transactionId: z.string().min(1).max(128).optional(), brand: z.enum(['Visa', 'Mastercard', 'American Express']),
  last4: z.string().regex(/^\d{4}$/), expMonth: z.number().int().min(1).max(12),
  expYear: z.number().int().min(2000).max(2099), cardholder: z.string().min(1).max(300) }).strict();

/** Finalize only a durably recorded, already-approved registration.
 * This function never contacts the gateway and is safe after a lost HTTP reply. */
async function finalizeRegistration(session: MethodSession): Promise<MethodSession> {
  return transaction(async client => {
    const row = (await client.query<MethodSession>('SELECT * FROM pay_method_sessions WHERE id=$1 FOR UPDATE', [session.id])).rows[0];
    if (!row || row.customer_id !== session.customer_id || row.site_id !== session.site_id ||
        row.api_origin !== session.api_origin || row.environment !== session.environment) {
      throw new StoreganiseIntegrationError('INVALID_OR_EXPIRED_SESSION', 401);
    }
    if (row.status === 'saved' || !row.registration_result) return row;
    if (row.status !== 'registering') throw new StoreganiseIntegrationError('METHOD_REGISTRATION_PENDING');
    const receipt = registrationReceipt.parse(row.registration_result);
    const method = await client.query<{ id: string }>(`INSERT INTO pay_saved_methods
      (id,customer_id,site_id,api_origin,environment,gateway_token,brand,last4,exp_month,exp_year,cardholder)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT(api_origin,environment,customer_id,site_id,gateway_token) DO UPDATE SET
      brand=EXCLUDED.brand,last4=EXCLUDED.last4,exp_month=EXCLUDED.exp_month,exp_year=EXCLUDED.exp_year,cardholder=EXCLUDED.cardholder RETURNING id`,
    [crypto.randomUUID(), row.customer_id, row.site_id, row.api_origin, row.environment, receipt.gatewayToken,
      receipt.brand, receipt.last4, receipt.expMonth, receipt.expYear, receipt.cardholder]);
    return (await client.query<MethodSession>(`UPDATE pay_method_sessions SET status='saved',method_id=$2,gateway_reference=$3,
      registration_result=NULL,registration_error=NULL WHERE id=$1 RETURNING *`,
    [row.id, method.rows[0].id, receipt.transactionId ?? null])).rows[0];
  });
}

/** Billing may be opened after the original browser session expired. Recover
 * only previously confirmed results belonging to this authenticated owner. */
export async function recoverMethodRegistrations(scope: {
  customer_id: string; site_id?: string; api_origin: string; environment: string;
}) {
  const pending = await query<MethodSession>(`SELECT * FROM pay_method_sessions WHERE customer_id=$1
    AND api_origin=$2 AND environment=$3 AND ($4::text IS NULL OR site_id=$4)
    AND status='registering' AND registration_result IS NOT NULL ORDER BY created_at LIMIT 5`,
  [scope.customer_id, scope.api_origin, scope.environment, scope.site_id ?? null]);
  for (const row of pending.rows) {
    try { await finalizeRegistration(row); }
    catch { console.error('[PAY_METHOD_REGISTRATION]', { diagnosticId: row.registration_diagnostic_id, stage: 'billing-recovery', code: 'METHOD_STORAGE_PENDING' }); }
  }
}

/** Confirm persisted ownership before telling the browser that registration finished.
 * Only display metadata leaves this function; the gateway token stays server-side. */
export async function verifiedPublicMethodSession(session: MethodSession) {
  if (session.registration_result && session.status === 'registering') {
    try { session = await finalizeRegistration(session); }
    catch {
      console.error('[PAY_METHOD_REGISTRATION]', { diagnosticId: session.registration_diagnostic_id, stage: 'storage', code: 'METHOD_STORAGE_PENDING' });
      return { ...publicMethodSession(session), registrationCode: 'METHOD_STORAGE_PENDING', savedMethod: undefined };
    }
  }
  const response = publicMethodSession(session);
  if (session.status !== 'saved') return { ...response, savedMethod: undefined };
  const stored = session.method_id ? await query<{
    id: string; brand: string; last4: string; exp_month: number; exp_year: number;
  }>(`SELECT id,brand,last4,exp_month,exp_year FROM pay_saved_methods
    WHERE id=$1 AND customer_id=$2 AND site_id=$3 AND api_origin=$4 AND environment=$5`,
  [session.method_id, session.customer_id, session.site_id, session.api_origin, session.environment]) : undefined;
  const method = stored?.rows[0];
  if (!method || !/^\d{4}$/.test(method.last4) || !Number.isInteger(method.exp_month) ||
      method.exp_month < 1 || method.exp_month > 12 || !Number.isInteger(method.exp_year) ||
      method.exp_year < 2000 || method.exp_year > 2099) {
    // An inconsistent storage result must not trigger another bank registration.
    return { ...response, status: 'uncertain', registrationCode: 'METHOD_SAVED_ROW_NOT_CONFIRMED', savedMethod: undefined };
  }
  return { ...response, returnUrl: methodReturnUrl(session.return_url, true), savedMethod: { id: method.id, brand: method.brand, last4: method.last4,
    expMonth: method.exp_month, expYear: method.exp_year } };
}

export async function exchangeMethodToken(token: string) {
  z.string().regex(/^[A-Za-z0-9_-]{43}$/).parse(token);
  const accessToken = crypto.randomBytes(32).toString('base64url');
  const config = assertStoreganiseEnabled();
  const result = await query<MethodSession>(`UPDATE pay_method_sessions SET consumed_at=now(),access_hash=$2
    WHERE launch_hash=$1 AND consumed_at IS NULL AND expires_at>now() AND api_origin=$3 AND environment=$4 RETURNING *`,
  [bridgeHash(token), bridgeHash(accessToken), config.url.origin, config.environment]);
  if (!result.rows[0]) throw new StoreganiseIntegrationError('INVALID_OR_EXPIRED_SESSION', 401);
  return { session: result.rows[0], accessToken };
}

export async function getMethodSession(id: string, accessToken: string) {
  z.string().uuid().parse(id);
  const config = assertStoreganiseEnabled();
  const result = await query<MethodSession>(`SELECT * FROM pay_method_sessions
    WHERE id=$1 AND access_hash=$2 AND api_origin=$3 AND environment=$4 AND expires_at>now()`,
  [id, bridgeHash(accessToken), config.url.origin, config.environment]);
  if (!result.rows[0]) throw new StoreganiseIntegrationError('INVALID_OR_EXPIRED_SESSION', 401);
  return result.rows[0];
}

export async function methodCaptureContext(session: MethodSession) {
  return transaction(async client => {
    const locked = (await client.query<MethodSession>('SELECT * FROM pay_method_sessions WHERE id=$1 FOR UPDATE', [session.id])).rows[0];
    if (!locked || locked.status !== 'open' || locked.expires_at.getTime() <= Date.now()) throw new StoreganiseIntegrationError('METHOD_SESSION_NOT_OPEN');
    const gateway = new CyberSourceGateway(locked.environment);
    // Always create a fresh verified context; no token metadata is trusted from the browser.
    const context = await gateway.createCaptureContext();
    await client.query('UPDATE pay_method_sessions SET capture_context=$2 WHERE id=$1', [locked.id, context.captureContext]);
    return context;
  });
}

export async function savePaymentMethod(session: MethodSession, value: unknown) {
  const data = z.object({ token: z.string().min(100).max(20000), billTo: billToSchema }).strict().parse(value);
  // Recheck the current owner and site before token registration.
  await resolveMethodOwner({ userId: session.customer_id, siteId: session.site_id, returnUrl: session.return_url });
  const claimed = await transaction(async client => {
    const row = (await client.query<MethodSession>('SELECT * FROM pay_method_sessions WHERE id=$1 FOR UPDATE', [session.id])).rows[0];
    if (!row || row.expires_at.getTime() <= Date.now()) throw new StoreganiseIntegrationError('INVALID_OR_EXPIRED_SESSION', 401);
    if (row.status === 'saved' || row.registration_result) return { row, token: undefined };
    if (row.status !== 'open' || !row.capture_context) throw new StoreganiseIntegrationError('METHOD_REGISTRATION_PENDING');
    const token = await new CyberSourceGateway(row.environment).verifyTransientToken(data.token, row.capture_context);
    if (!token.last4 || !/^(0[1-9]|1[0-2])$/.test(token.expirationMonth ?? '') || !/^20\d{2}$/.test(token.expirationYear ?? '')) {
      throw new StoreganiseIntegrationError('INVALID_CARD_METADATA', 422);
    }
    const diagnosticId = crypto.randomUUID();
    await client.query("UPDATE pay_method_sessions SET status='registering',registration_error=NULL,registration_diagnostic_id=$2 WHERE id=$1", [row.id, diagnosticId]);
    row.registration_diagnostic_id = diagnosticId;
    return { row, token };
  });
  if (!claimed.token) return verifiedPublicMethodSession(claimed.row);
  const { row, token } = claimed;
  let registered;
  try {
    registered = await new CyberSourceGateway(row.environment).registerPaymentMethod(token, `method-${row.id}`, data.billTo);
  } catch (error) {
    // An uncertain provider response must not silently start another registration.
    const definite = error instanceof GatewayError && !error.transactionId && [400, 401, 403, 404, 422].includes(error.status);
    const code = definite ? 'METHOD_REGISTRATION_REJECTED' : error instanceof GatewayError ? 'METHOD_PROVIDER_RESULT_UNCONFIRMED' : 'METHOD_REGISTRATION_RESPONSE_LOST';
    // Persist the existing response reference, never a token inferred from masked digits.
    await query(`UPDATE pay_method_sessions SET status=$2,registration_error=$3,
      gateway_reference=COALESCE($4,gateway_reference) WHERE id=$1`,
    [row.id, definite ? 'open' : 'uncertain', code, error instanceof GatewayError ? error.transactionId ?? null : null]);
    console.error('[PAY_METHOD_REGISTRATION]', { diagnosticId: row.registration_diagnostic_id, stage: 'registration', code,
      httpStatus: error instanceof GatewayError ? error.status : undefined,
      referencePresent: Boolean(error instanceof GatewayError && error.transactionId) });
    throw new StoreganiseIntegrationError(definite ? 'PAYMENT_METHOD_PROVIDER_REJECTED' : 'METHOD_REGISTRATION_PENDING', definite ? 422 : 409);
  }
  const receipt = registrationReceipt.parse({ gatewayToken: registered.gatewayToken,
    ...(registered.transactionId ? { transactionId: registered.transactionId } : {}), brand: token.brand, last4: token.last4,
    expMonth: Number(token.expirationMonth), expYear: Number(token.expirationYear),
    cardholder: `${data.billTo.firstName} ${data.billTo.lastName}` });
  // Checkpoint the approved result separately from the final insert. Retrying
  // this local write cannot repeat the registration at the gateway.
  let checkpoint: MethodSession | undefined;
  for (let i = 0; i < 3 && !checkpoint; i++) {
    try {
      checkpoint = (await query<MethodSession>(`UPDATE pay_method_sessions SET registration_result=$2,
        gateway_reference=COALESCE($3,gateway_reference),registration_error=NULL
        WHERE id=$1 AND status='registering' RETURNING *`,
      [row.id, JSON.stringify(receipt), registered.transactionId ?? null])).rows[0];
      if (!checkpoint) throw new Error('Registration checkpoint unavailable');
    } catch {
      if (i === 2) {
        console.error('[PAY_METHOD_REGISTRATION]', { diagnosticId: row.registration_diagnostic_id, stage: 'checkpoint', code: 'METHOD_STORAGE_PENDING' });
        throw new StoreganiseIntegrationError('METHOD_STORAGE_PENDING', 503);
      }
    }
  }
  return verifiedPublicMethodSession(checkpoint!);
}

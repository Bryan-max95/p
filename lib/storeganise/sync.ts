import crypto from 'node:crypto';
import { query, transaction } from '../pay/db';
import type { SessionRow } from '../pay/types';
import { assertStoreganiseEnabled, StoreganiseIntegrationError } from './config';
import { getInvoice, invoiceContext } from './records';
import { storeganiseRequest, StoreganiseApiError } from './client';
import { storeganisePaymentWritesAllowed } from './payment-policy';
import { bindPaidReservation, completePaidMoveIn } from './paid-booking';
import { hnlCharge } from '../pay/exchange-rate';
import { BCH_INDICATOR_ID } from '../pay/bch';
import { accountInvoiceStates, assertAccountInvoiceBinding, getAccountInvoice, type AccountInvoice } from './invoice-checkout';

interface Delivery {
  session_id: string; transaction_id: string; attempt_count: number;
  payment_write_started: boolean; lease_token: string;
}

async function saveProgress(delivery: Delivery, status: string, error?: string, paymentId?: string) {
  const delay = ['active','invoice_paid'].includes(status) ? 86400 : status === 'review' ? 300 :
    ['awaiting_reservation','awaiting_move_in'].includes(status) ? 15 : Math.min(1800, 15 * 2 ** Math.min(delivery.attempt_count, 7));
  await transaction(async client => {
    const claimed = await client.query(`UPDATE storeganise_deliveries SET status=$3,last_error=$4,
      lease_token=NULL,lease_until=NULL,next_attempt_at=now()+($5*interval '1 second'),updated_at=now(),
      delivered_at=CASE WHEN $3 IN ('active','invoice_paid') THEN now() ELSE delivered_at END
      WHERE session_id=$1 AND lease_token=$2 RETURNING session_id`,
    [delivery.session_id,delivery.lease_token,status,error??null,delay]);
    if (!claimed.rowCount) return;
    await client.query(`UPDATE pay_sessions SET storeganise_status=$2,storeganise_error=$3,
      storeganise_payment_id=COALESCE($4,storeganise_payment_id),updated_at=now() WHERE id=$1`,
    [delivery.session_id,status,error??null,paymentId??null]);
  });
}

/** Durable outbound delivery. This module never calls CyberSource or the fiscal Portal. */
export async function syncStoreganiseSession(sessionId: string, options: { durableWorker?: boolean } = {}): Promise<void> {
  if (process.env.STOREGANISE_PAY_ENABLED !== 'true') return;
  // Queue recovery before doing the immediate delivery. Vercel persists its
  // timers, so closing the carousel cannot abandon a confirmed payment.
  // A Workflow step already owns that recovery and must not enqueue itself.
  if (process.env.VERCEL_DEPLOYMENT_ID && !options.durableWorker) {
    try { await (await import('./delivery-dispatch')).ensureStoreganiseRecovery(sessionId); }
    catch { console.error('[PAY_STOREGANISE_WORKFLOW]', { sessionId, code: 'RECOVERY_START_UNAVAILABLE' }); }
  }
  const lease = crypto.randomUUID();
  const claimed = await query<Delivery>(`UPDATE storeganise_deliveries d SET lease_token=$2,
    lease_until=now()+interval '3 minutes',status='sending',attempt_count=attempt_count+1,updated_at=now()
    FROM pay_sessions s WHERE d.session_id=s.id AND d.session_id=$1 AND s.status='succeeded'
      AND s.storeganise_context IS NOT NULL AND s.is_demo=false AND s.checkout_source='storeganise'
      AND s.gateway_transaction_id=d.transaction_id AND d.status NOT IN ('active','invoice_paid','sandbox_only')
      AND d.next_attempt_at<=now() AND (d.lease_until IS NULL OR d.lease_until<now()) RETURNING d.*`, [sessionId,lease]);
  const delivery = claimed.rows[0];
  if (!delivery) return;
  try {
    const stored = await query<SessionRow>('SELECT * FROM pay_sessions WHERE id=$1', [sessionId]);
    const session = stored.rows[0];
    // Also stops legacy/queued sandbox deliveries after configuration changes.
    // This checks the permission saved with this payment, including explicit
    // sandbox activation. Today's flag cannot upgrade old sandbox receipts.
    if (!storeganisePaymentWritesAllowed(session)) {
      await saveProgress(delivery, 'sandbox_only');
      return;
    }
    const { url, environment } = assertStoreganiseEnabled();
    if (session.storeganise_context?.apiOrigin !== url.origin || session.environment !== environment ||
      session.storeganise_context.customerId !== session.customer_id || !session.reference_usd_amount || !session.paid_at) {
      throw new StoreganiseIntegrationError('STOREGANISE_IDENTITY_MISMATCH');
    }
    if (!await bindPaidReservation(session)) {
      await saveProgress(delivery, 'awaiting_reservation', 'STOREGANISE_RESERVATION_PENDING'); return;
    }
    const binding = session.storeganise_context;
    if (!binding || !binding.invoiceId || binding.kind === 'reservation' || binding.apiOrigin !== url.origin || session.environment !== environment ||
      binding.customerId !== session.customer_id || binding.invoiceId !== session.invoice_id ||
      binding.unitId !== session.unit_id || !session.reference_usd_amount || !session.paid_at) {
      throw new StoreganiseIntegrationError('STOREGANISE_IDENTITY_MISMATCH');
    }
    const accountInvoice = binding.kind === 'account_invoice';
    let invoice: AccountInvoice;
    if (accountInvoice) {
      invoice = await getAccountInvoice(binding.invoiceId);
      assertAccountInvoiceBinding(session, invoice);
    } else {
      if (!binding.rentalId) throw new StoreganiseIntegrationError('STOREGANISE_IDENTITY_MISMATCH');
      const context = await invoiceContext(binding.invoiceId,binding.customerId,binding.jobId);
      if (context.rental.id !== binding.rentalId || context.unit.id !== binding.unitId ||
        context.invoice.siteId !== binding.siteId || context.invoice.deleted ||
        context.rental.endDate || ['ended','archived','cancelled','canceled'].includes(context.rental.state) ||
        ['blocked','archived','unassigned'].includes(context.unit.state)) {
        throw new StoreganiseIntegrationError('STOREGANISE_IDENTITY_MISMATCH');
      }
      invoice = { ...context.invoice, entries: [] };
    }
    const amount = Number(session.reference_usd_amount).toFixed(2);
    const method = process.env.STOREGANISE_CARD_PAYMENT_METHOD ?? 'card';
    const marker = `Pay/CyberSource [${session.environment}:${delivery.transaction_id}]`;
    const matchingPayment = () => {
      const matches = invoice.payments.filter(payment => !payment.deleted && payment.notes?.split('\n')[0] === marker);
      if (matches.length > 1) throw new StoreganiseIntegrationError('DUPLICATE_STOREGANISE_PAYMENT');
      const payment = matches[0];
      if (payment && (payment.amount.toFixed(2) !== amount || payment.method !== method || payment.type !== 'manual')) {
        throw new StoreganiseIntegrationError('STOREGANISE_PAYMENT_MISMATCH');
      }
      return payment;
    };
    let payment = matchingPayment();
    if (!payment) {
      if (delivery.payment_write_started) {
        // A timeout/crash after POST is ambiguous. Read back until found; never
        // repeat a financial write based solely on an absent/eventually-consistent read.
        await saveProgress(delivery,'review','STOREGANISE_WRITE_UNCONFIRMED'); return;
      }
      if (['draft', 'pending'].includes(invoice.state)) {
        await saveProgress(delivery, 'awaiting_reservation', 'STOREGANISE_INVOICE_PREPARING'); return;
      }
      if (!accountInvoiceStates.includes(invoice.state) || invoice.balance.toFixed(2) !== amount) {
        await saveProgress(delivery,'review','INVOICE_CHANGED_AFTER_PAYMENT'); return;
      }
      const writing = await query(`UPDATE storeganise_deliveries SET payment_write_started=true,updated_at=now()
        WHERE session_id=$1 AND lease_token=$2 AND payment_write_started=false RETURNING session_id`, [sessionId,lease]);
      if (!writing.rowCount) return;
      delivery.payment_write_started = true;
      const bankAmount = Number(session.amount).toFixed(2);
      const rateName = session.fx_indicator_id === BCH_INDICATOR_ID ? 'BCH venta' : 'BCH compra (TCR)';
      const conversion = session.currency === 'USD'
        ? `Equivalente informativo: HNL ${hnlCharge(amount, session.usd_hnl_rate!)}; ${rateName} ${session.usd_hnl_rate} (${session.fx_rate_date}).`
        : `Importe original: USD ${amount}; ${rateName} ${session.usd_hnl_rate} (${session.fx_rate_date}).`;
      const notes = `${marker}\n${session.environment === 'sandbox' ? 'SANDBOX: transaccion de prueba, sin ingreso bancario. Activacion solicitada por el operador.\n' : ''}Reference: RSS-${session.id}\nCobro: ${session.currency} ${bankAmount}. ${conversion}`;
      // Same manual payment operation used by Storeganise's Management Portal.
      // "manual" means an externally collected payment; the displayed method is card.
      await storeganiseRequest(`/invoices/${binding.invoiceId}/payments`,'POST',{
        type:'manual',method,amount:Number(amount),date:session.paid_at.toISOString().slice(0,10),notes,
      });
      invoice = accountInvoice ? await getAccountInvoice(binding.invoiceId) : { ...await getInvoice(binding.invoiceId), entries: [] };
      if (accountInvoice) assertAccountInvoiceBinding(session, invoice);
      payment = matchingPayment();
      if (!payment) { await saveProgress(delivery,'review','STOREGANISE_WRITE_UNCONFIRMED'); return; }
    }
    // Storeganise records an external payment separately from "Mark as paid".
    // The official Management Portal uses PUT /invoices/{id} {state:'paid'}
    // only when the balance is exactly zero. This does not collect another payment.
    if (invoice.state !== 'paid' && invoice.balance === 0 && accountInvoiceStates.includes(invoice.state)) {
      if (session.status !== 'succeeded' || !session.gateway_transaction_id ||
        session.gateway_transaction_id !== delivery.transaction_id || Number(amount) <= 0 || payment.amount !== Number(amount)) {
        throw new StoreganiseIntegrationError('STOREGANISE_PAYMENT_MISMATCH');
      }
      const paymentId = payment.id;
      const invoiceId = binding.invoiceId;
      const readBoundInvoice = async () => {
        const fresh = accountInvoice ? await getAccountInvoice(invoiceId) : { ...await getInvoice(invoiceId), entries: [] };
        if (accountInvoice) assertAccountInvoiceBinding(session, fresh);
        if (fresh.id !== binding.invoiceId || fresh.owner.id !== binding.customerId || fresh.siteId !== binding.siteId ||
          fresh.deleted || (!accountInvoice && fresh.unitRentalId !== binding.rentalId)) {
          throw new StoreganiseIntegrationError('STOREGANISE_IDENTITY_MISMATCH');
        }
        if ((fresh.currency && fresh.currency !== 'USD') || (fresh.currencyCode && fresh.currencyCode !== 'USD')) {
          throw new StoreganiseIntegrationError('STOREGANISE_CURRENCY_MISMATCH');
        }
        return fresh;
      };
      // Re-read immediately before changing state. A payment removed, replaced
      // or altered since our previous read must never finalize this invoice.
      invoice = await readBoundInvoice();
      payment = matchingPayment();
      if (!payment || payment.id !== paymentId || payment.amount !== Number(amount)) throw new StoreganiseIntegrationError('STOREGANISE_PAYMENT_MISMATCH');
      if (invoice.balance !== 0 || (invoice.state !== 'paid' && !accountInvoiceStates.includes(invoice.state))) {
        await saveProgress(delivery,'review','STOREGANISE_BALANCE_NOT_SETTLED',payment.id); return;
      }
      if (invoice.state !== 'paid') {
        await storeganiseRequest(`/invoices/${binding.invoiceId}`, 'PUT', { state: 'paid' });
        invoice = await readBoundInvoice();
        payment = matchingPayment();
        if (!payment || payment.id !== paymentId || payment.amount !== Number(amount)) throw new StoreganiseIntegrationError('STOREGANISE_PAYMENT_MISMATCH');
      }
    }
    if (invoice.state !== 'paid' || invoice.balance !== 0) {
      await saveProgress(delivery,'review','STOREGANISE_BALANCE_NOT_SETTLED',payment.id); return;
    }
    if (accountInvoice) {
      await saveProgress(delivery,'invoice_paid',undefined,payment.id);
    } else {
      const active = await completePaidMoveIn(session);
      await saveProgress(delivery,active?'active':'awaiting_move_in',undefined,payment.id);
    }
  } catch (error) {
    const code = error instanceof StoreganiseIntegrationError ? error.code : error instanceof StoreganiseApiError ?
      `STOREGANISE_${error.code}${error.status ? `_${error.status}` : ''}` : 'STOREGANISE_SYNC_UNAVAILABLE';
    const review = error instanceof StoreganiseIntegrationError || delivery.payment_write_started ||
      (error instanceof StoreganiseApiError && error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 429);
    console.error('[PAY_STOREGANISE_SYNC]', { sessionId, code, status: review ? 'review' : 'retry' });
    await saveProgress(delivery,review?'review':'retry',code);
  }
}

export async function retryDueStoreganiseDeliveries() {
  if (process.env.STOREGANISE_PAY_ENABLED !== 'true') return;
  const due = await query<{session_id:string}>(`SELECT session_id FROM storeganise_deliveries
    WHERE status NOT IN ('active','invoice_paid','sandbox_only') AND next_attempt_at<=now() AND (lease_until IS NULL OR lease_until<now())
    ORDER BY next_attempt_at LIMIT 3`);
  await Promise.allSettled(due.rows.map(row => syncStoreganiseSession(row.session_id)));
}

/** Signed Storeganise state events wake existing deliveries; an event never proves payment. */
export async function wakeStoreganiseDeliveries(ids: {invoiceId?: string; jobId?: string; unitId?: string; unitRentalId?: string}) {
  if (!Object.values(ids).some(Boolean)) return [];
  const result=await query<{session_id:string}>(`UPDATE storeganise_deliveries d SET next_attempt_at=now(),status='pending',last_error=NULL FROM pay_sessions s
    WHERE d.session_id=s.id AND s.status='succeeded' AND s.storeganise_context IS NOT NULL AND d.status<>'sandbox_only'
      AND (($1::text IS NOT NULL AND s.invoice_id=$1) OR ($2::text IS NOT NULL AND s.storeganise_context->>'jobId'=$2)
        OR ($3::text IS NOT NULL AND s.unit_id=$3) OR ($4::text IS NOT NULL AND s.storeganise_context->>'rentalId'=$4)) RETURNING d.session_id`,
  [ids.invoiceId??null,ids.jobId??null,ids.unitId??null,ids.unitRentalId??null]);
  return result.rows.map(row=>row.session_id);
}

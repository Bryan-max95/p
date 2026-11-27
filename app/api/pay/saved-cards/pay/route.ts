import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticatedSession, assertSameOrigin } from '@/lib/pay/http';
import { beginAttempt, finishAttempt, publicSession } from '@/lib/pay/service';
import { checkoutMethod, savedContext, claimSavedContext } from '@/lib/pay/saved-card-checkout';
import { CyberSourceGateway, GatewayError } from '@/lib/cybersource/gateway';
import { SavedCardGateway } from '@/lib/cybersource/saved-card-gateway';
import { browserDevice, paymentRequestSchema } from '@/lib/pay/payment-input';
import { verifyStoreganiseCheckout } from '@/lib/storeganise/checkout';
import { billToSchema } from '@/lib/pay/billing-details';
import { StoreganiseIntegrationError } from '@/lib/storeganise/config';
import { integrationErrorResponse } from '@/lib/storeganise/webhook';

export const runtime = 'nodejs';
export const maxDuration = 45;
const input = paymentRequestSchema.pick({ transientToken: true, billingDetails: true, confirmReservation: true, browser: true })
  .extend({ methodId: z.string().uuid(), contextId: z.string().uuid() }).strict();

/** Saved-card tokenization starts the same server-claimed 3DS/payment lifecycle.
 * No charge is sent here; normal-card entry keeps its existing endpoint. */
export async function POST(req: NextRequest) {
  let attemptId: string | undefined;
  try {
    assertSameOrigin(req);
    const session = await authenticatedSession();
    if (!['open', 'declined'].includes(session.status)) return NextResponse.json({ session: publicSession(session) });
    const raw = await req.text();
    if (Buffer.byteLength(raw) > 36000) return NextResponse.json({ error: 'REQUEST_TOO_LARGE' }, { status: 413 });
    const data = input.parse(JSON.parse(raw));
    const method = await checkoutMethod(session, data.methodId);
    const context = await savedContext(session, data.contextId, data.methodId, true);
    const token = await new SavedCardGateway(session.environment).verifyToken(data.transientToken, context.capture_context, method);
    if (session.storeganise_context?.kind === 'reservation' &&
        !['signed-checkout', 'profile-bridge'].includes(session.storeganise_context.reservationAuthentication ?? '') && data.confirmReservation !== true) {
      throw new StoreganiseIntegrationError('STOREGANISE_RESERVATION_CONFIRMATION_REQUIRED', 400);
    }
    billToSchema.parse(data.billingDetails ?? session.bill_to);
    await verifyStoreganiseCheckout(session);
    const attempt = await beginAttempt(session.id, token.tokenId, 'payment', data.billingDetails, session);
    attemptId = attempt.id;
    await claimSavedContext(context.id, session.id);
    const gateway = new CyberSourceGateway(session.environment);
    const setup = await gateway.setupAuthentication(token, attempt.reference);
    const device = browserDevice(req, { transientToken: data.transientToken, cardHolder: 'Saved card',
      expirationMonth: String(method.exp_month).padStart(2, '0'), expirationYear: String(method.exp_year), browser: data.browser });
    const updated = await finishAttempt(attempt.id, { status: 'pending', gatewayStatus: 'DEVICE_COLLECTION_REQUIRED', brand: token.brand, last4: token.last4,
      response: { phase: 'device', setupId: setup.transactionId, referenceId: setup.referenceId, device,
        savedMethodId: method.id, savedContextId: context.id } });
    return NextResponse.json({ session: publicSession(updated), authentication: {
      step: 'device', accessToken: setup.accessToken, url: setup.deviceDataCollectionUrl, referenceId: setup.referenceId,
    } }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (attemptId) {
      const updated = await finishAttempt(attemptId, { status: 'declined', gatewayStatus: 'AUTHENTICATION_SETUP_FAILED',
        reason: error instanceof GatewayError ? 'SETUP_UNAVAILABLE' : 'SAVED_CARD_SETUP_FAILED' });
      return NextResponse.json({ session: publicSession(updated) }, { status: 402, headers: { 'Cache-Control': 'no-store' } });
    }
    const failure = integrationErrorResponse(error);
    return NextResponse.json({ error: failure.error === 'STOREGANISE_UNAVAILABLE' ? 'SAVED_CARD_PAYMENT_NOT_STARTED' : failure.error },
      { status: failure.status, headers: { 'Cache-Control': 'no-store' } });
  }
}

import { cookies } from 'next/headers';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { assertSameOrigin } from '@/lib/pay/http';
import { exchangeMethodToken, getMethodSession, methodCaptureContext, verifiedPublicMethodSession, savePaymentMethod } from '@/lib/storeganise/payment-methods';
import { integrationErrorResponse } from '@/lib/storeganise/webhook';
import { StoreganiseIntegrationError } from '@/lib/storeganise/config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;
const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
const cookieName = (id: string) => `pay_method_${id}`;
async function authenticated(req: NextRequest) {
  const parsed = z.string().uuid().safeParse(req.headers.get('x-pay-method-session'));
  if (!parsed.success) throw new StoreganiseIntegrationError('INVALID_OR_EXPIRED_SESSION', 401);
  const id = parsed.data;
  const access = (await cookies()).get(cookieName(id))?.value;
  if (!access) throw new StoreganiseIntegrationError('INVALID_OR_EXPIRED_SESSION', 401);
  return getMethodSession(id, access);
}
function failureResponse(error: unknown, stage: string) {
  const diagnosticId = randomUUID();
  const known = error instanceof StoreganiseIntegrationError || error instanceof z.ZodError;
  const failure = known ? integrationErrorResponse(error) : error instanceof Error && error.message === 'Invalid request origin'
    ? { error: 'REQUEST_ORIGIN_INVALID', status: 403 } : error instanceof SyntaxError
    ? { error: 'INVALID_METHOD_REQUEST', status: 400 }
    : { error: 'METHOD_SERVICE_UNAVAILABLE', status: 503 };
  console.error('[PAY_METHOD_API]', { diagnosticId, stage, code: failure.error, status: failure.status });
  return NextResponse.json({ error: failure.error, diagnosticId }, { status: failure.status,
    headers: { ...headers, 'X-Pay-Diagnostic-Id': diagnosticId } });
}
export async function GET(req: NextRequest) {
  try { return NextResponse.json({ session: await verifiedPublicMethodSession(await authenticated(req)) }, { headers }); }
  catch (error) { return failureResponse(error, 'read'); }
}
export async function POST(req: NextRequest) {
  let stage = 'request';
  try {
    assertSameOrigin(req);
    const text = await req.text();
    if (Buffer.byteLength(text) > 24000) return NextResponse.json({ error: 'REQUEST_TOO_LARGE' }, { status: 413, headers });
    const body = JSON.parse(text);
    if (body.operation === 'exchange') {
      stage = 'exchange';
      const { token } = z.object({ operation: z.literal('exchange'), token: z.string() }).strict().parse(body);
      const result = await exchangeMethodToken(token);
      (await cookies()).set(cookieName(result.session.id), result.accessToken, { httpOnly: true,
        secure: new URL(process.env.PAY_PUBLIC_URL!).protocol === 'https:', sameSite: 'strict', path: '/', maxAge: 1800 });
      return NextResponse.json({ session: await verifiedPublicMethodSession(result.session) }, { headers });
    }
    stage = 'session';
    const session = await authenticated(req);
    if (body.operation === 'capture-context') { stage = 'capture-context'; return NextResponse.json(await methodCaptureContext(session), { headers }); }
    stage = 'save';
    const { token, billTo } = z.object({ operation: z.literal('save'), token: z.string(), billTo: z.unknown() }).strict().parse(body);
    return NextResponse.json({ session: await savePaymentMethod(session, { token, billTo }) }, { headers });
  } catch (error) {
    return failureResponse(error, stage);
  }
}

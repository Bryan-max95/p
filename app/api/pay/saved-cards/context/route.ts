import { NextRequest, NextResponse } from 'next/server';
import { authenticatedSession, assertSameOrigin } from '@/lib/pay/http';
import { createSavedContext } from '@/lib/pay/saved-card-checkout';
import { integrationErrorResponse } from '@/lib/storeganise/webhook';

export const runtime = 'nodejs';
export const maxDuration = 45;
export async function POST(req: NextRequest) {
  try {
    assertSameOrigin(req);
    const session = await authenticatedSession();
    const raw = await req.text();
    if (Buffer.byteLength(raw) > 8000) return NextResponse.json({ error: 'REQUEST_TOO_LARGE' }, { status: 413 });
    return NextResponse.json(await createSavedContext(session, JSON.parse(raw)), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const failure = integrationErrorResponse(error);
    return NextResponse.json({ error: failure.error === 'STOREGANISE_UNAVAILABLE' ? 'SAVED_CARD_CONTEXT_UNAVAILABLE' : failure.error },
      { status: failure.status, headers: { 'Cache-Control': 'no-store' } });
  }
}

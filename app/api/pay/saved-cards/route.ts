import { NextResponse } from 'next/server';
import { authenticatedSession } from '@/lib/pay/http';
import { listCheckoutMethods } from '@/lib/pay/saved-card-checkout';
import { integrationErrorResponse } from '@/lib/storeganise/webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export async function GET() {
  try { return NextResponse.json({ methods: await listCheckoutMethods(await authenticatedSession()) }, { headers: { 'Cache-Control': 'no-store' } }); }
  catch (error) {
    const failure = integrationErrorResponse(error);
    return NextResponse.json({ error: failure.error }, { status: error instanceof Error && /session|Session/.test(error.message) ? 401 : failure.status,
      headers: { 'Cache-Control': 'no-store' } });
  }
}

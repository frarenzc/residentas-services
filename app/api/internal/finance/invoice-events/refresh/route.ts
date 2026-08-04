import { NextRequest, NextResponse } from 'next/server';

import { isInternalRequestAuthorized } from '@/lib/internal-auth';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import { refreshInvoiceEventStatus } from '@/lib/finance/invoice-events';

export const runtime = 'nodejs';

// Internal, bearer-token-only, READ-ONLY refresh of a fiscal document's mirrored
// metadata. It never creates or mutates a document. With the fiscal API flag off
// it returns { status: 'skipped' } and touches nothing.

export async function POST(request: NextRequest) {
  if (!isInternalRequestAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const eventId = String(body.eventId ?? '').trim();
  if (!eventId) {
    return NextResponse.json({ error: 'eventId is required.' }, { status: 400 });
  }

  try {
    const result = await refreshInvoiceEventStatus(getSupabaseAdmin(), eventId, { fetchFn: fetch });
    return NextResponse.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export function GET() {
  return NextResponse.json({ error: 'Method not allowed' }, { status: 405 });
}

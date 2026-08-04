import { NextRequest, NextResponse } from 'next/server';

import { isInternalRequestAuthorized } from '@/lib/internal-auth';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import {
  computePartnerCommissionForPeriod,
  generateCommissionInvoiceEvent,
} from '@/lib/finance/commission-invoices';

export const runtime = 'nodejs';

// Internal, bearer-token-only endpoint for the monthly partner commission
// invoice workflow. `preview` computes the amount from authoritative finance
// records; `generate` enqueues one idempotent commission event (it NEVER calls
// the InvoiceExpress API — the event stays pending for the flag-gated worker).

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

  const action = String(body.action ?? 'preview');
  const partnerId = String(body.partnerId ?? '').trim();
  const period = String(body.period ?? '').trim();
  const includeTest = body.includeTest === true;
  if (!partnerId || !period) {
    return NextResponse.json({ error: 'partnerId and period are required.' }, { status: 400 });
  }

  try {
    const supabase = getSupabaseAdmin();
    if (action === 'generate') {
      const actor = String(body.actor ?? '').trim();
      if (!actor) return NextResponse.json({ error: 'actor is required to generate.' }, { status: 400 });
      const result = await generateCommissionInvoiceEvent(supabase, { partnerId, period, actor, includeTest });
      return NextResponse.json(result);
    }
    const breakdown = await computePartnerCommissionForPeriod(supabase, { partnerId, period, includeTest });
    return NextResponse.json({ breakdown });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

export function GET() {
  return NextResponse.json({ error: 'Method not allowed' }, { status: 405 });
}

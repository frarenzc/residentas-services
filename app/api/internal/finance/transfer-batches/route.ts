import { NextRequest, NextResponse } from 'next/server';

import { isInternalRequestAuthorized } from '@/lib/internal-auth';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import { groupPayablesIntoBatches, createDraftBatches, type BatchablePayable } from '@/lib/finance/batches';

export const runtime = 'nodejs';

// Internal, bearer-token-only transfer-batch creation. This is the single path
// that creates a draft batch, so open refund-recovery adjustments are always
// carried forward and applied (Part 1). It never moves money.

export async function POST(request: NextRequest) {
  if (!isInternalRequestAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: { partnerId?: string; currency?: string };
  try {
    body = (await request.json()) as { partnerId?: string; currency?: string };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const partnerId = String(body.partnerId ?? '').trim();
  const currency = String(body.currency ?? '').trim().toUpperCase();
  if (!partnerId || !currency) {
    return NextResponse.json({ error: 'partnerId and currency are required.' }, { status: 400 });
  }

  try {
    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase
      .from('partner_payables')
      .select('id,partner_id,currency,outstanding_amount_minor,eligibility_status')
      .eq('partner_id', partnerId)
      .eq('currency', currency)
      .eq('eligibility_status', 'eligible')
      .gt('outstanding_amount_minor', 0);
    if (error) return NextResponse.json({ error: error.message }, { status: 400 });

    const payables = (data ?? []) as BatchablePayable[];
    if (payables.length === 0) {
      return NextResponse.json({ error: 'No eligible payables found for this partner.' }, { status: 400 });
    }

    const runKey = new Date().toISOString().replace(/[:.]/g, '-');
    const groups = groupPayablesIntoBatches(payables, runKey);
    const created = await createDraftBatches(supabase, groups);
    return NextResponse.json({ created });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
  }
}

export function GET() {
  return NextResponse.json({ error: 'Method not allowed' }, { status: 405 });
}

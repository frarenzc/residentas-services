import { NextRequest, NextResponse } from 'next/server';

import { isInternalRequestAuthorized } from '@/lib/internal-auth';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import { markPayableEligibleManually } from '@/lib/finance/payables';

export const runtime = 'nodejs';

// Internal, bearer-token-only endpoint for the owner "Mark eligible" override.
// The acting user is supplied by the (already admin-guarded) Hub and recorded in
// the append-only payable status event. No money moves; history is never
// rewritten; a settled payable can never be reopened (enforced in the module).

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

  const payableId = String(body.payableId ?? '').trim();
  const actor = String(body.actor ?? '').trim();
  const reason = String(body.reason ?? '').trim();
  if (!payableId || !actor || !reason) {
    return NextResponse.json({ error: 'payableId, actor and reason are required.' }, { status: 400 });
  }

  try {
    const result = await markPayableEligibleManually(getSupabaseAdmin(), {
      payableId,
      actor,
      reason,
      now: new Date().toISOString(),
    });
    return NextResponse.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

export function GET() {
  return NextResponse.json({ error: 'Method not allowed' }, { status: 405 });
}

import { NextRequest, NextResponse } from 'next/server';

import { isInternalRequestAuthorized } from '@/lib/internal-auth';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import { approveBatch, submitBatchManually, cancelBatch, failBatch } from '@/lib/finance/transfers';
import { completeBatch } from '@/lib/finance/settlements';

export const runtime = 'nodejs';

// Internal, bearer-token-only batch lifecycle transition. Routed through the
// lifecycle helpers so cancel/fail also release any carried-forward refund
// recoveries (Part 1) and complete settles payables. Never moves money.

type Status = 'approved' | 'submitted' | 'completed' | 'failed' | 'cancelled';

export async function POST(request: NextRequest) {
  if (!isInternalRequestAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: { batchId?: string; status?: Status; externalReference?: string };
  try {
    body = (await request.json()) as { batchId?: string; status?: Status; externalReference?: string };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const batchId = String(body.batchId ?? '').trim();
  const status = body.status;
  const ref = String(body.externalReference ?? '').trim();
  if (!batchId || !status) {
    return NextResponse.json({ error: 'batchId and status are required.' }, { status: 400 });
  }

  const now = new Date().toISOString();
  try {
    const supabase = getSupabaseAdmin();
    let result;
    switch (status) {
      case 'approved':
        result = await approveBatch(supabase, batchId, now);
        break;
      case 'submitted':
        if (!ref) return NextResponse.json({ error: 'Payment reference is required to submit.' }, { status: 400 });
        result = await submitBatchManually(supabase, batchId, ref, now);
        break;
      case 'completed':
        result = await completeBatch(supabase, batchId, now);
        break;
      case 'failed':
        result = await failBatch(supabase, batchId, now);
        break;
      case 'cancelled':
        result = await cancelBatch(supabase, batchId, now);
        break;
      default:
        return NextResponse.json({ error: 'Unsupported status.' }, { status: 400 });
    }
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 });
  }
}

export function GET() {
  return NextResponse.json({ error: 'Method not allowed' }, { status: 405 });
}

import { NextRequest, NextResponse } from 'next/server';

import { isInternalRequestAuthorized } from '@/lib/internal-auth';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import {
  createFinancePartner,
  updatePartnerConfig,
  type NewPartnerInput,
  type PartnerConfigPatch,
} from '@/lib/finance/partners';

export const runtime = 'nodejs';

// Internal, bearer-token-only partner administration. Only mutable operational
// configuration is writable here; financial history is never touched, and
// partners are soft-disabled (active=false) rather than deleted, so referential
// and audit integrity with historic records is preserved.

export async function POST(request: NextRequest) {
  if (!isInternalRequestAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  let body: NewPartnerInput;
  try {
    body = (await request.json()) as NewPartnerInput;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }
  try {
    const partner = await createFinancePartner(getSupabaseAdmin(), body);
    return NextResponse.json({ partner });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
}

export async function PATCH(request: NextRequest) {
  if (!isInternalRequestAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  let body: { partnerId?: string; patch?: PartnerConfigPatch };
  try {
    body = (await request.json()) as { partnerId?: string; patch?: PartnerConfigPatch };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }
  const partnerId = String(body.partnerId ?? '').trim();
  if (!partnerId || !body.patch) {
    return NextResponse.json({ error: 'partnerId and patch are required.' }, { status: 400 });
  }
  try {
    const partner = await updatePartnerConfig(getSupabaseAdmin(), partnerId, body.patch);
    return NextResponse.json({ partner });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
}

export function GET() {
  return NextResponse.json({ error: 'Method not allowed' }, { status: 405 });
}

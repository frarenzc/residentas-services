import { NextRequest, NextResponse } from 'next/server';

import { isInternalRequestAuthorized } from '@/lib/internal-auth';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import {
  createPartnerMapping,
  updatePartnerMapping,
  type MappingConfigPatch,
  type NewMappingInput,
} from '@/lib/finance/partners';

export const runtime = 'nodejs';

// Internal, bearer-token-only partner mapping administration. Mappings decide
// how a booking resolves to a finance partner. They are soft-disabled via
// active=false, never deleted, so a historical snapshot's resolution stays
// auditable. Changing a mapping never touches existing snapshots.

export async function POST(request: NextRequest) {
  if (!isInternalRequestAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  let body: NewMappingInput;
  try {
    body = (await request.json()) as NewMappingInput;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }
  try {
    const mapping = await createPartnerMapping(getSupabaseAdmin(), body);
    return NextResponse.json({ mapping });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
}

export async function PATCH(request: NextRequest) {
  if (!isInternalRequestAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  let body: { mappingId?: string; patch?: MappingConfigPatch };
  try {
    body = (await request.json()) as { mappingId?: string; patch?: MappingConfigPatch };
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }
  const mappingId = String(body.mappingId ?? '').trim();
  if (!mappingId || !body.patch) {
    return NextResponse.json({ error: 'mappingId and patch are required.' }, { status: 400 });
  }
  try {
    const mapping = await updatePartnerMapping(getSupabaseAdmin(), mappingId, body.patch);
    return NextResponse.json({ mapping });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
}

export function GET() {
  return NextResponse.json({ error: 'Method not allowed' }, { status: 405 });
}

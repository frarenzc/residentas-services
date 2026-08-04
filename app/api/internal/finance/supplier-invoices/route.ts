import { NextRequest, NextResponse } from 'next/server';

import { isInternalRequestAuthorized } from '@/lib/internal-auth';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import { recordSupplierInvoice, recordSupplierPayment } from '@/lib/finance/supplier-invoices';

export const runtime = 'nodejs';

// Internal, bearer-token-only recording of a partner (supplier) invoice received
// by Residentas, and of the external payment accounting makes outside Residentas.
// Never sends anything to InvoiceExpress and never moves money.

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

  const action = String(body.action ?? '');
  const payableId = String(body.payableId ?? '').trim();
  if (!payableId) return NextResponse.json({ error: 'payableId is required.' }, { status: 400 });

  try {
    const supabase = getSupabaseAdmin();
    if (action === 'invoice') {
      const result = await recordSupplierInvoice(supabase, {
        payableId,
        invoiceNumber: String(body.invoiceNumber ?? ''),
        invoiceDate: String(body.invoiceDate ?? ''),
        amountMinor: Number(body.amountMinor ?? 0),
        notes: body.notes ? String(body.notes) : null,
      });
      return NextResponse.json(result);
    }
    if (action === 'payment') {
      const result = await recordSupplierPayment(supabase, {
        payableId,
        paymentReference: String(body.paymentReference ?? ''),
        paymentDate: String(body.paymentDate ?? new Date().toISOString()),
        amountPaidMinor: Number(body.amountPaidMinor ?? 0),
        actor: String(body.actor ?? ''),
        notes: body.notes ? String(body.notes) : null,
      });
      return NextResponse.json(result);
    }
    return NextResponse.json({ error: 'action must be "invoice" or "payment".' }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
}

export function GET() {
  return NextResponse.json({ error: 'Method not allowed' }, { status: 405 });
}

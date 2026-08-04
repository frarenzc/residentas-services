import type { SupabaseClient } from '@supabase/supabase-js';

// Phase 4C: supplier invoice + external payment recording.
//
// A partner (supplier) invoices Residentas for the FULL service value. Residentas
// RECORDS that received invoice and, later, records the payment accounting makes
// OUTSIDE Residentas. No money is moved here: these are bookkeeping updates on
// the existing partner_payables row (new columns added in
// 202608040001_supplier_payable_model.sql). Supplier invoices are NEVER sent to
// InvoiceExpress.

export type SupplierInvoiceInput = {
  payableId: string;
  invoiceNumber: string;
  invoiceDate: string; // YYYY-MM-DD
  amountMinor: number; // for discrepancy display only; never overwrites the payable
  notes?: string | null;
};

export type SupplierInvoiceResult = {
  payableId: string;
  supplierInvoiceNumber: string;
  supplierPayableMinor: number;
  invoiceAmountMinor: number;
  /** invoiceAmount − supplier payable. Non-zero surfaces a discrepancy; never auto-corrected. */
  discrepancyMinor: number;
};

/** Record the supplier invoice received from the partner against its payable. */
export async function recordSupplierInvoice(
  supabase: SupabaseClient,
  input: SupplierInvoiceInput,
): Promise<SupplierInvoiceResult> {
  const number = (input.invoiceNumber ?? '').trim();
  if (!number) throw new Error('A supplier invoice number is required.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test((input.invoiceDate ?? '').trim())) {
    throw new Error('Supplier invoice date must be YYYY-MM-DD.');
  }
  if (!Number.isInteger(input.amountMinor) || input.amountMinor < 0) {
    throw new Error('Supplier invoice amount must be a non-negative integer minor-unit value.');
  }

  const current = await supabase
    .from('partner_payables')
    .select('payable_amount_minor,supplier_payment_status')
    .eq('id', input.payableId)
    .maybeSingle();
  if (current.error) throw new Error(`Payable lookup failed: ${current.error.message}`);
  if (!current.data) throw new Error(`Partner payable ${input.payableId} not found.`);
  const supplierPayableMinor = Number(current.data.payable_amount_minor ?? 0);

  // Only advance an 'unpaid' status to 'invoiced'; never regress a paid/scheduled row.
  const nextStatus = current.data.supplier_payment_status === 'unpaid' ? 'invoiced' : current.data.supplier_payment_status;

  const { error } = await supabase
    .from('partner_payables')
    .update({
      supplier_invoice_number: number,
      supplier_invoice_date: input.invoiceDate.trim(),
      supplier_payment_status: nextStatus,
      supplier_notes: input.notes?.trim() || null,
    })
    .eq('id', input.payableId);
  if (error) throw new Error(`Supplier invoice recording failed: ${error.message}`);

  return {
    payableId: input.payableId,
    supplierInvoiceNumber: number,
    supplierPayableMinor,
    invoiceAmountMinor: input.amountMinor,
    discrepancyMinor: input.amountMinor - supplierPayableMinor,
  };
}

export type SupplierPaymentInput = {
  payableId: string;
  paymentReference: string;
  paymentDate: string; // ISO
  amountPaidMinor: number;
  actor: string;
  notes?: string | null;
};

export type SupplierPaymentResult = {
  payableId: string;
  supplierPaymentReference: string;
  amountPaidMinor: number;
  supplierPayableMinor: number;
  outstandingMinor: number;
};

/**
 * Record an EXTERNAL supplier payment made by accounting outside Residentas.
 * This only records the fact (reference, date, amount, actor). It never calls
 * Stripe, a bank, or any payment API, and never moves money.
 */
export async function recordSupplierPayment(
  supabase: SupabaseClient,
  input: SupplierPaymentInput,
): Promise<SupplierPaymentResult> {
  const reference = (input.paymentReference ?? '').trim();
  const actor = (input.actor ?? '').trim();
  if (!reference) throw new Error('An external payment reference is required.');
  if (!actor) throw new Error('An acting user is required to record a supplier payment.');
  if (!Number.isInteger(input.amountPaidMinor) || input.amountPaidMinor <= 0) {
    throw new Error('Amount paid must be a positive integer minor-unit value.');
  }

  const current = await supabase
    .from('partner_payables')
    .select('payable_amount_minor')
    .eq('id', input.payableId)
    .maybeSingle();
  if (current.error) throw new Error(`Payable lookup failed: ${current.error.message}`);
  if (!current.data) throw new Error(`Partner payable ${input.payableId} not found.`);
  const supplierPayableMinor = Number(current.data.payable_amount_minor ?? 0);

  const { error } = await supabase
    .from('partner_payables')
    .update({
      supplier_payment_status: 'paid',
      supplier_payment_reference: reference,
      supplier_payment_date: new Date(input.paymentDate).toISOString(),
      supplier_notes: input.notes?.trim() || null,
    })
    .eq('id', input.payableId);
  if (error) throw new Error(`Supplier payment recording failed: ${error.message}`);

  return {
    payableId: input.payableId,
    supplierPaymentReference: reference,
    amountPaidMinor: input.amountPaidMinor,
    supplierPayableMinor,
    outstandingMinor: Math.max(0, supplierPayableMinor - input.amountPaidMinor),
  };
}

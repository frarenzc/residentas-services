import type { SupabaseClient } from '@supabase/supabase-js';

import { buildInitialLedgerEntries } from '@/lib/finance/ledger';
import { calculateTransferMoneyBreakdown } from '@/lib/finance/money';
import { resolvePartner } from '@/lib/finance/partner-resolution';

export type PaidBookingFinanceInput = {
  bookingRef: string;
  stripeAccountKey: string;
  checkoutSessionId: string;
  paymentIntentId: string;
  chargeId: string | null;
  currency: string;
  grossAmountMinor: number;
  serviceType: string | null;
  propertyCode: string | null;
  paymentStatus: string;
  paidAt: string;
  isTest: boolean;
  sourceEventId: string;
  metadata?: Record<string, unknown>;
};

type FinanceRpcRow = {
  snapshot_id: string;
  snapshot_created: boolean;
  ledger_entries_created: number;
};

export type FinanceRecordResult = {
  snapshotId: string;
  snapshotCreated: boolean;
  ledgerEntriesCreated: number;
  // Phase 6 wiring: exposed so the caller can create the partner payable and
  // enqueue the guest invoice event without re-resolving or re-reading.
  partnerId: string;
  bookingRef: string;
  currency: string;
  grossAmountMinor: number;
  commissionAmountMinor: number;
};

function requireValue(value: string | null | undefined, label: string): string {
  const clean = value?.trim() ?? '';
  if (!clean) throw new Error(`${label} is required for financial snapshot.`);
  return clean;
}

export async function recordInitialFinanceForPaidBooking(
  supabase: SupabaseClient,
  input: PaidBookingFinanceInput,
): Promise<FinanceRecordResult> {
  const bookingRef = requireValue(input.bookingRef, 'bookingRef');
  const stripeAccountKey = requireValue(input.stripeAccountKey, 'stripeAccountKey');
  const checkoutSessionId = requireValue(input.checkoutSessionId, 'checkoutSessionId');
  const paymentIntentId = requireValue(input.paymentIntentId, 'paymentIntentId');
  const paidAt = requireValue(input.paidAt, 'paidAt');
  const sourceEventId = requireValue(input.sourceEventId, 'sourceEventId');

  // Phase 5.1 Slice 3: resolve the partner from the trusted booking context and
  // read the commission rate from configuration. This is only reached on the
  // finance-enabled path; a missing/ambiguous/inactive partner throws so Stripe
  // retries rather than silently persisting a wrong rate. Checkout and Stripe
  // account routing are untouched.
  const hotel = input.metadata && typeof input.metadata.hotel === 'string' ? input.metadata.hotel : null;
  const resolution = await resolvePartner(supabase, {
    propertyCode: input.propertyCode,
    serviceType: input.serviceType,
    stripeAccountKey: input.stripeAccountKey,
    hotel,
    now: input.paidAt,
  });

  const breakdown = calculateTransferMoneyBreakdown(
    input.grossAmountMinor,
    input.currency,
    resolution.commissionBps,
  );

  const snapshot = {
    booking_ref: bookingRef,
    snapshot_version: 1,
    stripe_account_key: stripeAccountKey,
    stripe_checkout_session_id: checkoutSessionId,
    stripe_payment_intent_id: paymentIntentId,
    stripe_charge_id: input.chargeId,
    currency: breakdown.currency,
    gross_amount_minor: breakdown.grossAmountMinor,
    commission_rate_bps: breakdown.commissionRateBps,
    commission_amount_minor: breakdown.commissionAmountMinor,
    partner_amount_minor: breakdown.partnerAmountMinor,
    service_type: input.serviceType,
    property_code: input.propertyCode,
    partner_id: resolution.partner.id,
    payment_status: input.paymentStatus,
    paid_at: paidAt,
    is_test: input.isTest,
    source_event_id: sourceEventId,
    metadata: {
      ...(input.metadata ?? {}),
      financeSlice: '5.1-slice-3',
      partnerId: resolution.partner.id,
      partnerCode: resolution.partner.partner_code,
      commissionRateBps: resolution.commissionBps,
      commissionSource: resolution.commissionSource,
    },
  };

  const ledgerEntries = buildInitialLedgerEntries({
    bookingRef,
    stripeAccountKey,
    checkoutSessionId,
    paymentIntentId,
    sourceEventId,
    occurredAt: paidAt,
    currency: breakdown.currency,
    grossAmountMinor: breakdown.grossAmountMinor,
    commissionAmountMinor: breakdown.commissionAmountMinor,
    partnerAmountMinor: breakdown.partnerAmountMinor,
    partnerId: resolution.partner.id,
    commissionRateBps: resolution.commissionBps,
  });

  const { data, error } = await supabase.rpc('record_initial_finance_records', {
    p_snapshot: snapshot,
    p_ledger_entries: ledgerEntries,
  });

  if (error) {
    throw new Error(`Finance snapshot/ledger write failed: ${error.message}`);
  }

  const row = Array.isArray(data) ? (data[0] as FinanceRpcRow | undefined) : (data as FinanceRpcRow | null);
  if (!row?.snapshot_id) {
    throw new Error('Finance snapshot RPC returned no snapshot id.');
  }

  return {
    snapshotId: row.snapshot_id,
    snapshotCreated: Boolean(row.snapshot_created),
    ledgerEntriesCreated: Number(row.ledger_entries_created ?? 0),
    partnerId: resolution.partner.id,
    bookingRef,
    currency: breakdown.currency,
    grossAmountMinor: breakdown.grossAmountMinor,
    commissionAmountMinor: breakdown.commissionAmountMinor,
  };
}


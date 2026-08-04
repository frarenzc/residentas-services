import type { SupabaseClient } from '@supabase/supabase-js';
import type Stripe from 'stripe';

import { normalizeCurrency } from '@/lib/finance/money';
import { enqueueGuestCreditNote } from '@/lib/finance/invoice-events';

// Phase 5.1 Slice 6: refund accounting.
//
// Refunds never mutate the snapshot, a payable, or existing ledger entries.
// Everything is a NEW append-only record. Commission is reduced proportionally.
// The partner's unsettled portion is offset by a REFUND_ADJUSTMENT; a portion
// already paid out becomes a transfer reversal (if available) or, by default, a
// negative balance recovered from future payouts.

export type RefundAccountingInput = {
  grossAmountMinor: number;
  commissionAmountMinor: number;
  alreadyRefundedMinor: number;
  payableOutstandingMinor: number;
  refundAmountMinor: number;
  /** Reversal is unavailable by default (manual transfers, no Connect). */
  reversalAvailable?: boolean;
};

export type RefundAccounting = {
  refundAmountMinor: number;
  commissionReductionMinor: number;
  partnerReductionMinor: number;
  /** Offsets the still-unsettled owed amount. */
  payableAdjustmentMinor: number;
  /** Amount already paid to the partner that a reversal would claw back. */
  reversalMinor: number;
  /** Amount already paid that must be recovered from future payouts. */
  negativeBalanceMinor: number;
  remainingRefundableMinor: number;
};

function assertInt(value: number, label: string): number {
  if (!Number.isInteger(value)) throw new Error(`${label} must be an integer minor-unit value.`);
  return value;
}

/**
 * Pure refund accounting split. Deterministic integer minor-unit math.
 * Rejects a refund that exceeds the remaining refundable amount.
 */
export function computeRefundAccounting(input: RefundAccountingInput): RefundAccounting {
  const gross = assertInt(input.grossAmountMinor, 'grossAmountMinor');
  const commission = assertInt(input.commissionAmountMinor, 'commissionAmountMinor');
  const alreadyRefunded = assertInt(input.alreadyRefundedMinor, 'alreadyRefundedMinor');
  const outstanding = assertInt(input.payableOutstandingMinor, 'payableOutstandingMinor');
  const refund = assertInt(input.refundAmountMinor, 'refundAmountMinor');

  if (gross <= 0) throw new Error('Gross amount must be positive.');
  if (commission < 0 || commission > gross) throw new Error('Commission must be within [0, gross].');
  if (alreadyRefunded < 0 || outstanding < 0) throw new Error('Amounts cannot be negative.');
  if (refund <= 0) throw new Error('Refund amount must be positive.');

  const remainingRefundableBefore = gross - alreadyRefunded;
  if (refund > remainingRefundableBefore) {
    throw new Error('Refund exceeds the remaining refundable amount for this charge.');
  }

  // Commission RECEIVABLE reverses proportionally to its share of gross (the
  // partner no longer owes commission on the refunded portion). Reported/ledgered
  // separately; it does NOT reduce the supplier payable.
  const commissionReduction = Math.round((refund * commission) / gross);
  // Phase 4B: the supplier payable is the FULL gross service value, so a refund
  // reduces the supplier obligation by the full refund amount (not the old net).
  const partnerReduction = refund;

  const payableAdjustment = Math.min(partnerReduction, outstanding);
  const alreadyPaid = partnerReduction - payableAdjustment;

  const reversalAvailable = Boolean(input.reversalAvailable);
  const reversalMinor = alreadyPaid > 0 && reversalAvailable ? alreadyPaid : 0;
  const negativeBalanceMinor = alreadyPaid > 0 && !reversalAvailable ? alreadyPaid : 0;

  return {
    refundAmountMinor: refund,
    commissionReductionMinor: commissionReduction,
    partnerReductionMinor: partnerReduction,
    payableAdjustmentMinor: payableAdjustment,
    reversalMinor,
    negativeBalanceMinor,
    remainingRefundableMinor: remainingRefundableBefore - refund,
  };
}

export type RefundContext = {
  financialSnapshotId: string;
  partnerId: string | null;
  bookingRef: string | null;
  currency: string;
  stripeRefundId: string;
  stripeChargeId: string | null;
  stripeAccountKey: string;
  reason: string | null;
  sourceEventId: string;
  occurredAt: string;
};

type Ledger = Record<string, unknown>;

/** Build the append-only persistence payload from the accounting + context. */
export function buildRefundPersistence(acc: RefundAccounting, ctx: RefundContext) {
  const currency = normalizeCurrency(ctx.currency);
  const base = {
    booking_ref: ctx.bookingRef,
    financial_snapshot_id: ctx.financialSnapshotId,
    partner_id: ctx.partnerId,
    currency,
    stripe_account_key: ctx.stripeAccountKey,
    stripe_object_id: ctx.stripeRefundId,
    source_event_id: ctx.sourceEventId,
    occurred_at: ctx.occurredAt,
  };

  const ledgerEntries: Ledger[] = [
    {
      ...base,
      event_type: 'REFUND_CREATED',
      direction: 'debit',
      amount_minor: acc.refundAmountMinor,
      idempotency_key: `refund:${ctx.stripeRefundId}:created`,
      metadata: {
        commissionReductionMinor: acc.commissionReductionMinor,
        partnerReductionMinor: acc.partnerReductionMinor,
      },
    },
  ];

  const adjustments: Ledger[] = [];
  if (acc.payableAdjustmentMinor > 0) {
    adjustments.push({
      partner_id: ctx.partnerId,
      financial_snapshot_id: ctx.financialSnapshotId,
      adjustment_type: 'REFUND_ADJUSTMENT',
      direction: 'debit',
      amount_minor: acc.payableAdjustmentMinor,
      currency,
      reason: 'refund reduces unsettled partner payable',
      idempotency_key: `refund:${ctx.stripeRefundId}:payable-adjustment`,
      occurred_at: ctx.occurredAt,
    });
  }

  let reversal: Ledger | null = null;
  if (acc.reversalMinor > 0) {
    adjustments.push({
      partner_id: ctx.partnerId,
      financial_snapshot_id: ctx.financialSnapshotId,
      adjustment_type: 'TRANSFER_REVERSAL',
      direction: 'debit',
      amount_minor: acc.reversalMinor,
      currency,
      reason: 'reversal of already-paid partner amount',
      idempotency_key: `refund:${ctx.stripeRefundId}:reversal-adjustment`,
      occurred_at: ctx.occurredAt,
    });
    ledgerEntries.push({
      ...base,
      event_type: 'PARTNER_TRANSFER_REVERSED',
      direction: 'debit',
      amount_minor: acc.reversalMinor,
      idempotency_key: `refund:${ctx.stripeRefundId}:reversal`,
      metadata: { note: 'transfer reversal recorded' },
    });
    reversal = {
      financial_snapshot_id: ctx.financialSnapshotId,
      partner_id: ctx.partnerId,
      amount_minor: acc.reversalMinor,
      currency,
      status: 'recorded',
      reason: 'refund reversal',
      idempotency_key: `refund:${ctx.stripeRefundId}:reversal-record`,
      occurred_at: ctx.occurredAt,
    };
  }

  if (acc.negativeBalanceMinor > 0) {
    adjustments.push({
      partner_id: ctx.partnerId,
      financial_snapshot_id: ctx.financialSnapshotId,
      adjustment_type: 'PARTNER_DEBIT',
      direction: 'debit',
      amount_minor: acc.negativeBalanceMinor,
      currency,
      reason: 'already-paid amount to recover from future payouts (reversal unavailable)',
      idempotency_key: `refund:${ctx.stripeRefundId}:negative-balance`,
      occurred_at: ctx.occurredAt,
    });
    ledgerEntries.push({
      ...base,
      event_type: 'PARTNER_NEGATIVE_BALANCE_CREATED',
      direction: 'debit',
      amount_minor: acc.negativeBalanceMinor,
      idempotency_key: `refund:${ctx.stripeRefundId}:negative-balance`,
      metadata: { recovery: 'future_payout' },
    });
    // A reversal row documenting that reversal was not possible.
    reversal = {
      financial_snapshot_id: ctx.financialSnapshotId,
      partner_id: ctx.partnerId,
      amount_minor: acc.negativeBalanceMinor,
      currency,
      status: 'unavailable',
      reason: 'reversal unavailable; recovered via negative balance',
      idempotency_key: `refund:${ctx.stripeRefundId}:reversal-unavailable`,
      occurred_at: ctx.occurredAt,
    };
  }

  const refund = {
    booking_ref: ctx.bookingRef,
    financial_snapshot_id: ctx.financialSnapshotId,
    partner_id: ctx.partnerId,
    stripe_refund_id: ctx.stripeRefundId,
    stripe_charge_id: ctx.stripeChargeId,
    amount_minor: acc.refundAmountMinor,
    currency,
    status: 'succeeded',
    reason: ctx.reason,
    source_event_id: ctx.sourceEventId,
  };

  return { refund, ledgerEntries, adjustments, reversal };
}

export type RefundRecordResult = { refundId: string; refundCreated: boolean };

/** Persist a refund and its append-only effects idempotently. */
export async function recordRefund(
  supabase: SupabaseClient,
  acc: RefundAccounting,
  ctx: RefundContext,
): Promise<RefundRecordResult> {
  const payload = buildRefundPersistence(acc, ctx);

  const { data, error } = await supabase.rpc('record_finance_refund', {
    p_refund: payload.refund,
    p_ledger_entries: payload.ledgerEntries,
    p_adjustments: payload.adjustments,
    p_reversal: payload.reversal,
  });
  if (error) {
    throw new Error(`Refund record failed: ${error.message}`);
  }
  const row = Array.isArray(data)
    ? (data[0] as { refund_id?: string; refund_created?: boolean } | undefined)
    : (data as { refund_id?: string; refund_created?: boolean } | null);
  if (!row?.refund_id) {
    throw new Error('Refund RPC returned no refund id.');
  }
  return { refundId: row.refund_id, refundCreated: Boolean(row.refund_created) };
}

// ---- Webhook handler -------------------------------------------------------

export type RefundDescriptor = {
  stripeRefundId: string;
  stripeChargeId: string | null;
  amountMinor: number;
  currency: string;
  reason: string | null;
  status: string;
};

/** Normalise a refund-related Stripe event into a single refund descriptor. */
export function extractRefund(event: Stripe.Event): RefundDescriptor | null {
  const object = event.data.object as unknown as Record<string, unknown>;

  if (event.type === 'charge.refunded') {
    const charge = object as unknown as Stripe.Charge;
    const latest = charge.refunds?.data?.[0];
    if (!latest) return null;
    return {
      stripeRefundId: latest.id,
      stripeChargeId: charge.id,
      amountMinor: latest.amount,
      currency: (latest.currency ?? charge.currency ?? 'eur').toUpperCase(),
      reason: latest.reason ?? null,
      status: latest.status ?? 'succeeded',
    };
  }

  // refund.created / refund.updated
  const refund = object as unknown as Stripe.Refund;
  if (!refund.id) return null;
  return {
    stripeRefundId: refund.id,
    stripeChargeId: typeof refund.charge === 'string' ? refund.charge : refund.charge?.id ?? null,
    amountMinor: refund.amount,
    currency: (refund.currency ?? 'eur').toUpperCase(),
    reason: refund.reason ?? null,
    status: refund.status ?? 'succeeded',
  };
}

export type RefundEventOutcome =
  | { ignored: true; reason: string }
  | { ignored: false; refundId: string; refundCreated: boolean };

async function readOriginalInvoiceAndBookingContext(
  supabase: SupabaseClient,
  financialSnapshotId: string,
  bookingRef: string | null,
) {
  const invoiceResult = await supabase
    .from('invoice_events')
    .select('external_document_id,external_document_number')
    .eq('financial_snapshot_id', financialSnapshotId)
    .eq('event_type', 'GUEST_INVOICE_REQUIRED')
    .maybeSingle();

  const bookingResult = bookingRef
    ? await supabase
        .from('bookings')
        .select('guest,email,phone,hotel,type,property_code,arrival,departure,arrivalTime,pickupTime')
        .eq('ref', bookingRef)
        .maybeSingle()
    : { data: null, error: null };

  return {
    invoice: invoiceResult.error ? null : (invoiceResult.data as { external_document_id: string | null; external_document_number: string | null } | null),
    booking: bookingResult.error
      ? null
      : (bookingResult.data as
          | {
              guest: string | null;
              email: string | null;
              phone: string | null;
              hotel: string | null;
              type: string | null;
              property_code: string | null;
              arrival: string | null;
              departure: string | null;
              arrivalTime: string | null;
              pickupTime: string | null;
            }
          | null),
  };
}

/**
 * Resolve the snapshot for a refund event and record the refund. Returns an
 * ignore outcome (never throws) for non-actionable events; throws only on a
 * genuine processing failure so Stripe can retry.
 */
export async function handleRefundEvent(
  supabase: SupabaseClient,
  event: Stripe.Event,
  accountKey: string,
): Promise<RefundEventOutcome> {
  const descriptor = extractRefund(event);
  if (!descriptor) return { ignored: true, reason: 'no refund object in event' };
  if (descriptor.status !== 'succeeded') return { ignored: true, reason: `refund status ${descriptor.status}` };
  if (!descriptor.stripeChargeId) return { ignored: true, reason: 'refund has no charge id' };

  const snapshotResult = await supabase
    .from('financial_snapshots')
    .select('id,booking_ref,partner_id,currency,gross_amount_minor,commission_amount_minor')
    .eq('stripe_charge_id', descriptor.stripeChargeId)
    .maybeSingle();
  if (snapshotResult.error) {
    throw new Error(`Refund snapshot lookup failed: ${snapshotResult.error.message}`);
  }
  const snapshot = snapshotResult.data as
    | {
        id: string;
        booking_ref: string | null;
        partner_id: string | null;
        currency: string;
        gross_amount_minor: number;
        commission_amount_minor: number;
      }
    | null;
  if (!snapshot) return { ignored: true, reason: 'no financial snapshot for charge' };

  const payableResult = await supabase
    .from('partner_payables')
    .select('outstanding_amount_minor')
    .eq('financial_snapshot_id', snapshot.id)
    .maybeSingle();
  if (payableResult.error) {
    throw new Error(`Refund payable lookup failed: ${payableResult.error.message}`);
  }
  const outstanding = (payableResult.data as { outstanding_amount_minor: number } | null)?.outstanding_amount_minor ?? 0;

  const priorResult = await supabase
    .from('finance_refunds')
    .select('id,amount_minor,stripe_refund_id')
    .eq('financial_snapshot_id', snapshot.id);
  if (priorResult.error) {
    throw new Error(`Refund history lookup failed: ${priorResult.error.message}`);
  }
  const priorRefunds =
    (priorResult.data as Array<{ id: string; amount_minor: number; stripe_refund_id: string | null }> | null) ?? [];

  // Idempotency across Stripe's multiple events for ONE refund. A single refund
  // emits refund.created, charge.refunded and refund.updated (plus retries); if
  // this stripe_refund_id is already recorded, do nothing further. Without this,
  // the sibling events see the just-recorded amount in `alreadyRefunded` and
  // wrongly throw "exceeds refundable", returning 500 and forcing endless Stripe
  // retries.
  const existing = priorRefunds.find((r) => r.stripe_refund_id === descriptor.stripeRefundId);
  if (existing) {
    return { ignored: false, refundId: existing.id, refundCreated: false };
  }

  // Prior refunds EXCLUDING this one, for the remaining-refundable check.
  const alreadyRefunded = priorRefunds
    .filter((r) => r.stripe_refund_id !== descriptor.stripeRefundId)
    .reduce((sum, row) => sum + row.amount_minor, 0);

  const accounting = computeRefundAccounting({
    grossAmountMinor: snapshot.gross_amount_minor,
    commissionAmountMinor: snapshot.commission_amount_minor,
    alreadyRefundedMinor: alreadyRefunded,
    payableOutstandingMinor: outstanding,
    refundAmountMinor: descriptor.amountMinor,
    reversalAvailable: false, // manual transfers: reversal not automated
  });

  const result = await recordRefund(supabase, accounting, {
    financialSnapshotId: snapshot.id,
    partnerId: snapshot.partner_id,
    bookingRef: snapshot.booking_ref,
    currency: snapshot.currency,
    stripeRefundId: descriptor.stripeRefundId,
    stripeChargeId: descriptor.stripeChargeId,
    stripeAccountKey: accountKey,
    reason: descriptor.reason,
    sourceEventId: event.id,
    occurredAt: new Date((event.created ?? 0) * 1000 || Date.parse(new Date().toISOString())).toISOString(),
  });

  // Refund → InvoiceExpress credit-note event. Flag-gated
  // (INVOICEEXPRESS_EVENTS_ENABLED, default off) and best-effort so a queue
  // issue never fails refund accounting that is already recorded.
  if (result.refundCreated) {
    try {
      const context = await readOriginalInvoiceAndBookingContext(supabase, snapshot.id, snapshot.booking_ref);
      await enqueueGuestCreditNote(supabase, {
        refundId: result.refundId,
        financialSnapshotId: snapshot.id,
        bookingRef: snapshot.booking_ref,
        amountMinor: descriptor.amountMinor,
        currency: snapshot.currency,
        refundReason: descriptor.reason,
        originalInvoiceId: context.invoice?.external_document_id ?? null,
        originalInvoiceNumber: context.invoice?.external_document_number ?? null,
        customer: context.booking
          ? {
              name: context.booking.guest,
              email: context.booking.email,
              phone: context.booking.phone,
              taxNumber: null,
            }
          : null,
        service: context.booking
          ? {
              serviceType: context.booking.type,
              property: context.booking.hotel,
              propertyCode: context.booking.property_code,
              serviceDate: context.booking.arrival ?? context.booking.departure,
              serviceTime: context.booking.arrivalTime ?? context.booking.pickupTime,
            }
          : null,
        metadata: {
          stripeRefundId: descriptor.stripeRefundId,
          stripeChargeId: descriptor.stripeChargeId,
        },
      });
    } catch {
      // Non-fatal: the refund is recorded; the credit-note event can be retried.
    }
  }

  return { ignored: false, refundId: result.refundId, refundCreated: result.refundCreated };
}

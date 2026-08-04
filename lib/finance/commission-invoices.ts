import type { SupabaseClient } from '@supabase/supabase-js';

import { normalizeCurrency } from '@/lib/finance/money';
import { commissionInvoiceKey } from '@/lib/invoiceexpress/idempotency';

// Part 2C: monthly partner commission invoicing (controlled staff workflow).
//
// Residentas issues a commission invoice to a partner for its commission
// (normally 20%) over an accounting period (a calendar month). The amount is
// computed from AUTHORITATIVE finance records — never from UI state — and the
// generation step is an explicit, idempotent staff action that enqueues one
// PARTNER_COMMISSION_INVOICE_REQUIRED event per (partner, period).
//
// This module NEVER calls the InvoiceExpress API and NEVER generates a fiscal
// number: it only records the intent as a durable, inspectable queue event that
// stays pending until the (separately flag-gated) worker submits it.

/** A period is a calendar month, identified as "YYYY-MM" (e.g. "2026-07"). */
const PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

export type PeriodBounds = { period: string; startIso: string; endIso: string; label: string };

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** Parse "YYYY-MM" into a half-open UTC range [start, end). Throws on garbage. */
export function periodBounds(period: string): PeriodBounds {
  const match = PERIOD_RE.exec((period ?? '').trim());
  if (!match) {
    throw new Error('Accounting period must be a calendar month in YYYY-MM form.');
  }
  const year = Number(match[1]);
  const month = Number(match[2]); // 1-12
  const start = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)); // first day of next month
  return {
    period: `${match[1]}-${match[2]}`,
    startIso: start.toISOString(),
    endIso: end.toISOString(),
    label: `${MONTHS[month - 1]} ${year}`,
  };
}

type SnapshotRow = {
  id: string;
  booking_ref: string | null;
  currency: string;
  gross_amount_minor: number;
  commission_amount_minor: number;
  paid_at: string;
  is_test: boolean;
};

type RefundRow = {
  financial_snapshot_id: string;
  amount_minor: number;
  status: string;
};

export type CommissionLine = {
  snapshotId: string;
  bookingRef: string | null;
  grossAmountMinor: number;
  commissionAmountMinor: number;
  refundedGrossMinor: number;
  refundedCommissionMinor: number;
  netCommissionMinor: number;
};

export type CommissionBreakdown = {
  partnerId: string;
  period: string;
  periodLabel: string;
  currency: string | null;
  qualifyingCount: number;
  grossServiceValueMinor: number;
  commissionGrossMinor: number;
  refundedCommissionMinor: number;
  /** Final amount to invoice = commissionGross − refundedCommission. */
  finalCommissionMinor: number;
  /** True when snapshots in the period used more than one currency (blocks a single invoice). */
  mixedCurrency: boolean;
  includeTest: boolean;
  lines: CommissionLine[];
  idempotencyKey: string;
};

/** Proportional commission clawback for a partial/whole refund on a snapshot. */
function refundedCommissionFor(snapshot: SnapshotRow, refundedGrossMinor: number): number {
  if (refundedGrossMinor <= 0 || snapshot.gross_amount_minor <= 0) return 0;
  const capped = Math.min(refundedGrossMinor, snapshot.gross_amount_minor);
  // Round half-up in minor units; never exceed the snapshot's commission.
  const share = Math.floor((snapshot.commission_amount_minor * capped + snapshot.gross_amount_minor / 2) / snapshot.gross_amount_minor);
  return Math.min(share, snapshot.commission_amount_minor);
}

/**
 * Compute a partner's commission for an accounting period from authoritative
 * finance records: sum of snapshot commission, less the proportional commission
 * on any refunds against those snapshots. Test snapshots are excluded unless
 * `includeTest` is set (used for safe local/test validation).
 */
export async function computePartnerCommissionForPeriod(
  supabase: SupabaseClient,
  args: { partnerId: string; period: string; includeTest?: boolean },
): Promise<CommissionBreakdown> {
  const bounds = periodBounds(args.period);
  const includeTest = Boolean(args.includeTest);

  let query = supabase
    .from('financial_snapshots')
    .select('id,booking_ref,currency,gross_amount_minor,commission_amount_minor,paid_at,is_test')
    .eq('partner_id', args.partnerId)
    .gte('paid_at', bounds.startIso)
    .lt('paid_at', bounds.endIso);
  if (!includeTest) query = query.eq('is_test', false);

  const snapResult = await query;
  if (snapResult.error) {
    throw new Error(`Commission snapshot lookup failed: ${snapResult.error.message}`);
  }
  const snapshots = (snapResult.data ?? []) as SnapshotRow[];

  // Refunds against those exact snapshots (any status that reduces the guest charge).
  const snapshotIds = snapshots.map((s) => s.id);
  const refundsBySnapshot = new Map<string, number>();
  if (snapshotIds.length > 0) {
    const refundResult = await supabase
      .from('finance_refunds')
      .select('financial_snapshot_id,amount_minor,status')
      .in('financial_snapshot_id', snapshotIds);
    if (refundResult.error) {
      throw new Error(`Commission refund lookup failed: ${refundResult.error.message}`);
    }
    for (const row of (refundResult.data ?? []) as RefundRow[]) {
      if (row.status === 'failed' || row.status === 'cancelled') continue;
      refundsBySnapshot.set(
        row.financial_snapshot_id,
        (refundsBySnapshot.get(row.financial_snapshot_id) ?? 0) + Number(row.amount_minor ?? 0),
      );
    }
  }

  const currencies = new Set(snapshots.map((s) => normalizeCurrency(s.currency)));
  const mixedCurrency = currencies.size > 1;
  const currency = currencies.size === 1 ? [...currencies][0]! : null;

  let grossServiceValueMinor = 0;
  let commissionGrossMinor = 0;
  let refundedCommissionMinor = 0;
  const lines: CommissionLine[] = [];

  for (const snapshot of snapshots) {
    const refundedGrossMinor = refundsBySnapshot.get(snapshot.id) ?? 0;
    const refundedCommission = refundedCommissionFor(snapshot, refundedGrossMinor);
    const netCommission = snapshot.commission_amount_minor - refundedCommission;

    grossServiceValueMinor += snapshot.gross_amount_minor;
    commissionGrossMinor += snapshot.commission_amount_minor;
    refundedCommissionMinor += refundedCommission;

    lines.push({
      snapshotId: snapshot.id,
      bookingRef: snapshot.booking_ref,
      grossAmountMinor: snapshot.gross_amount_minor,
      commissionAmountMinor: snapshot.commission_amount_minor,
      refundedGrossMinor,
      refundedCommissionMinor: refundedCommission,
      netCommissionMinor: netCommission,
    });
  }

  const finalCommissionMinor = Math.max(0, commissionGrossMinor - refundedCommissionMinor);

  return {
    partnerId: args.partnerId,
    period: bounds.period,
    periodLabel: bounds.label,
    currency,
    qualifyingCount: snapshots.length,
    grossServiceValueMinor,
    commissionGrossMinor,
    refundedCommissionMinor,
    finalCommissionMinor,
    mixedCurrency,
    includeTest,
    lines,
    idempotencyKey: commissionInvoiceKey(args.partnerId, bounds.period),
  };
}

export type GenerateCommissionResult =
  | { generated: false; reason: string; breakdown: CommissionBreakdown }
  | { generated: true; created: boolean; eventId: string; breakdown: CommissionBreakdown };

/**
 * Generate the commission-invoice queue event for a partner + period.
 *
 * This is a DELIBERATE staff action, so — unlike the automatic guest-invoice
 * enqueue — it is not gated by INVOICEEXPRESS_EVENTS_ENABLED: creating a durable
 * pending queue row is the whole point. It is idempotent on (partner, period):
 * a second call returns the same event with created=false. It NEVER submits to
 * InvoiceExpress; the row stays pending until the flag-gated worker runs.
 *
 * Refuses to generate when there is nothing to bill or the period mixes
 * currencies (which cannot be one invoice).
 */
export async function generateCommissionInvoiceEvent(
  supabase: SupabaseClient,
  args: { partnerId: string; period: string; actor: string; includeTest?: boolean },
): Promise<GenerateCommissionResult> {
  const actor = args.actor?.trim();
  if (!actor) throw new Error('Generating a commission invoice requires an acting user.');

  const breakdown = await computePartnerCommissionForPeriod(supabase, {
    partnerId: args.partnerId,
    period: args.period,
    includeTest: args.includeTest,
  });

  if (breakdown.mixedCurrency) {
    return { generated: false, reason: 'Period mixes currencies; cannot issue a single commission invoice.', breakdown };
  }
  if (breakdown.finalCommissionMinor <= 0) {
    return { generated: false, reason: 'No commission to invoice for this partner and period.', breakdown };
  }

  const event = {
    event_type: 'PARTNER_COMMISSION_INVOICE_REQUIRED',
    partner_id: args.partnerId,
    idempotency_key: breakdown.idempotencyKey,
    payload: {
      kind: 'commission_invoice',
      period: breakdown.period,
      periodLabel: breakdown.periodLabel,
      amountMinor: breakdown.finalCommissionMinor,
      currency: breakdown.currency ?? 'EUR',
      grossServiceValueMinor: breakdown.grossServiceValueMinor,
      commissionGrossMinor: breakdown.commissionGrossMinor,
      refundedCommissionMinor: breakdown.refundedCommissionMinor,
      qualifyingCount: breakdown.qualifyingCount,
      generatedBy: actor,
    },
  };

  const { data, error } = await supabase.rpc('create_invoice_event', { p_event: event });
  if (error) {
    throw new Error(`Commission invoice event create failed: ${error.message}`);
  }
  const row = Array.isArray(data)
    ? (data[0] as { event_id?: string; created?: boolean } | undefined)
    : (data as { event_id?: string; created?: boolean } | null);
  if (!row?.event_id) {
    throw new Error('Commission invoice event RPC returned no id.');
  }

  return { generated: true, created: Boolean(row.created), eventId: row.event_id, breakdown };
}

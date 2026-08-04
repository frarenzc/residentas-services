import type { SupabaseClient } from '@supabase/supabase-js';

import { evaluateEligibility, type EligibilityFacts, type EligibilityStatus } from '@/lib/finance/eligibility';

// Phase 5.1 Slice 4: partner payable creation and eligibility persistence.
//
// A payable is the current-state record of what a partner is owed for one
// financial snapshot. Creation is idempotent (one payable per snapshot+partner)
// and every status change appends an immutable payable_status_event. No money
// moves here.

export type PayableSnapshotInput = {
  financialSnapshotId: string;
  partnerId: string;
  bookingRef: string | null;
  currency: string;
  grossAmountMinor: number;
  commissionAmountMinor: number;
  /** Eligibility inputs known at creation time (all optional / documented). */
  paymentStatus: string | null;
  bookingStatus: string | null;
  partnerActive: boolean;
  serviceCompletedAt?: string | null;
  cancellationDeadlineAt?: string | null;
  hasUnresolvedRefund?: boolean;
  now: string;
};

export type PayableCreateResult = {
  payableId: string;
  payableCreated: boolean;
  eventCreated: boolean;
  status: EligibilityStatus;
};

export type PayableEvaluationResult = {
  applied: boolean;
  eventCreated: boolean;
  status: EligibilityStatus;
};

function assertNonNegativeInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer minor-unit value.`);
  }
  return value;
}

/**
 * Phase 4B: the partner payable is a SUPPLIER payable equal to the full gross
 * service value (what Residentas owes the partner). Commission is billed to the
 * partner separately and is never deducted here.
 */
function payableAmount(grossAmountMinor: number, commissionAmountMinor: number): number {
  if (!Number.isInteger(commissionAmountMinor) || commissionAmountMinor < 0 || commissionAmountMinor > grossAmountMinor) {
    throw new Error('Commission receivable must be a non-negative integer not exceeding gross.');
  }
  return grossAmountMinor;
}

/** Deterministic idempotency key for an eligibility transition into a status. */
export function payableEventKey(payableId: string, toStatus: string): string {
  return `payable-event:${payableId}:${toStatus}`;
}

/** Idempotency key for the create event, keyed on the immutable snapshot+partner. */
export function payableCreateEventKey(financialSnapshotId: string, partnerId: string): string {
  return `payable-create:${financialSnapshotId}:${partnerId}`;
}

/**
 * Create the payable for a financial snapshot, idempotently, with its initial
 * eligibility decision recorded as the first status event.
 */
export async function createPayableForSnapshot(
  supabase: SupabaseClient,
  input: PayableSnapshotInput,
): Promise<PayableCreateResult> {
  const gross = assertNonNegativeInteger(input.grossAmountMinor, 'grossAmountMinor');
  const commission = assertNonNegativeInteger(input.commissionAmountMinor, 'commissionAmountMinor');
  const payable = payableAmount(gross, commission);

  const decision = evaluateEligibility({
    currentStatus: 'pending',
    paymentStatus: input.paymentStatus,
    bookingStatus: input.bookingStatus,
    partnerActive: input.partnerActive,
    hasUnresolvedRefund: input.hasUnresolvedRefund,
    serviceCompletedAt: input.serviceCompletedAt,
    cancellationDeadlineAt: input.cancellationDeadlineAt,
    now: input.now,
  });

  const payableRow = {
    booking_ref: input.bookingRef,
    financial_snapshot_id: input.financialSnapshotId,
    partner_id: input.partnerId,
    gross_amount_minor: gross,
    commission_amount_minor: commission,
    payable_amount_minor: payable,
    currency: input.currency,
    eligibility_status: decision.status,
    eligible_at: decision.eligibleAt,
    blocked_reason: decision.blockedReason,
    service_completed_at: input.serviceCompletedAt ?? null,
    cancellation_deadline_at: input.cancellationDeadlineAt ?? null,
    settled_amount_minor: 0,
    outstanding_amount_minor: payable,
  };

  const event = {
    from_status: null,
    to_status: decision.status,
    reason: decision.blockedReason,
    metadata: { source: 'create_payable_for_snapshot' },
    idempotency_key: payableCreateEventKey(input.financialSnapshotId, input.partnerId),
    occurred_at: input.now,
  };

  const { data, error } = await supabase.rpc('create_partner_payable', {
    p_payable: payableRow,
    p_event: event,
  });
  if (error) {
    throw new Error(`Partner payable create failed: ${error.message}`);
  }

  const row = Array.isArray(data)
    ? (data[0] as { payable_id?: string; payable_created?: boolean; event_created?: boolean } | undefined)
    : (data as { payable_id?: string; payable_created?: boolean; event_created?: boolean } | null);
  if (!row?.payable_id) {
    throw new Error('Partner payable RPC returned no payable id.');
  }

  return {
    payableId: row.payable_id,
    payableCreated: Boolean(row.payable_created),
    eventCreated: Boolean(row.event_created),
    status: decision.status,
  };
}

/** Idempotency key for a manual (owner) eligibility override on a payable. */
export function payableManualEligibleKey(payableId: string): string {
  return `payable-manual-eligible:${payableId}`;
}

export type ManualEligibilityInput = {
  payableId: string;
  /** The acting owner/admin (email or id) — recorded in the audit event. */
  actor: string;
  /** Human reason for the override — required, stored on the status event. */
  reason: string;
  now: string;
};

/**
 * Manual, owner-initiated eligibility override (Part 1C — real usable path).
 *
 * The eligibility engine deliberately never guesses a service-completion or
 * cancellation-deadline signal, so a paid payable can legitimately sit
 * `pending` forever. This provides the smallest safe operational escape hatch:
 * an explicit owner action that moves a payable to `eligible`, recorded as an
 * append-only status event tagged as a MANUAL override (actor + reason +
 * timestamp), so automatic and manual eligibility remain distinguishable.
 *
 * It reuses the existing idempotent `apply_payable_eligibility` RPC — no schema
 * change, no money movement, and history is never rewritten. It refuses to
 * override a terminal/settled payable so a settlement can never be reopened.
 */
export async function markPayableEligibleManually(
  supabase: SupabaseClient,
  input: ManualEligibilityInput,
): Promise<PayableEvaluationResult> {
  const actor = input.actor?.trim();
  const reason = input.reason?.trim();
  if (!actor) throw new Error('A manual eligibility override requires an acting user.');
  if (!reason) throw new Error('A manual eligibility override requires a reason.');

  // Guard: never reopen a settled/partially-settled/cancelled payable.
  const current = await supabase
    .from('partner_payables')
    .select('eligibility_status')
    .eq('id', input.payableId)
    .maybeSingle();
  if (current.error) {
    throw new Error(`Manual eligibility lookup failed: ${current.error.message}`);
  }
  const status = current.data?.eligibility_status as EligibilityStatus | undefined;
  if (!status) throw new Error(`Partner payable ${input.payableId} not found.`);
  if (status === 'settled' || status === 'partially_settled' || status === 'cancelled') {
    throw new Error(`Cannot manually mark a ${status} payable eligible.`);
  }

  const { data, error } = await supabase.rpc('apply_payable_eligibility', {
    p_payable_id: input.payableId,
    p_to_status: 'eligible',
    p_eligible_at: input.now,
    p_blocked_reason: null,
    p_event: {
      reason,
      metadata: { source: 'manual_eligibility_override', manual: true, actor },
      idempotency_key: payableManualEligibleKey(input.payableId),
      occurred_at: input.now,
    },
  });
  if (error) {
    throw new Error(`Manual eligibility override failed: ${error.message}`);
  }

  const row = Array.isArray(data)
    ? (data[0] as { applied?: boolean; event_created?: boolean } | undefined)
    : (data as { applied?: boolean; event_created?: boolean } | null);

  return {
    applied: Boolean(row?.applied),
    eventCreated: Boolean(row?.event_created),
    status: 'eligible',
  };
}

/**
 * Re-evaluate an existing payable and persist the decision idempotently. A
 * no-op transition (same status) writes nothing and reports applied=false.
 */
export async function reevaluatePayable(
  supabase: SupabaseClient,
  payableId: string,
  facts: EligibilityFacts,
): Promise<PayableEvaluationResult> {
  const decision = evaluateEligibility(facts);

  const { data, error } = await supabase.rpc('apply_payable_eligibility', {
    p_payable_id: payableId,
    p_to_status: decision.status,
    p_eligible_at: decision.eligibleAt,
    p_blocked_reason: decision.blockedReason,
    p_event: {
      reason: decision.blockedReason,
      metadata: { source: 'reevaluate_payable' },
      idempotency_key: payableEventKey(payableId, decision.status),
      occurred_at: facts.now,
    },
  });
  if (error) {
    throw new Error(`Partner payable re-evaluation failed: ${error.message}`);
  }

  const row = Array.isArray(data)
    ? (data[0] as { applied?: boolean; event_created?: boolean } | undefined)
    : (data as { applied?: boolean; event_created?: boolean } | null);

  return {
    applied: Boolean(row?.applied),
    eventCreated: Boolean(row?.event_created),
    status: decision.status,
  };
}

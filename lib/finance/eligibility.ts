// Phase 5.1 Slice 4: payout eligibility policy.
//
// PURE, deterministic evaluation of whether a partner payable is eligible for
// payout. No money is moved here and nothing is written — callers persist the
// decision via `payables.ts`.
//
// IMPORTANT — no invented deadlines. The bookings schema has no
// `service_completed_at` and no `cancellation_deadline_at`. When those signals
// are unknown, this policy returns a documented `pending` state rather than
// guessing eligibility.

export type EligibilityStatus =
  | 'pending'
  | 'eligible'
  | 'blocked'
  | 'cancelled'
  | 'partially_settled'
  | 'settled';

export type EligibilityFacts = {
  /** Current stored status, so transitions are idempotent and non-regressing. */
  currentStatus: EligibilityStatus;
  /** Trusted booking payment status; payout requires 'paid'. */
  paymentStatus: string | null;
  /** Trusted booking lifecycle status; 'cancelled' blocks payout. */
  bookingStatus: string | null;
  /** Resolved partner active flag. */
  partnerActive: boolean;
  /** Set by Slice 6 once refunds exist; defaults to false (no source yet). */
  hasUnresolvedRefund?: boolean;
  /** Known service-completion time, or null when the schema cannot supply it. */
  serviceCompletedAt?: string | null;
  /** Known cancellation deadline, or null when not configured. Never invented. */
  cancellationDeadlineAt?: string | null;
  /** Evaluation time (ISO). */
  now: string;
};

export type EligibilityDecision = {
  status: EligibilityStatus;
  eligibleAt: string | null;
  blockedReason: string | null;
};

function parse(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Evaluate eligibility. Ordering matters: terminal/settled states first, then
 * hard blocks, then the positive eligibility triggers, then the documented
 * pending fallback.
 */
export function evaluateEligibility(facts: EligibilityFacts): EligibilityDecision {
  // Settlement outcomes are owned by Slice 5; never regress them here.
  if (facts.currentStatus === 'settled') {
    return { status: 'settled', eligibleAt: null, blockedReason: null };
  }
  if (facts.currentStatus === 'partially_settled') {
    return { status: 'partially_settled', eligibleAt: null, blockedReason: null };
  }

  // A cancelled booking is terminal for payout purposes.
  if ((facts.bookingStatus ?? '').toLowerCase() === 'cancelled') {
    return { status: 'cancelled', eligibleAt: null, blockedReason: 'booking cancelled' };
  }

  // Hard blocks.
  if ((facts.paymentStatus ?? '').toLowerCase() !== 'paid') {
    return { status: 'blocked', eligibleAt: null, blockedReason: 'payment is not in a paid state' };
  }
  if (!facts.partnerActive) {
    return { status: 'blocked', eligibleAt: null, blockedReason: 'partner is inactive' };
  }
  if (facts.hasUnresolvedRefund) {
    return { status: 'blocked', eligibleAt: null, blockedReason: 'unresolved refund on this booking' };
  }

  const nowMs = parse(facts.now);
  const completedMs = parse(facts.serviceCompletedAt);
  const deadlineMs = parse(facts.cancellationDeadlineAt);

  const triggers: number[] = [];
  if (nowMs !== null) {
    if (completedMs !== null && completedMs <= nowMs) triggers.push(completedMs);
    if (deadlineMs !== null && deadlineMs <= nowMs) triggers.push(deadlineMs);
  }

  if (triggers.length > 0) {
    // Became eligible at the earliest trigger that has passed.
    const eligibleAt = new Date(Math.min(...triggers)).toISOString();
    return { status: 'eligible', eligibleAt, blockedReason: null };
  }

  // No positive trigger has fired. Distinguish "known but future" from
  // "unknown / not configured" so the blocked reason is honest, never a guess.
  if (completedMs !== null || deadlineMs !== null) {
    return {
      status: 'pending',
      eligibleAt: null,
      blockedReason: 'awaiting service completion or cancellation deadline',
    };
  }

  return {
    status: 'pending',
    eligibleAt: null,
    blockedReason:
      'no service-completion or cancellation-deadline signal available (not present in booking data)',
  };
}

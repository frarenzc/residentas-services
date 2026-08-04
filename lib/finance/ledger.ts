import { pendingLedgerIdempotencyKey } from '@/lib/finance/idempotency';

export type InitialLedgerEventType =
  | 'PAYMENT_CONFIRMED'
  | 'COMMISSION_RECOGNIZED'
  | 'PARTNER_PAYABLE_CREATED';

export type LedgerDirection = 'credit' | 'debit' | 'memo';

export type InitialLedgerEntryInput = {
  booking_ref: string;
  partner_id: string | null;
  event_type: InitialLedgerEventType;
  direction: LedgerDirection;
  amount_minor: number;
  currency: string;
  stripe_account_key: string;
  stripe_object_id: string | null;
  source_event_id: string;
  idempotency_key: string;
  metadata: Record<string, unknown>;
  occurred_at: string;
};

type BuildInitialLedgerEntriesArgs = {
  bookingRef: string;
  stripeAccountKey: string;
  checkoutSessionId: string;
  paymentIntentId: string | null;
  sourceEventId: string;
  occurredAt: string;
  currency: string;
  grossAmountMinor: number;
  commissionAmountMinor: number;
  partnerAmountMinor: number;
  partnerId?: string | null;
  commissionRateBps: number;
  snapshotVersion?: number;
};

/**
 * Ledger convention for Slice 2:
 * - PAYMENT_CONFIRMED is memo because Stripe/bank cash reconciliation is not
 *   implemented in this slice.
 * - COMMISSION_RECOGNIZED is credit to Residentas revenue.
 * - PARTNER_PAYABLE_CREATED is credit to the partner payable liability.
 */
export function buildInitialLedgerEntries(args: BuildInitialLedgerEntriesArgs): InitialLedgerEntryInput[] {
  const snapshotVersion = args.snapshotVersion ?? 1;
  const base = {
    booking_ref: args.bookingRef,
    partner_id: args.partnerId ?? null,
    currency: args.currency,
    stripe_account_key: args.stripeAccountKey,
    stripe_object_id: args.paymentIntentId,
    source_event_id: args.sourceEventId,
    occurred_at: args.occurredAt,
  };

  return [
    {
      ...base,
      event_type: 'PAYMENT_CONFIRMED',
      direction: 'memo',
      amount_minor: args.grossAmountMinor,
      idempotency_key: pendingLedgerIdempotencyKey(
        args.stripeAccountKey,
        args.checkoutSessionId,
        'payment_confirmed',
        snapshotVersion,
      ),
      metadata: { convention: 'gross payment observed on existing Stripe account' },
    },
    {
      ...base,
      event_type: 'COMMISSION_RECOGNIZED',
      direction: 'credit',
      amount_minor: args.commissionAmountMinor,
      idempotency_key: pendingLedgerIdempotencyKey(
        args.stripeAccountKey,
        args.checkoutSessionId,
        'commission_recognized',
        snapshotVersion,
      ),
      metadata: { rateBps: args.commissionRateBps },
    },
    {
      ...base,
      event_type: 'PARTNER_PAYABLE_CREATED',
      direction: 'credit',
      amount_minor: args.partnerAmountMinor,
      idempotency_key: pendingLedgerIdempotencyKey(
        args.stripeAccountKey,
        args.checkoutSessionId,
        'partner_payable_created',
        snapshotVersion,
      ),
      metadata: { payoutStatus: 'not_eligible' },
    },
  ];
}


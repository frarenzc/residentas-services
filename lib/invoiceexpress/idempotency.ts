// Phase 5.1 Slice 7: deterministic idempotency keys for invoice events and
// InvoiceExpress documents. These guarantee one durable event per finance fact
// and let a client dedupe document creation, so an invoice is never sent twice.

/** One guest invoice per financial snapshot. */
export function guestInvoiceKey(financialSnapshotId: string): string {
  return `invoice:guest:${financialSnapshotId}`;
}

/** One credit note per refund. */
export function creditNoteKey(refundId: string): string {
  return `invoice:credit-note:${refundId}`;
}

/** One commission invoice per partner per accounting period (e.g. "2026-07"). */
export function commissionInvoiceKey(partnerId: string, period: string): string {
  return `invoice:commission:${partnerId}:${period}`;
}

/**
 * A stable document-level idempotency key derived from the event's own key.
 * Passed to InvoiceExpress (where supported) so a retried submission does not
 * create a duplicate document.
 */
export function documentIdempotencyKey(eventIdempotencyKey: string): string {
  return `iedoc:${eventIdempotencyKey}`;
}

export function snapshotIdempotencyKey(stripeAccountKey: string, checkoutSessionId: string, version = 1): string {
  return `snapshot:${stripeAccountKey}:${checkoutSessionId}:v${version}`;
}

export function ledgerIdempotencyKey(snapshotId: string, eventType: string): string {
  return `ledger:${snapshotId}:${eventType.toLowerCase()}`;
}

export function pendingLedgerIdempotencyKey(
  stripeAccountKey: string,
  checkoutSessionId: string,
  eventType: string,
  version = 1,
): string {
  return `ledger:${stripeAccountKey}:${checkoutSessionId}:v${version}:${eventType.toLowerCase()}`;
}


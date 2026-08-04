// The historical default commission (20%). Phase 5.1 Slice 3 moved this out of
// the calculation path — it now only documents the value seeded as the default
// partner's `default_commission_bps`. Runtime rates come from partner resolution.
export const TRANSFER_COMMISSION_RATE_BPS = 2000;

export type MoneyBreakdown = {
  currency: string;
  grossAmountMinor: number;
  commissionRateBps: number;
  // Residentas commission RECEIVABLE from the partner (a separate document/movement).
  commissionAmountMinor: number;
  // Phase 4B: supplier payable = the FULL gross service value Residentas owes the
  // partner. Commission is NOT subtracted here. Keeps the historical column name
  // `partner_amount_minor`, whose meaning is now "supplier payable".
  partnerAmountMinor: number;
  // Derived REPORTING figure only (gross − commission). Never the supplier payable.
  netPositionMinor: number;
};

export function normalizeCurrency(currency: string | null | undefined): string {
  const normalized = (currency ?? '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(normalized)) {
    throw new Error('Invalid currency code.');
  }
  return normalized;
}

export function trustedStripeAmount(amountMinor: number | null | undefined): number {
  if (typeof amountMinor !== 'number' || !Number.isInteger(amountMinor)) {
    throw new Error('Stripe amount must be an integer minor-unit value.');
  }
  if (amountMinor < 0) {
    throw new Error('Stripe amount cannot be negative.');
  }
  return amountMinor;
}

export function calculateCommissionMinor(grossAmountMinor: number, commissionRateBps: number): number {
  const gross = trustedStripeAmount(grossAmountMinor);
  if (!Number.isInteger(commissionRateBps) || commissionRateBps < 0 || commissionRateBps > 10000) {
    throw new Error('Commission rate must be integer basis points between 0 and 10000.');
  }

  // Half-up integer rounding in minor units. Example: 1 cent at 20% rounds to 0.
  return Math.floor((gross * commissionRateBps + 5000) / 10000);
}

/**
 * Phase 4B supplier-payable model: the amount Residentas owes the partner is the
 * FULL gross service value. Commission is billed to the partner separately and is
 * never subtracted from the payable.
 */
export function calculateSupplierPayableMinor(grossAmountMinor: number): number {
  return trustedStripeAmount(grossAmountMinor);
}

/**
 * Validate the supplier-payable model. Commission is a separate receivable
 * (0 ≤ commission ≤ gross); the supplier payable equals the full gross. This
 * replaces the old net-payout equation (gross = commission + partner), which no
 * longer holds because commission is not deducted from the payable.
 */
export function assertSupplierPayableModel(
  grossAmountMinor: number,
  commissionAmountMinor: number,
  supplierPayableMinor: number,
): void {
  for (const amount of [grossAmountMinor, commissionAmountMinor, supplierPayableMinor]) {
    if (!Number.isInteger(amount) || amount < 0) {
      throw new Error('Finance amounts must be non-negative integer minor units.');
    }
  }
  if (commissionAmountMinor > grossAmountMinor) {
    throw new Error('Commission receivable cannot exceed the gross service value.');
  }
  if (supplierPayableMinor !== grossAmountMinor) {
    throw new Error('Supplier payable must equal the full gross service value.');
  }
}

export function calculateTransferMoneyBreakdown(
  grossAmountMinor: number,
  currency: string,
  // Phase 5.1 Slice 3: the commission rate is no longer defaulted here — callers
  // must supply the rate resolved from the partner configuration, so this pure
  // calculator can never silently assume the historical 20%.
  commissionRateBps: number,
): MoneyBreakdown {
  const gross = trustedStripeAmount(grossAmountMinor);
  const normalizedCurrency = normalizeCurrency(currency);
  const commissionAmountMinor = calculateCommissionMinor(gross, commissionRateBps);
  // Phase 4B: supplier payable is the full gross; commission is a separate receivable.
  const partnerAmountMinor = calculateSupplierPayableMinor(gross);

  assertSupplierPayableModel(gross, commissionAmountMinor, partnerAmountMinor);

  return {
    currency: normalizedCurrency,
    grossAmountMinor: gross,
    commissionRateBps,
    commissionAmountMinor,
    partnerAmountMinor,
    netPositionMinor: gross - commissionAmountMinor,
  };
}

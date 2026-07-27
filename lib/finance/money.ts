export const TRANSFER_COMMISSION_RATE_BPS = 2000;

export type MoneyBreakdown = {
  currency: string;
  grossAmountMinor: number;
  commissionRateBps: number;
  commissionAmountMinor: number;
  partnerAmountMinor: number;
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

export function calculatePartnerAmountMinor(grossAmountMinor: number, commissionAmountMinor: number): number {
  const gross = trustedStripeAmount(grossAmountMinor);
  if (!Number.isInteger(commissionAmountMinor) || commissionAmountMinor < 0) {
    throw new Error('Commission amount must be a non-negative integer.');
  }
  if (commissionAmountMinor > gross) {
    throw new Error('Commission amount cannot exceed gross amount.');
  }
  return gross - commissionAmountMinor;
}

export function assertAccountingEquation(
  grossAmountMinor: number,
  commissionAmountMinor: number,
  partnerAmountMinor: number,
): void {
  for (const amount of [grossAmountMinor, commissionAmountMinor, partnerAmountMinor]) {
    if (!Number.isInteger(amount) || amount < 0) {
      throw new Error('Finance amounts must be non-negative integer minor units.');
    }
  }
  if (grossAmountMinor !== commissionAmountMinor + partnerAmountMinor) {
    throw new Error('Invalid accounting equation: gross must equal commission plus partner payable.');
  }
}

export function calculateTransferMoneyBreakdown(
  grossAmountMinor: number,
  currency: string,
  commissionRateBps = TRANSFER_COMMISSION_RATE_BPS,
): MoneyBreakdown {
  const gross = trustedStripeAmount(grossAmountMinor);
  const normalizedCurrency = normalizeCurrency(currency);
  const commissionAmountMinor = calculateCommissionMinor(gross, commissionRateBps);
  const partnerAmountMinor = calculatePartnerAmountMinor(gross, commissionAmountMinor);

  assertAccountingEquation(gross, commissionAmountMinor, partnerAmountMinor);

  return {
    currency: normalizedCurrency,
    grossAmountMinor: gross,
    commissionRateBps,
    commissionAmountMinor,
    partnerAmountMinor,
  };
}

import { describe, expect, test } from "vitest";

import {
  assertAccountingEquation,
  calculateCommissionMinor,
  calculateTransferMoneyBreakdown,
  normalizeCurrency,
  trustedStripeAmount,
} from "@/lib/finance/money";

describe("finance money utilities", () => {
  test("calculates the confirmed 20/80 split for EUR 100.00", () => {
    expect(calculateTransferMoneyBreakdown(10000, "eur")).toEqual({
      currency: "EUR",
      grossAmountMinor: 10000,
      commissionRateBps: 2000,
      commissionAmountMinor: 2000,
      partnerAmountMinor: 8000,
    });
  });

  test("rounds odd-cent totals deterministically", () => {
    expect(calculateCommissionMinor(3333, 2000)).toBe(667);
    expect(calculateTransferMoneyBreakdown(3333, "EUR")).toMatchObject({
      commissionAmountMinor: 667,
      partnerAmountMinor: 2666,
    });
  });

  test("accepts zero but rejects negative and floating amounts", () => {
    expect(calculateTransferMoneyBreakdown(0, "EUR")).toMatchObject({
      grossAmountMinor: 0,
      commissionAmountMinor: 0,
      partnerAmountMinor: 0,
    });
    expect(() => trustedStripeAmount(-1)).toThrow(/negative/i);
    expect(() => trustedStripeAmount(10.5)).toThrow(/integer/i);
  });

  test("rejects unsupported or malformed currency codes", () => {
    expect(normalizeCurrency("eur")).toBe("EUR");
    expect(() => normalizeCurrency("EURO")).toThrow(/currency/i);
    expect(() => normalizeCurrency("12!")).toThrow(/currency/i);
    expect(() => normalizeCurrency("")).toThrow(/currency/i);
  });

  test("validates the accounting equation", () => {
    expect(() => assertAccountingEquation(100, 20, 80)).not.toThrow();
    expect(() => assertAccountingEquation(100, 21, 80)).toThrow(/gross/i);
  });
});


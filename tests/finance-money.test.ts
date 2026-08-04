import { describe, expect, test } from "vitest";

import {
  assertSupplierPayableModel,
  calculateCommissionMinor,
  calculateTransferMoneyBreakdown,
  normalizeCurrency,
  trustedStripeAmount,
} from "@/lib/finance/money";

describe("finance money utilities", () => {
  test("Phase 4B: supplier payable = full gross, commission is a separate receivable (EUR 100.00 @ 20%)", () => {
    expect(calculateTransferMoneyBreakdown(10000, "eur", 2000)).toEqual({
      currency: "EUR",
      grossAmountMinor: 10000,
      commissionRateBps: 2000,
      commissionAmountMinor: 2000, // Residentas commission receivable
      partnerAmountMinor: 10000, // supplier payable = full gross, NOT 8000
      netPositionMinor: 8000, // derived reporting only
    });
  });

  test("rounds odd-cent commission deterministically; payable stays at gross", () => {
    expect(calculateCommissionMinor(3333, 2000)).toBe(667);
    expect(calculateTransferMoneyBreakdown(3333, "EUR", 2000)).toMatchObject({
      commissionAmountMinor: 667,
      partnerAmountMinor: 3333,
      netPositionMinor: 2666,
    });
  });

  test("accepts zero but rejects negative and floating amounts", () => {
    expect(calculateTransferMoneyBreakdown(0, "EUR", 2000)).toMatchObject({
      grossAmountMinor: 0,
      commissionAmountMinor: 0,
      partnerAmountMinor: 0,
      netPositionMinor: 0,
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

  test("validates the supplier-payable model (payable = gross, commission ≤ gross)", () => {
    expect(() => assertSupplierPayableModel(100, 20, 100)).not.toThrow();
    // supplier payable must equal gross, not the net
    expect(() => assertSupplierPayableModel(100, 20, 80)).toThrow(/supplier payable/i);
    // commission cannot exceed gross
    expect(() => assertSupplierPayableModel(100, 120, 100)).toThrow(/commission/i);
  });
});

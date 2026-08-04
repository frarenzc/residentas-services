import { describe, expect, test } from "vitest";

import { evaluateEligibility, type EligibilityFacts } from "@/lib/finance/eligibility";

const NOW = "2026-07-28T12:00:00.000Z";

function facts(overrides: Partial<EligibilityFacts> = {}): EligibilityFacts {
  return {
    currentStatus: "pending",
    paymentStatus: "paid",
    bookingStatus: "confirmed",
    partnerActive: true,
    hasUnresolvedRefund: false,
    serviceCompletedAt: null,
    cancellationDeadlineAt: null,
    now: NOW,
    ...overrides,
  };
}

describe("payout eligibility policy", () => {
  test("service completed → eligible at the completion time", () => {
    const d = evaluateEligibility(facts({ serviceCompletedAt: "2026-07-27T09:00:00.000Z" }));
    expect(d.status).toBe("eligible");
    expect(d.eligibleAt).toBe("2026-07-27T09:00:00.000Z");
    expect(d.blockedReason).toBeNull();
  });

  test("cancellation deadline passed → eligible", () => {
    const d = evaluateEligibility(facts({ cancellationDeadlineAt: "2026-07-28T00:00:00.000Z" }));
    expect(d.status).toBe("eligible");
    expect(d.eligibleAt).toBe("2026-07-28T00:00:00.000Z");
  });

  test("future cancellation deadline → pending, not eligible", () => {
    const d = evaluateEligibility(facts({ cancellationDeadlineAt: "2026-08-15T00:00:00.000Z" }));
    expect(d.status).toBe("pending");
    expect(d.eligibleAt).toBeNull();
    expect(d.blockedReason).toMatch(/awaiting/i);
  });

  test("cancelled booking → cancelled", () => {
    const d = evaluateEligibility(facts({ bookingStatus: "cancelled", serviceCompletedAt: "2026-07-27T09:00:00.000Z" }));
    expect(d.status).toBe("cancelled");
    expect(d.blockedReason).toMatch(/cancelled/i);
  });

  test("unresolved refund → blocked", () => {
    const d = evaluateEligibility(facts({ hasUnresolvedRefund: true, serviceCompletedAt: "2026-07-27T09:00:00.000Z" }));
    expect(d.status).toBe("blocked");
    expect(d.blockedReason).toMatch(/refund/i);
  });

  test("inactive partner → blocked", () => {
    const d = evaluateEligibility(facts({ partnerActive: false, serviceCompletedAt: "2026-07-27T09:00:00.000Z" }));
    expect(d.status).toBe("blocked");
    expect(d.blockedReason).toMatch(/inactive/i);
  });

  test("payment not paid → blocked", () => {
    const d = evaluateEligibility(facts({ paymentStatus: "unpaid", serviceCompletedAt: "2026-07-27T09:00:00.000Z" }));
    expect(d.status).toBe("blocked");
    expect(d.blockedReason).toMatch(/paid/i);
  });

  test("already settled → stays settled (no regression)", () => {
    const d = evaluateEligibility(facts({ currentStatus: "settled" }));
    expect(d.status).toBe("settled");
  });

  test("partially settled → stays partially_settled", () => {
    const d = evaluateEligibility(facts({ currentStatus: "partially_settled" }));
    expect(d.status).toBe("partially_settled");
  });

  test("missing source data → documented pending state, never guessed", () => {
    const d = evaluateEligibility(facts());
    expect(d.status).toBe("pending");
    expect(d.blockedReason).toMatch(/no service-completion or cancellation-deadline signal/i);
  });

  test("repeat evaluation is deterministic", () => {
    const input = facts({ serviceCompletedAt: "2026-07-27T09:00:00.000Z" });
    expect(evaluateEligibility(input)).toEqual(evaluateEligibility(input));
  });
});

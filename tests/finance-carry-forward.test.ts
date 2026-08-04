import { expect, test, vi } from "vitest";

import {
  allocateCarryForward,
  applyCarryForwardToBatch,
  computeOpenAdjustments,
  type OpenAdjustment,
} from "@/lib/finance/adjustments";

const PARTNER = "p-7roads";

function debit(id: string, amount: number, occurredAt: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    partner_id: PARTNER,
    refund_id: `refund-${id}`,
    financial_snapshot_id: `snap-${id}`,
    adjustment_type: "PARTNER_DEBIT",
    direction: "debit",
    amount_minor: amount,
    currency: "EUR",
    reason: "already-paid amount to recover from future payouts (reversal unavailable)",
    metadata: null as Record<string, unknown> | null,
    occurred_at: occurredAt,
    ...extra,
  };
}

function creditApplication(sourceId: string, amount: number, batchId: string) {
  return {
    id: `credit-${sourceId}-${batchId}`,
    partner_id: PARTNER,
    refund_id: null,
    financial_snapshot_id: null,
    adjustment_type: "PARTNER_CREDIT",
    direction: "credit",
    amount_minor: amount,
    currency: "EUR",
    reason: "applied",
    metadata: { kind: "settlement_carry_forward", batch_id: batchId, consumes_adjustment_id: sourceId, applied_amount_minor: amount },
    occurred_at: "2026-08-01T00:00:00Z",
  };
}

// ---- pure open-balance computation -----------------------------------------

test("an untouched PARTNER_DEBIT is fully open", () => {
  const open = computeOpenAdjustments([debit("a", 8000, "2026-07-10T00:00:00Z")]);
  expect(open).toHaveLength(1);
  expect(open[0]!.remainingMinor).toBe(8000);
});

test("applied credits reduce the open balance; fully consumed drops out", () => {
  const open = computeOpenAdjustments([
    debit("a", 8000, "2026-07-10T00:00:00Z"),
    creditApplication("a", 8000, "batch-1"),
  ]);
  expect(open).toHaveLength(0);
});

test("partial application leaves the remainder open", () => {
  const open = computeOpenAdjustments([
    debit("a", 8000, "2026-07-10T00:00:00Z"),
    creditApplication("a", 5000, "batch-1"),
  ]);
  expect(open).toHaveLength(1);
  expect(open[0]!.remainingMinor).toBe(3000);
});

test("a release re-opens a consumed balance", () => {
  const release = {
    id: "rel-1",
    partner_id: PARTNER,
    refund_id: null,
    financial_snapshot_id: null,
    adjustment_type: "PARTNER_DEBIT",
    direction: "debit",
    amount_minor: 8000,
    currency: "EUR",
    reason: "released",
    metadata: { kind: "settlement_carry_forward_release", batch_id: "batch-1", releases_adjustment_id: "a", released_amount_minor: 8000 },
    occurred_at: "2026-08-05T00:00:00Z",
  };
  const open = computeOpenAdjustments([debit("a", 8000, "2026-07-10T00:00:00Z"), creditApplication("a", 8000, "batch-1"), release]);
  expect(open).toHaveLength(1);
  expect(open[0]!.remainingMinor).toBe(8000);
});

test("only original PARTNER_DEBIT recoveries are consumable (not REFUND_ADJUSTMENT)", () => {
  const refundAdj = { ...debit("r", 2000, "2026-07-01T00:00:00Z"), adjustment_type: "REFUND_ADJUSTMENT" };
  const open = computeOpenAdjustments([refundAdj]);
  expect(open).toHaveLength(0);
});

// ---- pure allocation --------------------------------------------------------

const openList = (...entries: Array<[string, number]>): OpenAdjustment[] =>
  entries.map(([id, remaining]) => ({
    id,
    refundId: `refund-${id}`,
    financialSnapshotId: null,
    amountMinor: remaining,
    remainingMinor: remaining,
    currency: "EUR",
    reason: null,
    occurredAt: "2026-07-10T00:00:00Z",
  }));

test("Scenario 3: €800 subtotal minus an €80 recovery nets €720", () => {
  const alloc = allocateCarryForward(openList(["a", 8000]), 80000);
  expect(alloc.appliedTotalMinor).toBe(8000);
  expect(alloc.netTransferMinor).toBe(72000);
  expect(alloc.applied).toEqual([{ adjustmentId: "a", appliedMinor: 8000, refundId: "refund-a", reason: null }]);
});

test("adjustment larger than the subtotal is capped; leftover stays open, net is zero not negative", () => {
  const alloc = allocateCarryForward(openList(["a", 12000]), 5000);
  expect(alloc.appliedTotalMinor).toBe(5000);
  expect(alloc.netTransferMinor).toBe(0);
  // Only 5000 of the 12000 was applied; the remaining 7000 was NOT recorded here,
  // so it remains open for the next batch.
});

test("multiple adjustments are consumed oldest-first up to the subtotal", () => {
  const alloc = allocateCarryForward(openList(["a", 3000], ["b", 3000], ["c", 3000]), 7000);
  expect(alloc.appliedTotalMinor).toBe(7000);
  expect(alloc.applied.map((a) => [a.adjustmentId, a.appliedMinor])).toEqual([["a", 3000], ["b", 3000], ["c", 1000]]);
  expect(alloc.netTransferMinor).toBe(0);
});

// ---- application against the DB (mocked) -----------------------------------

test("applyCarryForwardToBatch records one PARTNER_CREDIT per consumed adjustment and returns the net", async () => {
  const rows = [debit("a", 8000, "2026-07-10T00:00:00Z")];
  let inserted: unknown[] = [];
  // First call: no existing applications; second read (existing) returns nothing,
  // third read (after insert) returns the credit we wrote.
  let reads = 0;
  const c = {
    from: vi.fn(() => {
      const q: Record<string, unknown> = {};
      for (const m of ["select", "eq", "in"]) q[m] = () => q;
      q.insert = (r: unknown[]) => {
        inserted = r;
        return Promise.resolve({ error: null });
      };
      q.then = (res: (v: { data: unknown; error: null }) => unknown) => {
        reads += 1;
        // read #1 = existing applications (PARTNER_CREDIT) -> empty
        // read #2 = partner adjustments (fetchPartnerAdjustments) -> the debit
        // read #3 = re-read applications after insert -> the credit
        if (reads === 1) return Promise.resolve({ data: [], error: null }).then(res);
        if (reads === 2) return Promise.resolve({ data: rows, error: null }).then(res);
        return Promise.resolve({ data: [creditApplication("a", 8000, "batch-1")], error: null }).then(res);
      };
      return q;
    }),
  } as never;

  const alloc = await applyCarryForwardToBatch(c, {
    batchId: "batch-1",
    partnerId: PARTNER,
    currency: "EUR",
    subtotalMinor: 80000,
    occurredAt: "2026-08-01T00:00:00Z",
  });

  expect(inserted).toHaveLength(1);
  expect((inserted[0] as { idempotency_key: string }).idempotency_key).toBe("carryfwd:apply:batch-1:a");
  expect(alloc.appliedTotalMinor).toBe(8000);
  expect(alloc.netTransferMinor).toBe(72000);
});

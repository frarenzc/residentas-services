import { describe, expect, test, vi } from "vitest";

import {
  buildRefundPersistence,
  computeRefundAccounting,
  extractRefund,
  handleRefundEvent,
  recordRefund,
  type RefundContext,
} from "@/lib/finance/refunds";

// Snapshot: EUR 55.00 gross, 20% commission. Phase 4B: supplier payable = full
// gross (5500). Commission (1100) is a separate receivable that reverses too.
const GROSS = 5500;
const COMMISSION = 1100;

function acc(overrides: Parameters<typeof computeRefundAccounting>[0]) {
  return computeRefundAccounting(overrides);
}

describe("refund accounting split (supplier-payable model)", () => {
  test("full refund before supplier payment reduces the full unsettled supplier payable", () => {
    const r = acc({ grossAmountMinor: GROSS, commissionAmountMinor: COMMISSION, alreadyRefundedMinor: 0, payableOutstandingMinor: 5500, refundAmountMinor: 5500 });
    expect(r.commissionReductionMinor).toBe(1100); // commission receivable reversed
    expect(r.partnerReductionMinor).toBe(5500); // supplier payable reduced by the FULL amount
    expect(r.payableAdjustmentMinor).toBe(5500);
    expect(r.negativeBalanceMinor).toBe(0);
    expect(r.reversalMinor).toBe(0);
  });

  test("partial refund before supplier payment", () => {
    const r = acc({ grossAmountMinor: GROSS, commissionAmountMinor: COMMISSION, alreadyRefundedMinor: 0, payableOutstandingMinor: 5500, refundAmountMinor: 2750 });
    expect(r.commissionReductionMinor).toBe(550);
    expect(r.partnerReductionMinor).toBe(2750);
    expect(r.payableAdjustmentMinor).toBe(2750);
    expect(r.negativeBalanceMinor).toBe(0);
  });

  test("full refund after supplier payment → full recovery (reversal unavailable)", () => {
    const r = acc({ grossAmountMinor: GROSS, commissionAmountMinor: COMMISSION, alreadyRefundedMinor: 0, payableOutstandingMinor: 0, refundAmountMinor: 5500 });
    expect(r.payableAdjustmentMinor).toBe(0);
    expect(r.negativeBalanceMinor).toBe(5500); // recover the FULL supplier amount, not the net
    expect(r.reversalMinor).toBe(0);
  });

  test("partial refund after supplier payment → partial recovery", () => {
    const r = acc({ grossAmountMinor: GROSS, commissionAmountMinor: COMMISSION, alreadyRefundedMinor: 0, payableOutstandingMinor: 0, refundAmountMinor: 2750 });
    expect(r.negativeBalanceMinor).toBe(2750);
  });

  test("recorded reversal is used when available instead of a recovery balance", () => {
    const r = acc({ grossAmountMinor: GROSS, commissionAmountMinor: COMMISSION, alreadyRefundedMinor: 0, payableOutstandingMinor: 0, refundAmountMinor: 5500, reversalAvailable: true });
    expect(r.reversalMinor).toBe(5500);
    expect(r.negativeBalanceMinor).toBe(0);
  });

  test("refund exceeding the remaining refundable amount is rejected", () => {
    expect(() => acc({ grossAmountMinor: GROSS, commissionAmountMinor: COMMISSION, alreadyRefundedMinor: 5500, payableOutstandingMinor: 0, refundAmountMinor: 1 })).toThrow(/exceed/i);
    expect(() => acc({ grossAmountMinor: GROSS, commissionAmountMinor: COMMISSION, alreadyRefundedMinor: 0, payableOutstandingMinor: 4400, refundAmountMinor: 6000 })).toThrow(/exceed/i);
  });
});

const CTX: RefundContext = {
  financialSnapshotId: "snap_1",
  partnerId: "partner_1",
  bookingRef: "RES-REF1",
  currency: "EUR",
  stripeRefundId: "re_123",
  stripeChargeId: "ch_123",
  stripeAccountKey: "rmi",
  reason: "requested_by_customer",
  sourceEventId: "evt_1",
  occurredAt: "2026-07-28T12:00:00.000Z",
};

describe("refund persistence payload (append-only)", () => {
  test("future-payout recovery is a PARTNER_DEBIT adjustment + reversal-unavailable record", () => {
    const r = acc({ grossAmountMinor: GROSS, commissionAmountMinor: COMMISSION, alreadyRefundedMinor: 0, payableOutstandingMinor: 0, refundAmountMinor: 5500 });
    const payload = buildRefundPersistence(r, CTX);

    const types = payload.adjustments.map((a) => a.adjustment_type);
    expect(types).toContain("PARTNER_DEBIT");
    expect(payload.reversal).toMatchObject({ status: "unavailable" });
    // Ledger only ever appends (every entry carries an idempotency key); the
    // snapshot is referenced by FK but never written.
    expect(payload.ledgerEntries.every((e) => typeof e.idempotency_key === "string")).toBe(true);
    expect(payload.refund).toMatchObject({ financial_snapshot_id: "snap_1", amount_minor: 5500, status: "succeeded" });
  });

  test("unsettled refund produces a REFUND_ADJUSTMENT and no negative balance", () => {
    // Fully unsettled supplier payable outstanding = gross (5500) under Phase 4B.
    const r = acc({ grossAmountMinor: GROSS, commissionAmountMinor: COMMISSION, alreadyRefundedMinor: 0, payableOutstandingMinor: 5500, refundAmountMinor: 5500 });
    const payload = buildRefundPersistence(r, CTX);
    expect(payload.adjustments.map((a) => a.adjustment_type)).toEqual(["REFUND_ADJUSTMENT"]);
    expect(payload.reversal).toBeNull();
  });
});

describe("recordRefund idempotency", () => {
  function client(refundCreated: boolean) {
    const rpc = vi.fn(async () => ({ data: [{ refund_id: "ref_1", refund_created: refundCreated }], error: null }));
    return { client: { rpc }, rpc };
  }

  test("returns refundCreated=true on first record", async () => {
    const { client: c } = client(true);
    const r = await recordRefund(c as never, acc({ grossAmountMinor: GROSS, commissionAmountMinor: COMMISSION, alreadyRefundedMinor: 0, payableOutstandingMinor: 4400, refundAmountMinor: 5500 }), CTX);
    expect(r).toEqual({ refundId: "ref_1", refundCreated: true });
  });

  test("repeated refund webhook is idempotent (refundCreated=false)", async () => {
    const { client: c } = client(false);
    const r = await recordRefund(c as never, acc({ grossAmountMinor: GROSS, commissionAmountMinor: COMMISSION, alreadyRefundedMinor: 0, payableOutstandingMinor: 4400, refundAmountMinor: 5500 }), CTX);
    expect(r.refundCreated).toBe(false);
  });
});

describe("extractRefund", () => {
  test("reads a refund.created event", () => {
    const event = { type: "refund.created", data: { object: { id: "re_1", charge: "ch_1", amount: 1000, currency: "eur", reason: "x", status: "succeeded" } } } as never;
    expect(extractRefund(event)).toMatchObject({ stripeRefundId: "re_1", stripeChargeId: "ch_1", amountMinor: 1000, status: "succeeded" });
  });

  test("reads the latest refund from a charge.refunded event", () => {
    const event = { type: "charge.refunded", data: { object: { id: "ch_1", currency: "eur", refunds: { data: [{ id: "re_9", amount: 500, currency: "eur", status: "succeeded" }] } } } } as never;
    expect(extractRefund(event)).toMatchObject({ stripeRefundId: "re_9", stripeChargeId: "ch_1", amountMinor: 500 });
  });
});

describe("handleRefundEvent", () => {
  function supabase(opts: {
    snapshot: unknown;
    payable?: unknown;
    priorRefunds?: unknown[];
    refundResult?: { refund_id: string; refund_created: boolean };
  }) {
    const rpc = vi.fn(async () => ({ data: [opts.refundResult ?? { refund_id: "ref_1", refund_created: true }], error: null }));
    const from = vi.fn((table: string) => {
      if (table === "financial_snapshots") {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: opts.snapshot, error: null }) }) }) };
      }
      if (table === "partner_payables") {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: opts.payable ?? null, error: null }) }) }) };
      }
      if (table === "finance_refunds") {
        return { select: () => ({ eq: async () => ({ data: opts.priorRefunds ?? [], error: null }) }) };
      }
      return { select: () => ({ eq: async () => ({ data: [], error: null }) }) };
    });
    return { rpc, from };
  }

  const EVENT = {
    id: "evt_ref",
    type: "refund.created",
    created: 1785240000,
    data: { object: { id: "re_555", charge: "ch_555", amount: 5500, currency: "eur", status: "succeeded" } },
  };

  test("records a refund against the resolved snapshot", async () => {
    const client = supabase({
      snapshot: { id: "snap_1", booking_ref: "RES-1", partner_id: "p_1", currency: "EUR", gross_amount_minor: 5500, commission_amount_minor: 1100 },
      payable: { outstanding_amount_minor: 4400 },
    });
    const outcome = await handleRefundEvent(client as never, EVENT as never, "rmi");
    expect(outcome).toEqual({ ignored: false, refundId: "ref_1", refundCreated: true });
    expect(client.rpc).toHaveBeenCalledWith("record_finance_refund", expect.any(Object));
  });

  test("is idempotent across a refund's sibling events / replay (already recorded → no-op)", async () => {
    // Stripe emits refund.created, charge.refunded, refund.updated for ONE refund.
    // Once re_555 is recorded, the later events must be a no-op — not a 500.
    const client = supabase({
      snapshot: { id: "snap_1", booking_ref: "RES-1", partner_id: "p_1", currency: "EUR", gross_amount_minor: 5500, commission_amount_minor: 1100 },
      payable: { outstanding_amount_minor: 4400 },
      priorRefunds: [{ id: "ref_existing", amount_minor: 5500, stripe_refund_id: "re_555" }],
    });
    const outcome = await handleRefundEvent(client as never, EVENT as never, "rmi");
    expect(outcome).toEqual({ ignored: false, refundId: "ref_existing", refundCreated: false });
    expect(client.rpc).not.toHaveBeenCalled();
  });

  test("ignores a refund with no matching snapshot (never throws)", async () => {
    const client = supabase({ snapshot: null });
    const outcome = await handleRefundEvent(client as never, EVENT as never, "rmi");
    expect(outcome).toEqual({ ignored: true, reason: "no financial snapshot for charge" });
    expect(client.rpc).not.toHaveBeenCalled();
  });

  test("ignores a non-succeeded refund", async () => {
    const pending = {
      id: "evt_p",
      type: "refund.created",
      created: 1785240000,
      data: { object: { id: "re_p", charge: "ch_p", amount: 100, currency: "eur", status: "pending" } },
    };
    const client = supabase({ snapshot: { id: "s" } });
    const outcome = await handleRefundEvent(client as never, pending as never, "rmi");
    expect(outcome).toMatchObject({ ignored: true });
  });
});

import { describe, expect, test, vi } from "vitest";

import { createDraftBatches, groupPayablesIntoBatches, type BatchablePayable } from "@/lib/finance/batches";

function payable(overrides: Partial<BatchablePayable>): BatchablePayable {
  return {
    id: "p",
    partner_id: "A",
    currency: "EUR",
    outstanding_amount_minor: 4400,
    eligibility_status: "eligible",
    ...overrides,
  };
}

describe("batch grouping", () => {
  test("groups eligible unsettled payables by partner and currency", () => {
    const groups = groupPayablesIntoBatches(
      [
        payable({ id: "p1", partner_id: "A", currency: "EUR", outstanding_amount_minor: 4400 }),
        payable({ id: "p2", partner_id: "A", currency: "EUR", outstanding_amount_minor: 3300, eligibility_status: "partially_settled" }),
        payable({ id: "p3", partner_id: "B", currency: "EUR", outstanding_amount_minor: 5500 }),
        payable({ id: "p4", partner_id: "A", currency: "USD", outstanding_amount_minor: 2000 }),
      ],
      "run1",
    );

    const byKey = Object.fromEntries(groups.map((g) => [`${g.partnerId}:${g.currency}`, g]));
    expect(Object.keys(byKey).sort()).toEqual(["A:EUR", "A:USD", "B:EUR"]);
    expect(byKey["A:EUR"]!.totalAmountMinor).toBe(7700);
    expect(byKey["A:EUR"]!.itemCount).toBe(2);
    expect(byKey["A:USD"]!.totalAmountMinor).toBe(2000);
    expect(byKey["A:EUR"]!.idempotencyKey).toBe("batch:run1:A:EUR");
  });

  test("excludes settled, blocked, pending and cancelled payables", () => {
    const groups = groupPayablesIntoBatches(
      [
        payable({ id: "s", eligibility_status: "settled" }),
        payable({ id: "b", eligibility_status: "blocked" }), // e.g. inactive partner upstream
        payable({ id: "pend", eligibility_status: "pending" }),
        payable({ id: "c", eligibility_status: "cancelled" }),
      ],
      "run1",
    );
    expect(groups).toHaveLength(0);
  });

  test("skips zero-outstanding payables and rejects negative amounts", () => {
    expect(groupPayablesIntoBatches([payable({ id: "z", outstanding_amount_minor: 0 })], "r")).toHaveLength(0);
    expect(() => groupPayablesIntoBatches([payable({ id: "n", outstanding_amount_minor: -1 })], "r")).toThrow(
      /negative/i,
    );
  });

  test("is deterministic regardless of input ordering", () => {
    const a = payable({ id: "p1", outstanding_amount_minor: 100 });
    const b = payable({ id: "p2", outstanding_amount_minor: 200 });
    expect(groupPayablesIntoBatches([a, b], "r")).toEqual(groupPayablesIntoBatches([b, a], "r"));
  });
});

describe("draft batch creation", () => {
  // No-op query so the carry-forward step (added in Phase 3C.7) finds no open
  // adjustments and does not change the net in these tests.
  function emptyQuery() {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "in"]) q[m] = () => q;
    q.insert = async () => ({ error: null });
    q.then = (res: (v: { data: unknown[]; error: null }) => unknown) => Promise.resolve({ data: [], error: null }).then(res);
    return q;
  }

  function client(result: { batch_id: string; batch_created: boolean; items_added: number }) {
    const rpc = vi.fn(async (_name: string, _args?: unknown) => {
      void _name;
      void _args;
      return { data: [result], error: null };
    });
    const from = vi.fn(() => emptyQuery());
    return { client: { rpc, from }, rpc };
  }

  const GROUP = groupPayablesIntoBatches(
    [payable({ id: "p1", outstanding_amount_minor: 4400 }), payable({ id: "p2", outstanding_amount_minor: 3300 })],
    "run1",
  );

  test("creates a batch with the correct total, count and idempotency key", async () => {
    const { client: c, rpc } = client({ batch_id: "batch_1", batch_created: true, items_added: 2 });
    const created = await createDraftBatches(c as never, GROUP);
    expect(created[0]).toEqual({
      idempotencyKey: "batch:run1:A:EUR",
      batchId: "batch_1",
      batchCreated: true,
      itemsAdded: 2,
      subtotalMinor: 7700,
      adjustmentsAppliedMinor: 0,
      netTransferMinor: 7700,
    });

    const args = rpc.mock.calls[0]![1] as { p_batch: Record<string, unknown> };
    expect(args.p_batch).toMatchObject({
      idempotency_key: "batch:run1:A:EUR",
      total_amount_minor: 7700,
      item_count: 2,
      status: "draft",
    });
  });

  test("is idempotent: re-running returns the existing batch and adds no items", async () => {
    const { client: c } = client({ batch_id: "batch_1", batch_created: false, items_added: 0 });
    const created = await createDraftBatches(c as never, GROUP);
    expect(created[0]!.batchCreated).toBe(false);
    expect(created[0]!.itemsAdded).toBe(0);
  });
});

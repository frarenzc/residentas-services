import { expect, test, vi } from "vitest";

import { createPayableForSnapshot, reevaluatePayable } from "@/lib/finance/payables";
import type { EligibilityFacts } from "@/lib/finance/eligibility";

type RpcResult = { data: unknown; error: { message: string } | null };

function rpcClient(handlers: Record<string, () => RpcResult>) {
  const rpc = vi.fn(async (name: string, _args?: unknown) => {
    void _args;
    const handler = handlers[name];
    if (!handler) throw new Error(`unexpected rpc ${name}`);
    return handler();
  });
  return { client: { rpc }, rpc };
}

const SNAPSHOT_INPUT = {
  financialSnapshotId: "11111111-1111-1111-1111-111111111111",
  partnerId: "22222222-2222-2222-2222-222222222222",
  bookingRef: "RES-PAY1",
  currency: "EUR",
  grossAmountMinor: 5500,
  commissionAmountMinor: 1100,
  paymentStatus: "paid",
  bookingStatus: "confirmed",
  partnerActive: true,
  now: "2026-07-28T12:00:00.000Z",
};

test("creates a payable from a snapshot and records the initial status event", async () => {
  const { client, rpc } = rpcClient({
    create_partner_payable: () => ({
      data: [{ payable_id: "pay_1", payable_created: true, event_created: true }],
      error: null,
    }),
  });

  const result = await createPayableForSnapshot(client as never, SNAPSHOT_INPUT);

  expect(result).toEqual({ payableId: "pay_1", payableCreated: true, eventCreated: true, status: "pending" });
  const args = rpc.mock.calls[0]![1] as { p_payable: Record<string, unknown>; p_event: Record<string, unknown> };
  expect(args.p_payable).toMatchObject({
    financial_snapshot_id: SNAPSHOT_INPUT.financialSnapshotId,
    partner_id: SNAPSHOT_INPUT.partnerId,
    gross_amount_minor: 5500,
    commission_amount_minor: 1100,
    payable_amount_minor: 5500, // Phase 4B: supplier payable = full gross, not 4400
    outstanding_amount_minor: 5500,
    settled_amount_minor: 0,
    eligibility_status: "pending",
  });
  expect(args.p_event.idempotency_key).toBe(
    `payable-create:${SNAPSHOT_INPUT.financialSnapshotId}:${SNAPSHOT_INPUT.partnerId}`,
  );
});

test("is idempotent: an existing payable returns without re-creating", async () => {
  const { client } = rpcClient({
    create_partner_payable: () => ({
      data: [{ payable_id: "pay_existing", payable_created: false, event_created: false }],
      error: null,
    }),
  });

  const result = await createPayableForSnapshot(client as never, SNAPSHOT_INPUT);
  expect(result.payableCreated).toBe(false);
  expect(result.payableId).toBe("pay_existing");
});

test("rejects a payable whose commission exceeds gross", async () => {
  const { client } = rpcClient({ create_partner_payable: () => ({ data: [], error: null }) });
  await expect(
    createPayableForSnapshot(client as never, { ...SNAPSHOT_INPUT, commissionAmountMinor: 6000 }),
  ).rejects.toThrow(/exceed/i);
});

test("surfaces create failures so the caller can retry", async () => {
  const { client } = rpcClient({
    create_partner_payable: () => ({ data: null, error: { message: "db down" } }),
  });
  await expect(createPayableForSnapshot(client as never, SNAPSHOT_INPUT)).rejects.toThrow(/db down/i);
});

const EVAL_FACTS: EligibilityFacts = {
  currentStatus: "pending",
  paymentStatus: "paid",
  bookingStatus: "confirmed",
  partnerActive: true,
  serviceCompletedAt: "2026-07-27T09:00:00.000Z",
  cancellationDeadlineAt: null,
  now: "2026-07-28T12:00:00.000Z",
};

test("re-evaluation applies a real transition and appends one event", async () => {
  const { client, rpc } = rpcClient({
    apply_payable_eligibility: () => ({ data: [{ applied: true, event_created: true }], error: null }),
  });

  const result = await reevaluatePayable(client as never, "pay_1", EVAL_FACTS);
  expect(result).toEqual({ applied: true, eventCreated: true, status: "eligible" });
  const args = rpc.mock.calls[0]![1] as { p_to_status: string; p_event: { idempotency_key: string } };
  expect(args.p_to_status).toBe("eligible");
  expect(args.p_event.idempotency_key).toBe("payable-event:pay_1:eligible");
});

test("re-evaluation is idempotent: an unchanged status is a no-op", async () => {
  const { client } = rpcClient({
    apply_payable_eligibility: () => ({ data: [{ applied: false, event_created: false }], error: null }),
  });

  const result = await reevaluatePayable(client as never, "pay_1", EVAL_FACTS);
  expect(result.applied).toBe(false);
  expect(result.eventCreated).toBe(false);
});

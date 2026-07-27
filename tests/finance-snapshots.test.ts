import { expect, test, vi } from "vitest";

import { recordInitialFinanceForPaidBooking } from "@/lib/finance/snapshots";

type FinanceRpcArgs = {
  p_snapshot: Record<string, unknown>;
  p_ledger_entries: Array<{ event_type: string }>;
};

function supabaseRpc(result = { snapshot_id: "snap_123", snapshot_created: true, ledger_entries_created: 3 }) {
  const rpc = vi.fn(async (name: string, args: FinanceRpcArgs) => {
    void name;
    void args;
    return { data: [result], error: null };
  });
  return { client: { rpc }, rpc };
}

const INPUT = {
  bookingRef: "RES-FIN123",
  stripeAccountKey: "rmi",
  checkoutSessionId: "cs_test_123",
  paymentIntentId: "pi_test_123",
  chargeId: "ch_test_123",
  currency: "eur",
  grossAmountMinor: 5500,
  serviceType: "transfer",
  propertyCode: "arco",
  paymentStatus: "paid",
  paidAt: "2026-07-27T10:00:00.000Z",
  isTest: true,
  sourceEventId: "evt_test_123",
};

test("records one snapshot and exactly three initial ledger entries", async () => {
  const { client, rpc } = supabaseRpc();

  const result = await recordInitialFinanceForPaidBooking(client as never, INPUT);

  expect(result).toEqual({
    snapshotId: "snap_123",
    snapshotCreated: true,
    ledgerEntriesCreated: 3,
  });
  expect(rpc).toHaveBeenCalledWith("record_initial_finance_records", expect.any(Object));

  const args = rpc.mock.calls[0]![1];
  expect(args.p_snapshot).toMatchObject({
    booking_ref: "RES-FIN123",
    stripe_account_key: "rmi",
    stripe_checkout_session_id: "cs_test_123",
    stripe_payment_intent_id: "pi_test_123",
    stripe_charge_id: "ch_test_123",
    currency: "EUR",
    gross_amount_minor: 5500,
    commission_rate_bps: 2000,
    commission_amount_minor: 1100,
    partner_amount_minor: 4400,
    is_test: true,
  });
  expect(args.p_ledger_entries).toHaveLength(3);
  expect(args.p_ledger_entries.map((entry: { event_type: string }) => entry.event_type)).toEqual([
    "PAYMENT_CONFIRMED",
    "COMMISSION_RECOGNIZED",
    "PARTNER_PAYABLE_CREATED",
  ]);
});

test("returns an existing snapshot result without requiring duplicate ledger writes", async () => {
  const { client } = supabaseRpc({
    snapshot_id: "snap_existing",
    snapshot_created: false,
    ledger_entries_created: 0,
  });

  await expect(recordInitialFinanceForPaidBooking(client as never, INPUT)).resolves.toEqual({
    snapshotId: "snap_existing",
    snapshotCreated: false,
    ledgerEntriesCreated: 0,
  });
});

test("fails safely when required trusted payment identifiers are missing", async () => {
  const { client } = supabaseRpc();

  await expect(
    recordInitialFinanceForPaidBooking(client as never, { ...INPUT, paymentIntentId: "" }),
  ).rejects.toThrow(/paymentIntentId/i);
});

test("surfaces database failures so Stripe can retry", async () => {
  const rpc = vi.fn(async (name: string, args: FinanceRpcArgs) => {
    void name;
    void args;
    return {
      data: null,
      error: { message: "db unavailable" },
    };
  });

  await expect(recordInitialFinanceForPaidBooking({ rpc } as never, INPUT)).rejects.toThrow(/db unavailable/i);
});

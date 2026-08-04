import { expect, test, vi } from "vitest";

import { recordInitialFinanceForPaidBooking } from "@/lib/finance/snapshots";

type FinanceRpcArgs = {
  p_snapshot: Record<string, unknown>;
  p_ledger_entries: Array<{ event_type: string }>;
};

// The seeded default partner + catch-all mapping (mirrors the Slice 3 migration
// seed). Every context resolves here at 2000 bps, so the numeric expectations
// below are identical to Slice 2 behavior.
const DEFAULT_PARTNER = {
  id: "partner_default",
  partner_code: "residentas-default",
  legal_name: "Residentas (default partner)",
  display_name: "Residentas",
  active: true,
  default_commission_bps: 2000,
  stripe_account_key: null,
  metadata: null,
};
const CATCH_ALL_MAPPING = {
  id: "map_default",
  partner_id: "partner_default",
  property_code: null,
  hotel: null,
  service_type: null,
  stripe_account_key: null,
  priority: 1000,
  active: true,
  valid_from: null,
  valid_until: null,
};

function financeClient(options?: {
  rpcResult?: { snapshot_id: string; snapshot_created: boolean; ledger_entries_created: number };
  rpcError?: { message: string };
  partners?: unknown[];
  mappings?: unknown[];
}) {
  const rpcResult = options?.rpcResult ?? {
    snapshot_id: "snap_123",
    snapshot_created: true,
    ledger_entries_created: 3,
  };
  const partners = options?.partners ?? [DEFAULT_PARTNER];
  const mappings = options?.mappings ?? [CATCH_ALL_MAPPING];

  const rpc = vi.fn(async (name: string, args: FinanceRpcArgs) => {
    void name;
    void args;
    return options?.rpcError ? { data: null, error: options.rpcError } : { data: [rpcResult], error: null };
  });

  const from = vi.fn((table: string) => ({
    select: async () => {
      if (table === "finance_partners") return { data: partners, error: null };
      if (table === "finance_partner_mappings") return { data: mappings, error: null };
      return { data: [], error: null };
    },
  }));

  return { client: { rpc, from }, rpc, from };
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
  const { client, rpc } = financeClient();

  const result = await recordInitialFinanceForPaidBooking(client as never, INPUT);

  expect(result).toEqual({
    snapshotId: "snap_123",
    snapshotCreated: true,
    ledgerEntriesCreated: 3,
    partnerId: "partner_default",
    bookingRef: "RES-FIN123",
    currency: "EUR",
    grossAmountMinor: 5500,
    commissionAmountMinor: 1100,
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
    partner_amount_minor: 5500, // Phase 4B: supplier payable = full gross, not 4400
    is_test: true,
    // Slice 3: partner is now resolved (no longer hard-coded null).
    partner_id: "partner_default",
  });
  const snapshotMetadata = args.p_snapshot.metadata as Record<string, unknown>;
  expect(snapshotMetadata).toMatchObject({
    partnerId: "partner_default",
    partnerCode: "residentas-default",
    commissionRateBps: 2000,
    commissionSource: "partner:residentas-default:default_commission_bps",
  });
  expect(args.p_ledger_entries).toHaveLength(3);
  expect(args.p_ledger_entries.map((entry: { event_type: string }) => entry.event_type)).toEqual([
    "PAYMENT_CONFIRMED",
    "COMMISSION_RECOGNIZED",
    "PARTNER_PAYABLE_CREATED",
  ]);
});

test("returns an existing snapshot result without requiring duplicate ledger writes", async () => {
  const { client } = financeClient({
    rpcResult: { snapshot_id: "snap_existing", snapshot_created: false, ledger_entries_created: 0 },
  });

  await expect(recordInitialFinanceForPaidBooking(client as never, INPUT)).resolves.toEqual({
    snapshotId: "snap_existing",
    snapshotCreated: false,
    ledgerEntriesCreated: 0,
    partnerId: "partner_default",
    bookingRef: "RES-FIN123",
    currency: "EUR",
    grossAmountMinor: 5500,
    commissionAmountMinor: 1100,
  });
});

test("fails safely when required trusted payment identifiers are missing", async () => {
  const { client } = financeClient();

  await expect(
    recordInitialFinanceForPaidBooking(client as never, { ...INPUT, paymentIntentId: "" }),
  ).rejects.toThrow(/paymentIntentId/i);
});

test("rejects a booking with no resolvable partner mapping", async () => {
  const { client } = financeClient({ mappings: [] });

  await expect(recordInitialFinanceForPaidBooking(client as never, INPUT)).rejects.toThrow(
    /partner mapping/i,
  );
});

test("surfaces database failures so Stripe can retry", async () => {
  const { client } = financeClient({ rpcError: { message: "db unavailable" } });

  await expect(recordInitialFinanceForPaidBooking(client as never, INPUT)).rejects.toThrow(
    /db unavailable/i,
  );
});

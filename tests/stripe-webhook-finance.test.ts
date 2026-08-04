import { afterEach, beforeEach, expect, test, vi } from "vitest";

const constructEvent = vi.fn();
const retrievePaymentIntent = vi.fn(async (id: string, params: Record<string, unknown>) => {
  void id;
  void params;
  return {
    id: "pi_test_123",
    latest_charge: "ch_test_123" as string | null,
  };
});
const getStripeClient = vi.fn((account: string) => {
  void account;
  return {
  webhooks: { constructEvent },
  paymentIntents: { retrieve: retrievePaymentIntent },
  };
});

vi.mock("@/lib/stripe", () => ({ getStripeClient: (account: string) => getStripeClient(account) }));

const recordInitialFinanceForPaidBooking = vi.fn(async (client: unknown, input: Record<string, unknown>) => {
  void client;
  void input;
  return {
    snapshotId: "snap_123",
    snapshotCreated: true,
    ledgerEntriesCreated: 3,
    partnerId: "partner_default",
    bookingRef: "RES-FIN123",
    currency: "EUR",
    grossAmountMinor: 5500,
    commissionAmountMinor: 1100,
  };
});
vi.mock("@/lib/finance/snapshots", () => ({ recordInitialFinanceForPaidBooking }));

const createPayableForSnapshot = vi.fn(async (client: unknown, input: Record<string, unknown>) => {
  void client;
  void input;
  return { payableId: "pay_123", payableCreated: true, eventCreated: true, status: "pending" };
});
vi.mock("@/lib/finance/payables", () => ({ createPayableForSnapshot }));

const enqueueGuestInvoice = vi.fn(async (client: unknown, input: Record<string, unknown>) => {
  void client;
  void input;
  return { skipped: true as const, reason: "events disabled" };
});
vi.mock("@/lib/finance/invoice-events", () => ({
  enqueueGuestInvoice,
  enqueueGuestCreditNote: vi.fn(async () => ({ skipped: true, reason: "events disabled" })),
  enqueueCommissionInvoice: vi.fn(async () => ({ skipped: true, reason: "events disabled" })),
}));

type ClaimResult =
  | { kind: "claimed"; id: string }
  | { kind: "already_processed"; id: string; status: "processed" | "ignored" }
  | { kind: "in_progress"; id: string };

const claimStripeEvent = vi.fn(async (): Promise<ClaimResult> => ({ kind: "claimed", id: "stripe_event_row_123" }));
const markStripeEventProcessed = vi.fn(async () => {});
const markStripeEventIgnored = vi.fn(async () => {});
const markStripeEventFailed = vi.fn(async () => {});
vi.mock("@/lib/finance/stripe-events", () => ({
  claimStripeEvent,
  markStripeEventProcessed,
  markStripeEventIgnored,
  markStripeEventFailed,
}));

const inserted: { table: string; row: Record<string, unknown> }[] = [];
let existingRows: unknown[] = [];
let bookingReadError: unknown = null;
let bookingReadRow: Record<string, unknown> | null = null;

function makeQuery(table: string) {
  const builder = {
    select: () => builder,
    or: () => builder,
    limit: async () => ({ data: existingRows, error: null }),
    insert: async (row: Record<string, unknown>) => {
      inserted.push({ table, row });
      if (table === "bookings") bookingReadRow = row;
      return { error: null };
    },
    eq: () => builder,
    maybeSingle: async () => ({ data: bookingReadRow, error: bookingReadError }),
  };
  return builder;
}

vi.mock("@/lib/supabaseAdmin", () => ({
  supabaseAdmin: { from: (table: string) => makeQuery(table) },
  getSupabaseAdmin: () => ({ from: (table: string) => makeQuery(table) }),
  resetSupabaseAdminForTests: () => {},
}));

const { handleStripeWebhook } = await import("@/lib/stripe-webhook");

const SESSION = {
  id: "cs_test_123",
  payment_status: "paid",
  currency: "eur",
  amount_total: 5500,
  payment_intent: "pi_test_123",
  metadata: {
    ref: "RES-FIN123",
    type: "transfer",
    guest: "Ana Lopes",
    hotel: "Residentas Arco do Bandeira",
    email: "ana@example.com",
    price: "55",
    status: "pending",
    property_code: "arco",
    stripe_account_key: "rmi",
  },
};

function event(overrides: Record<string, unknown> = {}) {
  return {
    id: "evt_test_123",
    type: "checkout.session.completed",
    livemode: false,
    api_version: "2026-01-01",
    data: { object: { ...SESSION, ...overrides } },
  };
}

function request() {
  return new Request("http://localhost:3002/api/stripe/webhook/rmi", {
    method: "POST",
    headers: { "stripe-signature": "t=1,v1=placeholder" },
    body: "{}",
  }) as never;
}

beforeEach(() => {
  inserted.length = 0;
  existingRows = [];
  bookingReadError = null;
  bookingReadRow = null;
  constructEvent.mockReset();
  retrievePaymentIntent.mockClear();
  getStripeClient.mockClear();
  recordInitialFinanceForPaidBooking.mockClear();
  claimStripeEvent.mockClear();
  markStripeEventProcessed.mockClear();
  markStripeEventIgnored.mockClear();
  markStripeEventFailed.mockClear();
  constructEvent.mockReturnValue(event());
  retrievePaymentIntent.mockResolvedValue({ id: "pi_test_123", latest_charge: "ch_test_123" });
  recordInitialFinanceForPaidBooking.mockResolvedValue({
    snapshotId: "snap_123",
    snapshotCreated: true,
    ledgerEntriesCreated: 3,
    partnerId: "partner_default",
    bookingRef: "RES-FIN123",
    currency: "EUR",
    grossAmountMinor: 5500,
    commissionAmountMinor: 1100,
  });
  createPayableForSnapshot.mockClear();
  enqueueGuestInvoice.mockClear();
  claimStripeEvent.mockResolvedValue({ kind: "claimed", id: "stripe_event_row_123" });
  vi.stubEnv("FINANCE_LEDGER_ENABLED", "true");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET_RMI", "whsec_placeholder");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

test("paid webhook creates booking finance records and marks the Stripe event processed", async () => {
  const response = await handleStripeWebhook(request(), "rmi");

  expect(response.status).toBe(200);
  expect(inserted.some((row) => row.table === "bookings")).toBe(true);
  expect(recordInitialFinanceForPaidBooking).toHaveBeenCalledTimes(1);
  // Phase 6: payment success also creates the partner payable (idempotent).
  expect(createPayableForSnapshot).toHaveBeenCalledTimes(1);
  expect(createPayableForSnapshot.mock.calls[0]![1]).toMatchObject({
    financialSnapshotId: "snap_123",
    partnerId: "partner_default",
    grossAmountMinor: 5500,
    commissionAmountMinor: 1100,
  });
  expect(recordInitialFinanceForPaidBooking.mock.calls[0]![1]).toMatchObject({
    bookingRef: "RES-FIN123",
    stripeAccountKey: "rmi",
    checkoutSessionId: "cs_test_123",
    paymentIntentId: "pi_test_123",
    chargeId: "ch_test_123",
    grossAmountMinor: 5500,
    isTest: true,
  });
  expect(markStripeEventProcessed).toHaveBeenCalledWith(expect.anything(), "stripe_event_row_123");
});

test("payment success drives the full chain: snapshot → ledger → payable → guest invoice event", async () => {
  const response = await handleStripeWebhook(request(), "rmi");

  expect(response.status).toBe(200);
  // snapshot + ledger
  expect(recordInitialFinanceForPaidBooking).toHaveBeenCalledTimes(1);
  // partner payable
  expect(createPayableForSnapshot).toHaveBeenCalledTimes(1);
  // guest invoice event (enqueue invoked; it internally no-ops while the flag is off)
  expect(enqueueGuestInvoice).toHaveBeenCalledTimes(1);
  expect(enqueueGuestInvoice.mock.calls[0]![1]).toMatchObject({
    financialSnapshotId: "snap_123",
    amountMinor: 5500,
    currency: "EUR",
  });
});

test("already processed Stripe events do not duplicate bookings or finance records", async () => {
  claimStripeEvent.mockResolvedValue({ kind: "already_processed", id: "row", status: "processed" });

  const response = await handleStripeWebhook(request(), "rmi");
  const json = await response.json();

  expect(json).toMatchObject({ received: true, duplicate: true });
  expect(inserted).toHaveLength(0);
  expect(recordInitialFinanceForPaidBooking).not.toHaveBeenCalled();
});

test("concurrent in-progress Stripe events are acknowledged without duplicate work", async () => {
  claimStripeEvent.mockResolvedValue({ kind: "in_progress", id: "row" });

  const response = await handleStripeWebhook(request(), "rmi");
  const json = await response.json();

  expect(json).toMatchObject({ received: true, duplicate: true, processing: true });
  expect(inserted).toHaveLength(0);
  expect(recordInitialFinanceForPaidBooking).not.toHaveBeenCalled();
});

test("a missing payment intent fails safely and records the failure for retry", async () => {
  constructEvent.mockReturnValue(event({ payment_intent: null }));

  const response = await handleStripeWebhook(request(), "rmi");

  expect(response.status).toBe(500);
  expect(markStripeEventFailed).toHaveBeenCalledWith(
    expect.anything(),
    "stripe_event_row_123",
    expect.stringMatching(/payment intent/i),
  );
});

test("missing charge id remains nullable without duplicating finance records", async () => {
  retrievePaymentIntent.mockResolvedValue({ id: "pi_test_123", latest_charge: null });

  const response = await handleStripeWebhook(request(), "rmi");

  expect(response.status).toBe(200);
  expect(recordInitialFinanceForPaidBooking).toHaveBeenCalledTimes(1);
  expect(recordInitialFinanceForPaidBooking.mock.calls[0]![1]).toMatchObject({ chargeId: null });
});

test("database finance failure returns a retriable webhook response", async () => {
  recordInitialFinanceForPaidBooking.mockRejectedValue(new Error("finance db down"));

  const response = await handleStripeWebhook(request(), "rmi");

  expect(response.status).toBe(500);
  expect(markStripeEventFailed).toHaveBeenCalledWith(
    expect.anything(),
    "stripe_event_row_123",
    "finance db down",
  );
});

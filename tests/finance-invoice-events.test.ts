import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  enqueueCommissionInvoice,
  enqueueGuestCreditNote,
  enqueueGuestInvoice,
  processInvoiceEvent,
} from "@/lib/finance/invoice-events";
import { processInvoiceQueue } from "@/lib/invoiceexpress/worker";
import { redact } from "@/lib/invoiceexpress/client";
import type { InvoiceExpressConfig } from "@/lib/invoiceexpress/config";
import type { InvoiceEventRow } from "@/lib/invoiceexpress/documents";

// ---- Layer 1: durable event creation --------------------------------------

function rpcClient(result = { event_id: "ie_1", created: true }) {
  const rpc = vi.fn(async (_name: string, _args?: unknown) => {
    void _name;
    void _args;
    return { data: [result], error: null };
  });
  return { client: { rpc }, rpc };
}

describe("Layer 1 — invoice event creation (flag-gated)", () => {
  afterEach(() => vi.unstubAllEnvs());

  test("is inert when INVOICEEXPRESS_EVENTS_ENABLED is not set", async () => {
    const { client, rpc } = rpcClient();
    const r = await enqueueGuestInvoice(client as never, {
      financialSnapshotId: "snap_1",
      bookingRef: "RES-1",
      amountMinor: 5500,
      currency: "EUR",
    });
    expect(r).toEqual({ skipped: true, reason: expect.stringMatching(/EVENTS_ENABLED/) });
    expect(rpc).not.toHaveBeenCalled();
  });

  describe("with events enabled", () => {
    beforeEach(() => vi.stubEnv("INVOICEEXPRESS_EVENTS_ENABLED", "true"));

    test("guest payment → GUEST_INVOICE_REQUIRED event", async () => {
      const { client, rpc } = rpcClient();
      const r = await enqueueGuestInvoice(client as never, {
        financialSnapshotId: "snap_1",
        bookingRef: "RES-1",
        amountMinor: 5500,
        currency: "EUR",
        customer: { name: "Ana Lopes", email: "ana@example.test", taxNumber: "123456789" },
        service: { serviceType: "transfer", property: "Residentas Arco", propertyCode: "arco" },
      });
      expect(r).toEqual({ skipped: false, eventId: "ie_1", created: true });
      const arg = (rpc.mock.calls[0]![1] as { p_event: Record<string, unknown> }).p_event;
      expect(arg).toMatchObject({ event_type: "GUEST_INVOICE_REQUIRED", idempotency_key: "invoice:guest:snap_1" });
      expect(arg.payload).toMatchObject({
        kind: "guest_invoice",
        bookingRef: "RES-1",
        customer: { name: "Ana Lopes" },
        service: { serviceType: "transfer" },
      });
    });

    test("refund → GUEST_CREDIT_NOTE_REQUIRED event", async () => {
      const { client, rpc } = rpcClient();
      await enqueueGuestCreditNote(client as never, { refundId: "ref_1", financialSnapshotId: "snap_1", bookingRef: "RES-1", amountMinor: 2750, currency: "EUR" });
      const arg = (rpc.mock.calls[0]![1] as { p_event: Record<string, unknown> }).p_event;
      expect(arg).toMatchObject({ event_type: "GUEST_CREDIT_NOTE_REQUIRED", idempotency_key: "invoice:credit-note:ref_1" });
    });

    test("month end → PARTNER_COMMISSION_INVOICE_REQUIRED event", async () => {
      const { client, rpc } = rpcClient();
      await enqueueCommissionInvoice(client as never, { partnerId: "partner_1", period: "2026-07", amountMinor: 1100, currency: "EUR" });
      const arg = (rpc.mock.calls[0]![1] as { p_event: Record<string, unknown> }).p_event;
      expect(arg).toMatchObject({ event_type: "PARTNER_COMMISSION_INVOICE_REQUIRED", idempotency_key: "invoice:commission:partner_1:2026-07" });
    });

    test("idempotent retries surface created=false without duplicating", async () => {
      const { client } = rpcClient({ event_id: "ie_1", created: false });
      const r = await enqueueGuestInvoice(client as never, { financialSnapshotId: "snap_1", bookingRef: null, amountMinor: 5500, currency: "EUR" });
      expect(r).toEqual({ skipped: false, eventId: "ie_1", created: false });
    });
  });
});

// ---- Layer 2: API processing (flag-gated, config-guarded) ------------------

const FULL_CONFIG: InvoiceExpressConfig = {
  accountName: "acme",
  apiKey: "sk_secret_value",
  invoiceSeries: "FT",
  creditNoteSeries: "NC",
  commissionSeries: "FTC",
  vatConfigured: true,
};

const EVENT: InvoiceEventRow = {
  id: "ie_1",
  event_type: "GUEST_INVOICE_REQUIRED",
  idempotency_key: "invoice:guest:snap_1",
  payload: {
    kind: "guest_invoice",
    bookingRef: "RES-1",
    amountMinor: 5500,
    currency: "EUR",
    customer: { name: "Ana Lopes", email: "ana@example.test", taxNumber: "123456789" },
    service: { serviceType: "transfer", property: "Residentas Arco", propertyCode: "arco" },
  },
  processing_status: "pending",
  retry_count: 0,
  max_retries: 5,
};

function invoiceEventsClient(opts: { claimData?: unknown } = {}) {
  const updates: Array<Record<string, unknown>> = [];
  const from = vi.fn(() => {
    const builder: Record<string, unknown> = {
      update(p: Record<string, unknown>) {
        updates.push(p);
        return builder;
      },
      eq() {
        return builder;
      },
      in() {
        return builder;
      },
      select() {
        return builder;
      },
      maybeSingle: async () => ({ data: "claimData" in opts ? opts.claimData : { id: "ie_1" }, error: null }),
      then: (resolve: (v: unknown) => void) => resolve({ error: null }),
    };
    return builder;
  });
  return { client: { from }, updates };
}

function response(data: unknown, ok = true, status = 200, text = "") {
  return {
    ok,
    status,
    json: async () => data,
    text: async () => text,
  };
}

function fetchOk() {
  return vi.fn(async (_url: string, init: RequestInit) => ({
    ok: true,
    status: 200,
    json: async () =>
      init.method === "GET"
        ? { clients: [{ id: "cust_1", name: "Ana Lopes" }] }
        : { id: "doc_1", number: "FT/2026/1", status: "final", permalink: "https://invoice/doc", pdf_url: "https://invoice/doc.pdf" },
    text: async () => "",
  }));
}

describe("Layer 2 — API processing", () => {
  test("is a no-op when INVOICEEXPRESS_API_ENABLED is false", async () => {
    const { client } = invoiceEventsClient();
    const fetchFn = fetchOk();
    const r = await processInvoiceEvent(client as never, EVENT, { fetchFn, config: FULL_CONFIG, apiEnabled: false });
    expect(r).toEqual({ status: "skipped", reason: expect.stringMatching(/API_ENABLED/) });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  // Flag-matrix safety: API_ENABLED=true with EVENTS_ENABLED=false must NEVER
  // submit — not even a pre-existing queued event. Execution requires both flags.
  test("is a no-op when API is enabled but EVENTS is disabled (never submits)", async () => {
    const { client } = invoiceEventsClient();
    const fetchFn = fetchOk();
    const r = await processInvoiceEvent(client as never, EVENT, {
      fetchFn,
      config: FULL_CONFIG,
      apiEnabled: true,
      eventsEnabled: false,
    });
    expect(r).toEqual({ status: "skipped", reason: expect.stringMatching(/EVENTS_ENABLED/) });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test("blocks (never submits) when VAT configuration is missing", async () => {
    const { client } = invoiceEventsClient();
    const fetchFn = fetchOk();
    const r = await processInvoiceEvent(client as never, EVENT, {
      fetchFn,
      config: { ...FULL_CONFIG, vatConfigured: false },
      apiEnabled: true, eventsEnabled: true,
    });
    expect(r).toEqual({ status: "blocked", missing: ["VAT_CONFIGURATION"] });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test("blocks when the invoice series is missing", async () => {
    const { client } = invoiceEventsClient();
    const fetchFn = fetchOk();
    const r = await processInvoiceEvent(client as never, EVENT, {
      fetchFn,
      config: { ...FULL_CONFIG, invoiceSeries: null },
      apiEnabled: true, eventsEnabled: true,
    });
    expect(r.status).toBe("blocked");
    if (r.status === "blocked") expect(r.missing).toContain("INVOICEEXPRESS_INVOICE_SERIES");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  test("submits and stores the external document references on success", async () => {
    const { client, updates } = invoiceEventsClient();
    const fetchFn = fetchOk();
    const r = await processInvoiceEvent(client as never, EVENT, { fetchFn, config: FULL_CONFIG, apiEnabled: true, eventsEnabled: true });
    expect(r).toEqual({
      status: "completed",
      externalDocumentId: "doc_1",
      externalDocumentNumber: "FT/2026/1",
      customerId: "cust_1",
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    const completed = updates.find((u) => u.processing_status === "completed");
    expect(completed).toMatchObject({
      external_customer_id: "cust_1",
      external_document_id: "doc_1",
      external_document_number: "FT/2026/1",
      external_document_status: "final",
      external_document_url: "https://invoice/doc",
      external_pdf_url: "https://invoice/doc.pdf",
    });
  });

  test("creates a customer when lookup finds no reusable customer", async () => {
    const { client, updates } = invoiceEventsClient();
    const fetchFn = vi
      .fn()
      .mockResolvedValueOnce(response({ clients: [] }))
      .mockResolvedValueOnce(response({ client: { id: "cust_new", name: "Ana Lopes" } }))
      .mockResolvedValueOnce(response({ document: { id: "doc_1", number: "FT/2026/1" } }));
    const r = await processInvoiceEvent(client as never, EVENT, { fetchFn, config: FULL_CONFIG, apiEnabled: true, eventsEnabled: true });
    expect(r.status).toBe("completed");
    expect(fetchFn).toHaveBeenCalledTimes(3);
    const completed = updates.find((u) => u.processing_status === "completed");
    expect(completed).toMatchObject({ external_customer_id: "cust_new" });
  });

  test("records a failed API call for later inspection", async () => {
    const { client, updates } = invoiceEventsClient();
    const fetchFn = vi.fn(async () => ({
      ok: false,
      status: 500,
      json: async () => ({}),
      text: async () => "bad request api_key=sk_secret_value",
    }));
    const r = await processInvoiceEvent(client as never, EVENT, { fetchFn, config: FULL_CONFIG, apiEnabled: true, eventsEnabled: true });
    expect(r.status).toBe("failed");
    const failed = updates.find((u) => u.processing_status === "failed");
    expect(String(failed?.error)).not.toContain("sk_secret_value");
    expect(String(failed?.error)).toContain("[REDACTED]");
    expect(failed?.retry_count).toBe(1);
    expect(failed?.next_attempt_at).toEqual(expect.any(String));
  });

  test("non-retryable API failures become permanent failures", async () => {
    const { client, updates } = invoiceEventsClient();
    const fetchFn = vi.fn(async () => ({
      ok: false,
      status: 422,
      json: async () => ({}),
      text: async () => "validation failed",
    }));
    const r = await processInvoiceEvent(client as never, EVENT, { fetchFn, config: FULL_CONFIG, apiEnabled: true, eventsEnabled: true });
    expect(r).toMatchObject({ status: "failed", retryable: false, retryCount: 1, nextAttemptAt: null });
    const permanent = updates.find((u) => u.processing_status === "permanent_failed");
    expect(permanent).toMatchObject({ retry_count: 1, next_attempt_at: null });
  });

  test("does not resend a document that is not claimable (no duplicates)", async () => {
    const { client } = invoiceEventsClient({ claimData: null });
    const fetchFn = fetchOk();
    const r = await processInvoiceEvent(client as never, EVENT, { fetchFn, config: FULL_CONFIG, apiEnabled: true, eventsEnabled: true });
    expect(r).toEqual({ status: "skipped", reason: expect.stringMatching(/not claimable/) });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

test("redact hides an api key from log/error strings", () => {
  expect(redact('failed with api_key=sk_live_abc123 boom')).not.toContain("sk_live_abc123");
  expect(redact('{"api_key":"sk_live_abc123"}')).toContain("[REDACTED]");
});

describe("Queue worker", () => {
  test("does not poll when either feature flag is disabled", async () => {
    const from = vi.fn();
    const result = await processInvoiceQueue({ from } as never, {
      fetchFn: fetchOk(),
      config: FULL_CONFIG,
      eventsEnabled: true,
      apiEnabled: false,
    });
    expect(result).toMatchObject({ status: "skipped", scanned: 0 });
    expect(from).not.toHaveBeenCalled();
  });

  test("polls due pending events and processes each once", async () => {
    const updates: Array<Record<string, unknown>> = [];
    const builder: Record<string, unknown> = {
      select() {
        return builder;
      },
      in() {
        return builder;
      },
      or() {
        return builder;
      },
      order() {
        return builder;
      },
      limit: async () => ({ data: [EVENT], error: null }),
      update(p: Record<string, unknown>) {
        updates.push(p);
        return builder;
      },
      eq() {
        return builder;
      },
      maybeSingle: async () => ({ data: { id: "ie_1" }, error: null }),
      then: (resolve: (v: unknown) => void) => resolve({ error: null }),
    };
    const client = { from: vi.fn(() => builder) };
    const result = await processInvoiceQueue(client as never, {
      fetchFn: fetchOk(),
      config: FULL_CONFIG,
      eventsEnabled: true,
      apiEnabled: true,
      now: "2026-07-30T00:00:00.000Z",
    });
    expect(result).toMatchObject({ status: "completed", scanned: 1, completed: 1 });
    expect(updates.some((u) => u.processing_status === "processing")).toBe(true);
    expect(updates.some((u) => u.processing_status === "completed")).toBe(true);
  });
});

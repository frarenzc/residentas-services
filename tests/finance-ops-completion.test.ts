import { expect, test, vi } from "vitest";

import {
  markPayableEligibleManually,
  payableManualEligibleKey,
} from "@/lib/finance/payables";
import {
  computePartnerCommissionForPeriod,
  generateCommissionInvoiceEvent,
  periodBounds,
} from "@/lib/finance/commission-invoices";
import {
  buildMappingUpdate,
  buildPartnerUpdate,
  createFinancePartner,
  mappingIsWildcard,
  updatePartnerConfig,
  type FinancePartner,
  type FinancePartnerMapping,
} from "@/lib/finance/partners";
import { resolvePartnerFromData } from "@/lib/finance/partner-resolution";
import { refreshInvoiceEventStatus } from "@/lib/finance/invoice-events";

type Result = { data: unknown; error: { message: string } | null };

// Chainable query mock: any of select/eq/gte/lt/in/update/insert/order/limit
// returns the builder; awaiting it (or calling maybeSingle) yields the configured
// result for that table. rpc handlers are keyed by name.
function makeQuery(result: Result) {
  const q: Record<string, unknown> = {};
  for (const m of ["select", "eq", "gte", "lt", "in", "update", "insert", "order", "limit"]) {
    q[m] = () => q;
  }
  q.maybeSingle = async () => result;
  q.then = (res: (v: Result) => unknown, rej?: (e: unknown) => unknown) =>
    Promise.resolve(result).then(res, rej);
  return q;
}

function client(opts: {
  tables?: Record<string, Result>;
  rpc?: Record<string, (args: unknown) => Result>;
}) {
  const rpc = vi.fn(async (name: string, args?: unknown) => {
    const handler = opts.rpc?.[name];
    if (!handler) throw new Error(`unexpected rpc ${name}`);
    return handler(args);
  });
  const from = vi.fn((table: string) => makeQuery(opts.tables?.[table] ?? { data: [], error: null }));
  return { client: { from, rpc } as never, rpc, from };
}

const PARTNER = "22222222-2222-2222-2222-222222222222";

// ---- Part 1C: manual eligibility override ---------------------------------

test("manual eligibility override moves a pending payable to eligible with an audit event", async () => {
  const { client: c, rpc } = client({
    tables: { partner_payables: { data: { eligibility_status: "pending" }, error: null } },
    rpc: { apply_payable_eligibility: () => ({ data: [{ applied: true, event_created: true }], error: null }) },
  });

  const result = await markPayableEligibleManually(c, {
    payableId: "pay_1",
    actor: "owner@residentas.com",
    reason: "Service completed and confirmed by ops",
    now: "2026-07-31T10:00:00.000Z",
  });

  expect(result).toEqual({ applied: true, eventCreated: true, status: "eligible" });
  const args = rpc.mock.calls[0]![1] as {
    p_to_status: string;
    p_event: { idempotency_key: string; metadata: Record<string, unknown>; reason: string };
  };
  expect(args.p_to_status).toBe("eligible");
  expect(args.p_event.idempotency_key).toBe(payableManualEligibleKey("pay_1"));
  expect(args.p_event.metadata).toMatchObject({ source: "manual_eligibility_override", manual: true, actor: "owner@residentas.com" });
});

test("manual eligibility requires an actor and a reason", async () => {
  const { client: c } = client({ tables: { partner_payables: { data: { eligibility_status: "pending" }, error: null } } });
  await expect(markPayableEligibleManually(c, { payableId: "p", actor: "", reason: "x", now: "2026-07-31T00:00:00Z" })).rejects.toThrow(/acting user/i);
  await expect(markPayableEligibleManually(c, { payableId: "p", actor: "a", reason: "  ", now: "2026-07-31T00:00:00Z" })).rejects.toThrow(/reason/i);
});

test("manual eligibility refuses to reopen a settled payable", async () => {
  const { client: c } = client({ tables: { partner_payables: { data: { eligibility_status: "settled" }, error: null } } });
  await expect(
    markPayableEligibleManually(c, { payableId: "p", actor: "owner", reason: "r", now: "2026-07-31T00:00:00Z" }),
  ).rejects.toThrow(/settled/i);
});

// ---- Part 2C: monthly commission invoices ---------------------------------

test("periodBounds parses a calendar month into a half-open UTC range", () => {
  expect(periodBounds("2026-07")).toEqual({
    period: "2026-07",
    startIso: "2026-07-01T00:00:00.000Z",
    endIso: "2026-08-01T00:00:00.000Z",
    label: "July 2026",
  });
  expect(() => periodBounds("2026-13")).toThrow();
  expect(() => periodBounds("nope")).toThrow();
});

test("Scenario D: computes €2,000 commission from €10,000 of qualifying service value", async () => {
  const { client: c } = client({
    tables: {
      financial_snapshots: {
        data: [
          { id: "s1", booking_ref: "RES-1", currency: "EUR", gross_amount_minor: 600000, commission_amount_minor: 120000, paid_at: "2026-07-05T00:00:00Z", is_test: false },
          { id: "s2", booking_ref: "RES-2", currency: "EUR", gross_amount_minor: 400000, commission_amount_minor: 80000, paid_at: "2026-07-20T00:00:00Z", is_test: false },
        ],
        error: null,
      },
      finance_refunds: { data: [], error: null },
    },
  });

  const b = await computePartnerCommissionForPeriod(c, { partnerId: PARTNER, period: "2026-07" });
  expect(b.qualifyingCount).toBe(2);
  expect(b.grossServiceValueMinor).toBe(1000000);
  expect(b.commissionGrossMinor).toBe(200000);
  expect(b.refundedCommissionMinor).toBe(0);
  expect(b.finalCommissionMinor).toBe(200000);
  expect(b.currency).toBe("EUR");
  expect(b.mixedCurrency).toBe(false);
});

test("commission clawback is proportional to refunds (half refund → half commission)", async () => {
  const { client: c } = client({
    tables: {
      financial_snapshots: {
        data: [{ id: "s1", booking_ref: "RES-1", currency: "EUR", gross_amount_minor: 10000, commission_amount_minor: 2000, paid_at: "2026-07-05T00:00:00Z", is_test: false }],
        error: null,
      },
      finance_refunds: { data: [{ financial_snapshot_id: "s1", amount_minor: 5000, status: "completed" }], error: null },
    },
  });

  const b = await computePartnerCommissionForPeriod(c, { partnerId: PARTNER, period: "2026-07" });
  expect(b.commissionGrossMinor).toBe(2000);
  expect(b.refundedCommissionMinor).toBe(1000);
  expect(b.finalCommissionMinor).toBe(1000);
});

test("generate creates one commission event and is idempotent on partner+period", async () => {
  const snapshots = { data: [{ id: "s1", booking_ref: "RES-1", currency: "EUR", gross_amount_minor: 1000000, commission_amount_minor: 200000, paid_at: "2026-07-05T00:00:00Z", is_test: false }], error: null };
  let calls = 0;
  const { client: c, rpc } = client({
    tables: { financial_snapshots: snapshots, finance_refunds: { data: [], error: null } },
    rpc: {
      create_invoice_event: () => {
        calls += 1;
        return { data: [{ event_id: "evt_1", created: calls === 1 }], error: null };
      },
    },
  });

  const first = await generateCommissionInvoiceEvent(c, { partnerId: PARTNER, period: "2026-07", actor: "owner@residentas.com" });
  const second = await generateCommissionInvoiceEvent(c, { partnerId: PARTNER, period: "2026-07", actor: "owner@residentas.com" });

  expect(first).toMatchObject({ generated: true, created: true, eventId: "evt_1" });
  expect(second).toMatchObject({ generated: true, created: false, eventId: "evt_1" });
  const evt = rpc.mock.calls[0]![1] as { p_event: { event_type: string; payload: { amountMinor: number; period: string } } };
  expect(evt.p_event.event_type).toBe("PARTNER_COMMISSION_INVOICE_REQUIRED");
  expect(evt.p_event.payload).toMatchObject({ amountMinor: 200000, period: "2026-07" });
});

test("generate refuses when there is no commission to invoice", async () => {
  const { client: c } = client({
    tables: { financial_snapshots: { data: [], error: null }, finance_refunds: { data: [], error: null } },
  });
  const r = await generateCommissionInvoiceEvent(c, { partnerId: PARTNER, period: "2026-07", actor: "owner" });
  expect(r.generated).toBe(false);
});

test("generate refuses when the period mixes currencies", async () => {
  const { client: c } = client({
    tables: {
      financial_snapshots: {
        data: [
          { id: "s1", booking_ref: "RES-1", currency: "EUR", gross_amount_minor: 10000, commission_amount_minor: 2000, paid_at: "2026-07-05T00:00:00Z", is_test: false },
          { id: "s2", booking_ref: "RES-2", currency: "USD", gross_amount_minor: 10000, commission_amount_minor: 2000, paid_at: "2026-07-06T00:00:00Z", is_test: false },
        ],
        error: null,
      },
      finance_refunds: { data: [], error: null },
    },
  });
  const r = await generateCommissionInvoiceEvent(c, { partnerId: PARTNER, period: "2026-07", actor: "owner" });
  expect(r.generated).toBe(false);
  if (!r.generated) expect(r.reason).toMatch(/currenc/i);
});

// ---- Part 1A: partner administration --------------------------------------

test("buildPartnerUpdate validates commission and returns only mutable fields", () => {
  expect(buildPartnerUpdate({ display_name: "  RMI  ", active: false, default_commission_bps: 2000 })).toEqual({
    display_name: "RMI",
    active: false,
    default_commission_bps: 2000,
  });
  expect(() => buildPartnerUpdate({ default_commission_bps: 12000 })).toThrow(/basis points/i);
  expect(() => buildPartnerUpdate({ default_commission_bps: 20.5 })).toThrow();
  expect(() => buildPartnerUpdate({})).toThrow(/no editable/i);
});

test("updatePartnerConfig persists a validated patch", async () => {
  const updated: FinancePartner = {
    id: "p1", partner_code: "rmi", legal_name: "RMI", display_name: "RMI Transfers",
    active: true, default_commission_bps: 2500, stripe_account_key: null, metadata: null,
  };
  const { client: c } = client({ tables: { finance_partners: { data: updated, error: null } } });
  const res = await updatePartnerConfig(c, "p1", { default_commission_bps: 2500 });
  expect(res.default_commission_bps).toBe(2500);
});

test("createFinancePartner rejects an invalid partner code", async () => {
  const { client: c } = client({ tables: { finance_partners: { data: {}, error: null } } });
  await expect(
    createFinancePartner(c, { partner_code: "Bad Code!", legal_name: "X", default_commission_bps: 2000 }),
  ).rejects.toThrow(/partner code/i);
});

// ---- Part 1B: mapping provenance ------------------------------------------

const PARTNER_ROW: FinancePartner = {
  id: "p1", partner_code: "rmi", legal_name: "RMI", display_name: "RMI",
  active: true, default_commission_bps: 2000, stripe_account_key: null, metadata: null,
};
function mapping(over: Partial<FinancePartnerMapping>): FinancePartnerMapping {
  return { id: "m", partner_id: "p1", property_code: null, hotel: null, service_type: null, stripe_account_key: null, priority: 100, active: true, valid_from: null, valid_until: null, ...over };
}

test("mappingIsWildcard detects the catch-all mapping", () => {
  expect(mappingIsWildcard(mapping({}))).toBe(true);
  expect(mappingIsWildcard(mapping({ property_code: "AUREA" }))).toBe(false);
});

test("buildMappingUpdate validates priority and returns only mutable fields", () => {
  expect(buildMappingUpdate({ property_code: " AUREA ", priority: 10, active: false })).toEqual({
    property_code: "AUREA",
    priority: 10,
    active: false,
  });
  expect(() => buildMappingUpdate({ priority: -1 })).toThrow(/priority/i);
  expect(() => buildMappingUpdate({})).toThrow(/no editable/i);
});

test("resolution surfaces default fallback vs explicit mapping", () => {
  const wildcard = resolvePartnerFromData({ propertyCode: "AUREA" }, { partners: [PARTNER_ROW], mappings: [mapping({})] });
  expect(wildcard.resolvedVia).toBe("default_fallback");
  expect(wildcard.defaultFallback).toBe(true);

  const explicit = resolvePartnerFromData(
    { propertyCode: "AUREA" },
    { partners: [PARTNER_ROW], mappings: [mapping({ property_code: "AUREA", priority: 10 })] },
  );
  expect(explicit.resolvedVia).toBe("explicit_mapping");
  expect(explicit.defaultFallback).toBe(false);
});

// ---- Part 2D: status refresh is a safe no-op with the API off -------------

test("refreshInvoiceEventStatus is a no-op when the fiscal API is disabled", async () => {
  const { client: c, from } = client({});
  const r = await refreshInvoiceEventStatus(c, "evt_1", { fetchFn: (async () => { throw new Error("must not be called"); }) as never, apiEnabled: false, eventsEnabled: false });
  expect(r.status).toBe("skipped");
  expect(from).not.toHaveBeenCalled();
});

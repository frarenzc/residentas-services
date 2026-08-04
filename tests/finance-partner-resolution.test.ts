import { describe, expect, test } from "vitest";

import {
  PartnerResolutionError,
  resolvePartnerFromData,
  type PartnerResolutionContext,
} from "@/lib/finance/partner-resolution";
import type { FinancePartner, FinancePartnerMapping } from "@/lib/finance/partners";
import { propertyCodeFromHotel, routeAccount } from "@/lib/stripe-routing";

function partner(overrides: Partial<FinancePartner> = {}): FinancePartner {
  return {
    id: "p_default",
    partner_code: "residentas-default",
    legal_name: "Residentas (default partner)",
    display_name: "Residentas",
    active: true,
    default_commission_bps: 2000,
    stripe_account_key: null,
    metadata: null,
    ...overrides,
  };
}

function mapping(overrides: Partial<FinancePartnerMapping> = {}): FinancePartnerMapping {
  return {
    id: "m_default",
    partner_id: "p_default",
    property_code: null,
    hotel: null,
    service_type: null,
    stripe_account_key: null,
    priority: 1000,
    active: true,
    valid_from: null,
    valid_until: null,
    ...overrides,
  };
}

const CTX: PartnerResolutionContext = {
  propertyCode: "arco",
  serviceType: "transfer",
  stripeAccountKey: "rmi",
};

describe("partner resolution — commission rates", () => {
  test("resolves the default 20% partner via the catch-all mapping", () => {
    const resolved = resolvePartnerFromData(CTX, {
      partners: [partner()],
      mappings: [mapping()],
    });
    expect(resolved.commissionBps).toBe(2000);
    expect(resolved.partner.partner_code).toBe("residentas-default");
    expect(resolved.commissionSource).toBe("partner:residentas-default:default_commission_bps");
  });

  test("resolves a 15% partner via a higher-priority property mapping", () => {
    const fifteen = partner({ id: "p15", partner_code: "partner-15", default_commission_bps: 1500 });
    const resolved = resolvePartnerFromData(
      { propertyCode: "aurea", serviceType: "transfer" },
      {
        partners: [partner(), fifteen],
        mappings: [
          mapping(), // catch-all, priority 1000
          mapping({ id: "m15", partner_id: "p15", property_code: "aurea", priority: 100 }),
        ],
      },
    );
    expect(resolved.commissionBps).toBe(1500);
    expect(resolved.partner.partner_code).toBe("partner-15");
  });

  test("resolves a 25% partner via a service-type mapping", () => {
    const twentyFive = partner({ id: "p25", partner_code: "partner-25", default_commission_bps: 2500 });
    const resolved = resolvePartnerFromData(
      { serviceType: "tuktuk" },
      {
        partners: [partner(), twentyFive],
        mappings: [mapping(), mapping({ id: "m25", partner_id: "p25", service_type: "tuktuk", priority: 50 })],
      },
    );
    expect(resolved.commissionBps).toBe(2500);
  });
});

describe("partner resolution — rejections", () => {
  test("rejects when no mapping resolves (missing partner)", () => {
    expect(() => resolvePartnerFromData(CTX, { partners: [partner()], mappings: [] })).toThrow(
      PartnerResolutionError,
    );
    try {
      resolvePartnerFromData(CTX, { partners: [partner()], mappings: [] });
    } catch (e) {
      expect((e as PartnerResolutionError).code).toBe("missing_mapping");
    }
  });

  test("rejects an inactive resolved partner", () => {
    try {
      resolvePartnerFromData(CTX, {
        partners: [partner({ active: false })],
        mappings: [mapping()],
      });
      throw new Error("expected rejection");
    } catch (e) {
      expect((e as PartnerResolutionError).code).toBe("inactive_partner");
    }
  });

  test("rejects ambiguous mappings (two partners share the top priority)", () => {
    const other = partner({ id: "p_other", partner_code: "other" });
    try {
      resolvePartnerFromData(CTX, {
        partners: [partner(), other],
        mappings: [
          mapping({ id: "a", partner_id: "p_default", property_code: "arco", priority: 100 }),
          mapping({ id: "b", partner_id: "p_other", property_code: "arco", priority: 100 }),
        ],
      });
      throw new Error("expected rejection");
    } catch (e) {
      expect((e as PartnerResolutionError).code).toBe("ambiguous_mapping");
    }
  });

  test("rejects an out-of-range commission rate", () => {
    try {
      resolvePartnerFromData(CTX, {
        partners: [partner({ default_commission_bps: 10001 })],
        mappings: [mapping()],
      });
      throw new Error("expected rejection");
    } catch (e) {
      expect((e as PartnerResolutionError).code).toBe("invalid_commission");
    }
  });
});

describe("partner resolution — determinism & history", () => {
  test("more specific priority wins; identical-partner ties are not ambiguous", () => {
    const resolved = resolvePartnerFromData(CTX, {
      partners: [partner()],
      mappings: [
        mapping({ id: "t1", property_code: "arco", priority: 100 }),
        mapping({ id: "t2", stripe_account_key: "rmi", priority: 100 }), // same partner, same priority
        mapping(), // catch-all, lower precedence
      ],
    });
    expect(resolved.partner.id).toBe("p_default");
    expect(resolved.commissionBps).toBe(2000);
  });

  test("a later partner rate change does not retroactively change a prior resolution", () => {
    // Resolve at the old rate, then again against updated partner data. The
    // first resolution object is unchanged — the rate is captured at resolution
    // time and persisted into the immutable snapshot (DB append-only triggers
    // enforce that the stored row itself can never be rewritten).
    const before = resolvePartnerFromData(CTX, { partners: [partner()], mappings: [mapping()] });
    const after = resolvePartnerFromData(CTX, {
      partners: [partner({ default_commission_bps: 2500 })],
      mappings: [mapping()],
    });
    expect(before.commissionBps).toBe(2000);
    expect(after.commissionBps).toBe(2500);
  });
});

describe("existing Stripe account routing is unchanged by Slice 3", () => {
  test("Arco routes to RMI; every other property routes to Activos Reais", () => {
    expect(propertyCodeFromHotel("Residentas Arco do Bandeira")).toBe("arco");
    expect(routeAccount("arco")).toBe("rmi");
    expect(routeAccount("aurea")).toBe("activos_reais");
    expect(routeAccount("sao-pedro")).toBe("activos_reais");
    expect(routeAccount("unknown")).toBe("activos_reais");
  });
});

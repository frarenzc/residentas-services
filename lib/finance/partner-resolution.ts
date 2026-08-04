import type { SupabaseClient } from '@supabase/supabase-js';

import {
  assertValidCommissionBps,
  fetchPartnerResolutionData,
  mappingIsWildcard,
  type FinancePartner,
  type FinancePartnerMapping,
  type PartnerResolutionData,
} from '@/lib/finance/partners';

// Deterministic partner resolution (Phase 5.1 Slice 3).
//
// Given a TRUSTED booking context, resolve the finance partner and the exact
// commission rate to persist into the immutable snapshot. Resolution never
// changes checkout or Stripe account routing — it only decides commission
// accounting.

export type PartnerResolutionContext = {
  propertyCode?: string | null;
  hotel?: string | null;
  serviceType?: string | null;
  stripeAccountKey?: string | null;
  /** ISO timestamp used to evaluate mapping validity windows. */
  now?: string | null;
};

export type ResolvedPartner = {
  partner: FinancePartner;
  mapping: FinancePartnerMapping;
  commissionBps: number;
  /** Provenance recorded in the snapshot metadata. */
  commissionSource: string;
  /**
   * How the partner was matched: `explicit_mapping` when a discriminating
   * mapping matched, `default_fallback` when only the catch-all (wildcard)
   * mapping applied. Surfaced so staff can SEE default-fallback resolutions
   * instead of them being silent.
   */
  resolvedVia: 'explicit_mapping' | 'default_fallback';
  defaultFallback: boolean;
};

export type PartnerResolutionErrorCode =
  | 'missing_mapping'
  | 'ambiguous_mapping'
  | 'unknown_partner'
  | 'inactive_partner'
  | 'invalid_commission';

export class PartnerResolutionError extends Error {
  code: PartnerResolutionErrorCode;
  constructor(code: PartnerResolutionErrorCode, message: string) {
    super(message);
    this.name = 'PartnerResolutionError';
    this.code = code;
  }
}

function norm(value: string | null | undefined): string | null {
  const clean = (value ?? '').trim();
  return clean === '' ? null : clean;
}

/**
 * A mapping matches the context when every NON-NULL mapping field equals the
 * corresponding context value. NULL mapping fields are wildcards. Inactive or
 * out-of-window mappings never match.
 */
function mappingMatches(
  mapping: FinancePartnerMapping,
  ctx: PartnerResolutionContext,
  nowMs: number | null,
): boolean {
  if (!mapping.active) return false;

  if (nowMs !== null) {
    if (mapping.valid_from && Date.parse(mapping.valid_from) > nowMs) return false;
    if (mapping.valid_until && Date.parse(mapping.valid_until) < nowMs) return false;
  }

  const fields: Array<[string | null, string | null]> = [
    [mapping.property_code, norm(ctx.propertyCode)],
    [mapping.hotel, norm(ctx.hotel)],
    [mapping.service_type, norm(ctx.serviceType)],
    [mapping.stripe_account_key, norm(ctx.stripeAccountKey)],
  ];

  for (const [mappingValue, contextValue] of fields) {
    if (mappingValue === null) continue; // wildcard
    if (mappingValue !== contextValue) return false;
  }
  return true;
}

/**
 * Pure resolution over already-fetched data. Deterministic: matching mappings
 * are ranked by ascending `priority` (lower wins); the best priority band must
 * resolve to a single partner or resolution is rejected as ambiguous.
 */
export function resolvePartnerFromData(
  ctx: PartnerResolutionContext,
  data: PartnerResolutionData,
): ResolvedPartner {
  const nowMs = ctx.now ? Date.parse(ctx.now) : null;

  const matches = data.mappings.filter((m) => mappingMatches(m, ctx, Number.isNaN(nowMs) ? null : nowMs));
  if (matches.length === 0) {
    throw new PartnerResolutionError(
      'missing_mapping',
      'No active partner mapping resolves this booking context; finance requires an explicit partner.',
    );
  }

  const bestPriority = Math.min(...matches.map((m) => m.priority));
  const top = matches.filter((m) => m.priority === bestPriority);

  const distinctPartnerIds = new Set(top.map((m) => m.partner_id));
  if (distinctPartnerIds.size > 1) {
    throw new PartnerResolutionError(
      'ambiguous_mapping',
      `Ambiguous partner mapping: ${distinctPartnerIds.size} partners share top priority ${bestPriority}.`,
    );
  }

  const mapping = top[0]!;
  const partner = data.partners.find((p) => p.id === mapping.partner_id);
  if (!partner) {
    throw new PartnerResolutionError(
      'unknown_partner',
      `Partner mapping references an unknown partner id ${mapping.partner_id}.`,
    );
  }
  if (!partner.active) {
    throw new PartnerResolutionError(
      'inactive_partner',
      `Partner ${partner.partner_code} is inactive and cannot be used for new finance snapshots.`,
    );
  }

  if (!Number.isInteger(partner.default_commission_bps)
    || partner.default_commission_bps < 0
    || partner.default_commission_bps > 10000) {
    throw new PartnerResolutionError(
      'invalid_commission',
      `Partner ${partner.partner_code} has an invalid commission rate.`,
    );
  }
  const commissionBps = assertValidCommissionBps(
    partner.default_commission_bps,
    `commission for partner ${partner.partner_code}`,
  );

  const defaultFallback = mappingIsWildcard(mapping);

  return {
    partner,
    mapping,
    commissionBps,
    commissionSource: `partner:${partner.partner_code}:default_commission_bps`,
    resolvedVia: defaultFallback ? 'default_fallback' : 'explicit_mapping',
    defaultFallback,
  };
}

/** Fetch configuration and resolve. Service-role client only. */
export async function resolvePartner(
  supabase: SupabaseClient,
  ctx: PartnerResolutionContext,
): Promise<ResolvedPartner> {
  const data = await fetchPartnerResolutionData(supabase);
  return resolvePartnerFromData(ctx, data);
}

import type { SupabaseClient } from '@supabase/supabase-js';

// Durable partner model (Phase 5.1 Slice 3).
//
// This module owns the partner types and the server-only data access. Partner
// RESOLUTION logic lives in `partner-resolution.ts` as a pure function over the
// data fetched here, so it can be tested without a database.

export const DEFAULT_PARTNER_CODE = 'residentas-default';

export type FinancePartner = {
  id: string;
  partner_code: string;
  legal_name: string;
  display_name: string | null;
  active: boolean;
  default_commission_bps: number;
  stripe_account_key: string | null;
  metadata: Record<string, unknown> | null;
};

export type FinancePartnerMapping = {
  id: string;
  partner_id: string;
  property_code: string | null;
  hotel: string | null;
  service_type: string | null;
  stripe_account_key: string | null;
  priority: number;
  active: boolean;
  valid_from: string | null;
  valid_until: string | null;
};

export type PartnerResolutionData = {
  partners: FinancePartner[];
  mappings: FinancePartnerMapping[];
};

/** Commission must be integer basis points in [0, 10000]. */
export function isValidCommissionBps(bps: unknown): bps is number {
  return typeof bps === 'number' && Number.isInteger(bps) && bps >= 0 && bps <= 10000;
}

export function assertValidCommissionBps(bps: unknown, label = 'commission'): number {
  if (!isValidCommissionBps(bps)) {
    throw new Error(`Invalid ${label}: must be integer basis points between 0 and 10000.`);
  }
  return bps;
}

/**
 * A mapping with no discriminating fields (property/hotel/service/account all
 * null) matches every booking — it is the "default fallback" mapping. Surfacing
 * this lets staff SEE when a booking resolved via the catch-all rather than an
 * explicit partner mapping, instead of that being silent.
 */
export function mappingIsWildcard(mapping: FinancePartnerMapping): boolean {
  return (
    !mapping.property_code &&
    !mapping.hotel &&
    !mapping.service_type &&
    !mapping.stripe_account_key
  );
}

// ---- Partner administration (operational, mutable configuration) -----------
//
// Only the operational/configuration fields are mutable. Financial history
// (snapshots, ledger, payables, settlements, invoices) is never editable here.
// Deletion is intentionally NOT offered — partners are soft-disabled via
// `active=false` so referential and audit integrity with historic records is
// preserved.

export type PartnerConfigPatch = {
  display_name?: string | null;
  active?: boolean;
  default_commission_bps?: number;
  stripe_account_key?: string | null;
  metadata?: Record<string, unknown> | null;
};

const PARTNER_CODE_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;

function cleanText(value: string | null | undefined): string | null {
  const t = (value ?? '').trim();
  return t === '' ? null : t;
}

/** Validate a config patch, returning only the mutable columns to update. */
export function buildPartnerUpdate(patch: PartnerConfigPatch): Record<string, unknown> {
  const update: Record<string, unknown> = {};
  if ('display_name' in patch) update.display_name = cleanText(patch.display_name);
  if ('active' in patch) {
    if (typeof patch.active !== 'boolean') throw new Error('active must be a boolean.');
    update.active = patch.active;
  }
  if ('default_commission_bps' in patch) {
    update.default_commission_bps = assertValidCommissionBps(patch.default_commission_bps, 'commission rate');
  }
  if ('stripe_account_key' in patch) update.stripe_account_key = cleanText(patch.stripe_account_key);
  if ('metadata' in patch) update.metadata = patch.metadata ?? null;
  if (Object.keys(update).length === 0) {
    throw new Error('No editable partner fields were provided.');
  }
  return update;
}

/** Update mutable partner configuration. Service-role client only. */
export async function updatePartnerConfig(
  supabase: SupabaseClient,
  partnerId: string,
  patch: PartnerConfigPatch,
): Promise<FinancePartner> {
  const id = (partnerId ?? '').trim();
  if (!id) throw new Error('A partner id is required.');
  const update = buildPartnerUpdate(patch);

  const { data, error } = await supabase
    .from('finance_partners')
    .update(update)
    .eq('id', id)
    .select('*')
    .maybeSingle();
  if (error) throw new Error(`Partner update failed: ${error.message}`);
  if (!data) throw new Error(`Partner ${id} not found.`);
  return data as FinancePartner;
}

/** Soft enable/disable a partner. Never deletes. */
export function setPartnerActive(
  supabase: SupabaseClient,
  partnerId: string,
  active: boolean,
): Promise<FinancePartner> {
  return updatePartnerConfig(supabase, partnerId, { active });
}

export type NewPartnerInput = {
  partner_code: string;
  legal_name: string;
  display_name?: string | null;
  default_commission_bps: number;
  active?: boolean;
  stripe_account_key?: string | null;
  metadata?: Record<string, unknown> | null;
};

/** Create a new finance partner with validated configuration. */
export async function createFinancePartner(
  supabase: SupabaseClient,
  input: NewPartnerInput,
): Promise<FinancePartner> {
  const partnerCode = (input.partner_code ?? '').trim().toLowerCase();
  if (!PARTNER_CODE_RE.test(partnerCode)) {
    throw new Error('Partner code must be lowercase letters, digits and hyphens (2–63 chars).');
  }
  const legalName = cleanText(input.legal_name);
  if (!legalName) throw new Error('A partner legal name is required.');
  const commissionBps = assertValidCommissionBps(input.default_commission_bps, 'commission rate');

  const row = {
    partner_code: partnerCode,
    legal_name: legalName,
    display_name: cleanText(input.display_name) ?? legalName,
    default_commission_bps: commissionBps,
    active: input.active ?? true,
    stripe_account_key: cleanText(input.stripe_account_key),
    metadata: input.metadata ?? null,
  };

  const { data, error } = await supabase
    .from('finance_partners')
    .insert(row)
    .select('*')
    .maybeSingle();
  if (error) throw new Error(`Partner creation failed: ${error.message}`);
  if (!data) throw new Error('Partner creation returned no row.');
  return data as FinancePartner;
}

// ---- Partner mapping administration (Part 2) -------------------------------

export type NewMappingInput = {
  partner_id: string;
  property_code?: string | null;
  hotel?: string | null;
  service_type?: string | null;
  stripe_account_key?: string | null;
  priority?: number;
  active?: boolean;
};

export type MappingConfigPatch = {
  property_code?: string | null;
  hotel?: string | null;
  service_type?: string | null;
  stripe_account_key?: string | null;
  priority?: number;
  active?: boolean;
};

function assertPriority(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new Error('Mapping priority must be a non-negative integer (lower wins).');
  }
  return value as number;
}

/** Validate a mapping patch, returning only the mutable columns to update. */
export function buildMappingUpdate(patch: MappingConfigPatch): Record<string, unknown> {
  const update: Record<string, unknown> = {};
  for (const key of ['property_code', 'hotel', 'service_type', 'stripe_account_key'] as const) {
    if (key in patch) update[key] = cleanText(patch[key]);
  }
  if ('priority' in patch) update.priority = assertPriority(patch.priority);
  if ('active' in patch) {
    if (typeof patch.active !== 'boolean') throw new Error('active must be a boolean.');
    update.active = patch.active;
  }
  if (Object.keys(update).length === 0) throw new Error('No editable mapping fields were provided.');
  return update;
}

/** Create a partner mapping. Service-role client only. */
export async function createPartnerMapping(
  supabase: SupabaseClient,
  input: NewMappingInput,
): Promise<FinancePartnerMapping> {
  const partnerId = (input.partner_id ?? '').trim();
  if (!partnerId) throw new Error('A partner id is required for a mapping.');

  const row = {
    partner_id: partnerId,
    property_code: cleanText(input.property_code),
    hotel: cleanText(input.hotel),
    service_type: cleanText(input.service_type),
    stripe_account_key: cleanText(input.stripe_account_key),
    priority: input.priority === undefined ? 100 : assertPriority(input.priority),
    active: input.active ?? true,
  };
  const { data, error } = await supabase.from('finance_partner_mappings').insert(row).select('*').maybeSingle();
  if (error) throw new Error(`Mapping creation failed: ${error.message}`);
  if (!data) throw new Error('Mapping creation returned no row.');
  return data as FinancePartnerMapping;
}

/** Update mutable mapping configuration. Service-role client only. */
export async function updatePartnerMapping(
  supabase: SupabaseClient,
  mappingId: string,
  patch: MappingConfigPatch,
): Promise<FinancePartnerMapping> {
  const id = (mappingId ?? '').trim();
  if (!id) throw new Error('A mapping id is required.');
  const update = buildMappingUpdate(patch);
  const { data, error } = await supabase.from('finance_partner_mappings').update(update).eq('id', id).select('*').maybeSingle();
  if (error) throw new Error(`Mapping update failed: ${error.message}`);
  if (!data) throw new Error(`Mapping ${id} not found.`);
  return data as FinancePartnerMapping;
}

/** Soft enable/disable a mapping. Never deletes (preserves auditability). */
export function setMappingActive(supabase: SupabaseClient, mappingId: string, active: boolean): Promise<FinancePartnerMapping> {
  return updatePartnerMapping(supabase, mappingId, { active });
}

/**
 * Fetch the active partner configuration needed to resolve a booking. Two
 * simple selects; filtering and precedence are applied purely in
 * `resolvePartnerFromData`. Service-role client only.
 */
export async function fetchPartnerResolutionData(
  supabase: SupabaseClient,
): Promise<PartnerResolutionData> {
  const partnersResult = await supabase.from('finance_partners').select('*');
  if (partnersResult.error) {
    throw new Error(`Partner lookup failed: ${partnersResult.error.message}`);
  }

  const mappingsResult = await supabase.from('finance_partner_mappings').select('*');
  if (mappingsResult.error) {
    throw new Error(`Partner mapping lookup failed: ${mappingsResult.error.message}`);
  }

  return {
    partners: (partnersResult.data ?? []) as FinancePartner[],
    mappings: (mappingsResult.data ?? []) as FinancePartnerMapping[],
  };
}

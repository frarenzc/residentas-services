import type { SupabaseClient } from '@supabase/supabase-js';

import { normalizeCurrency } from '@/lib/finance/money';

// Phase 3C.7 Part 1: automatic partner adjustment carry-forward.
//
// When a booking is refunded AFTER the partner was already settled, refunds.ts
// records a PARTNER_DEBIT balance adjustment ("recover from future payouts").
// This module applies those open debits against a partner's next transfer batch,
// so the cash actually transferred is reduced by what the partner already owes
// back.
//
// It never rewrites history. Consumption and release are themselves append-only
// partner_balance_adjustments rows:
//   - applying a debit    → a PARTNER_CREDIT row (kind=settlement_carry_forward)
//   - releasing it (batch cancelled/failed) → a PARTNER_DEBIT row
//                                              (kind=settlement_carry_forward_release)
// A debit's remaining balance = amount − Σ(applied credits) + Σ(release debits).
// Only original PARTNER_DEBIT recoveries (no `kind` tag) are ever consumed.

const APPLY_KIND = 'settlement_carry_forward';
const RELEASE_KIND = 'settlement_carry_forward_release';

type AdjustmentRow = {
  id: string;
  partner_id: string;
  refund_id: string | null;
  financial_snapshot_id: string | null;
  adjustment_type: string;
  direction: string;
  amount_minor: number;
  currency: string;
  reason: string | null;
  metadata: Record<string, unknown> | null;
  occurred_at: string;
};

export type OpenAdjustment = {
  id: string;
  refundId: string | null;
  financialSnapshotId: string | null;
  amountMinor: number;
  remainingMinor: number;
  currency: string;
  reason: string | null;
  occurredAt: string;
};

export type AppliedAdjustment = {
  adjustmentId: string;
  appliedMinor: number;
  refundId: string | null;
  reason: string | null;
};

export type CarryForwardAllocation = {
  subtotalMinor: number;
  appliedTotalMinor: number;
  netTransferMinor: number;
  applied: AppliedAdjustment[];
};

function metaString(metadata: Record<string, unknown> | null, key: string): string | null {
  const value = metadata?.[key];
  return typeof value === 'string' && value ? value : null;
}

function metaKind(metadata: Record<string, unknown> | null): string | null {
  return metaString(metadata, 'kind');
}

async function fetchPartnerAdjustments(
  supabase: SupabaseClient,
  partnerId: string,
  currency: string,
): Promise<AdjustmentRow[]> {
  const { data, error } = await supabase
    .from('partner_balance_adjustments')
    .select('id,partner_id,refund_id,financial_snapshot_id,adjustment_type,direction,amount_minor,currency,reason,metadata,occurred_at')
    .eq('partner_id', partnerId)
    .eq('currency', currency);
  if (error) throw new Error(`Partner adjustment lookup failed: ${error.message}`);
  return (data ?? []) as AdjustmentRow[];
}

/**
 * Open PARTNER_DEBIT recoveries for a partner+currency, with their remaining
 * balance after prior carry-forward applications and releases. Ordered oldest
 * first so the earliest debt is recovered first.
 */
export function computeOpenAdjustments(rows: AdjustmentRow[]): OpenAdjustment[] {
  const appliedBySource = new Map<string, number>();
  const releasedBySource = new Map<string, number>();

  for (const row of rows) {
    const kind = metaKind(row.metadata);
    if (kind === APPLY_KIND) {
      const src = metaString(row.metadata, 'consumes_adjustment_id');
      if (src) appliedBySource.set(src, (appliedBySource.get(src) ?? 0) + row.amount_minor);
    } else if (kind === RELEASE_KIND) {
      const src = metaString(row.metadata, 'releases_adjustment_id');
      if (src) releasedBySource.set(src, (releasedBySource.get(src) ?? 0) + row.amount_minor);
    }
  }

  const open: OpenAdjustment[] = [];
  for (const row of rows) {
    // Only original future-payout recoveries are consumable.
    if (row.adjustment_type !== 'PARTNER_DEBIT' || row.direction !== 'debit') continue;
    if (metaKind(row.metadata) !== null) continue; // skip our own release rows

    const consumed = (appliedBySource.get(row.id) ?? 0) - (releasedBySource.get(row.id) ?? 0);
    const remaining = row.amount_minor - consumed;
    if (remaining > 0) {
      open.push({
        id: row.id,
        refundId: row.refund_id,
        financialSnapshotId: row.financial_snapshot_id,
        amountMinor: row.amount_minor,
        remainingMinor: remaining,
        currency: row.currency,
        reason: row.reason,
        occurredAt: row.occurred_at,
      });
    }
  }

  open.sort((a, b) => (a.occurredAt < b.occurredAt ? -1 : a.occurredAt > b.occurredAt ? 1 : a.id.localeCompare(b.id)));
  return open;
}

/**
 * Greedy allocation of open adjustments against a payable subtotal. Never
 * produces a negative transfer: an adjustment larger than the remaining subtotal
 * is consumed only up to the subtotal, and the leftover stays open for the next
 * batch (never silently lost).
 */
export function allocateCarryForward(open: OpenAdjustment[], subtotalMinor: number): CarryForwardAllocation {
  let remainingSubtotal = subtotalMinor;
  const applied: AppliedAdjustment[] = [];

  for (const adj of open) {
    if (remainingSubtotal <= 0) break;
    const take = Math.min(adj.remainingMinor, remainingSubtotal);
    if (take <= 0) continue;
    applied.push({ adjustmentId: adj.id, appliedMinor: take, refundId: adj.refundId, reason: adj.reason });
    remainingSubtotal -= take;
  }

  const appliedTotalMinor = applied.reduce((sum, a) => sum + a.appliedMinor, 0);
  return {
    subtotalMinor,
    appliedTotalMinor,
    netTransferMinor: subtotalMinor - appliedTotalMinor,
    applied,
  };
}

/** Reconstruct the allocation already recorded for a batch (idempotent replay / breakdown). */
export async function readBatchCarryForward(supabase: SupabaseClient, batchId: string): Promise<AppliedAdjustment[]> {
  const { data, error } = await supabase
    .from('partner_balance_adjustments')
    .select('amount_minor,refund_id,reason,metadata')
    .eq('adjustment_type', 'PARTNER_CREDIT');
  if (error) throw new Error(`Batch carry-forward lookup failed: ${error.message}`);
  const rows = (data ?? []) as Array<Pick<AdjustmentRow, 'amount_minor' | 'refund_id' | 'reason' | 'metadata'>>;
  return rows
    .filter((r) => metaKind(r.metadata) === APPLY_KIND && metaString(r.metadata, 'batch_id') === batchId)
    .map((r) => ({
      adjustmentId: metaString(r.metadata, 'consumes_adjustment_id') ?? '',
      appliedMinor: r.amount_minor,
      refundId: r.refund_id,
      reason: r.reason,
    }));
}

/**
 * Apply open partner adjustments to a freshly-created batch. Idempotent: if this
 * batch already has applications, it returns the existing allocation and inserts
 * nothing. Records one append-only PARTNER_CREDIT row per consumed adjustment.
 */
export async function applyCarryForwardToBatch(
  supabase: SupabaseClient,
  args: { batchId: string; partnerId: string; currency: string; subtotalMinor: number; occurredAt: string },
): Promise<CarryForwardAllocation> {
  const currency = normalizeCurrency(args.currency);

  const existing = await readBatchCarryForward(supabase, args.batchId);
  if (existing.length > 0) {
    const appliedTotalMinor = existing.reduce((sum, a) => sum + a.appliedMinor, 0);
    return { subtotalMinor: args.subtotalMinor, appliedTotalMinor, netTransferMinor: args.subtotalMinor - appliedTotalMinor, applied: existing };
  }

  const rows = await fetchPartnerAdjustments(supabase, args.partnerId, currency);
  const open = computeOpenAdjustments(rows);
  const allocation = allocateCarryForward(open, args.subtotalMinor);
  if (allocation.applied.length === 0) return allocation;

  const inserts = allocation.applied.map((a) => ({
    partner_id: args.partnerId,
    refund_id: a.refundId,
    adjustment_type: 'PARTNER_CREDIT',
    direction: 'credit',
    amount_minor: a.appliedMinor,
    currency,
    reason: 'applied to settlement batch (refund recovery carry-forward)',
    metadata: { kind: APPLY_KIND, batch_id: args.batchId, consumes_adjustment_id: a.adjustmentId, applied_amount_minor: a.appliedMinor },
    idempotency_key: `carryfwd:apply:${args.batchId}:${a.adjustmentId}`,
    occurred_at: args.occurredAt,
  }));

  const { error } = await supabase.from('partner_balance_adjustments').insert(inserts);
  // A unique-key conflict means a concurrent creation already applied these; fall
  // back to whatever is recorded rather than double-applying.
  if (error && !/duplicate key|unique/i.test(error.message)) {
    throw new Error(`Carry-forward application failed: ${error.message}`);
  }
  const recorded = await readBatchCarryForward(supabase, args.batchId);
  const appliedTotalMinor = recorded.reduce((sum, a) => sum + a.appliedMinor, 0);
  return { subtotalMinor: args.subtotalMinor, appliedTotalMinor, netTransferMinor: args.subtotalMinor - appliedTotalMinor, applied: recorded };
}

/**
 * Release a batch's carry-forward applications so the underlying adjustments
 * become open again. Called when a batch is cancelled or failed. Idempotent.
 */
export async function releaseCarryForwardForBatch(
  supabase: SupabaseClient,
  batchId: string,
  occurredAt: string,
): Promise<{ released: number }> {
  const applied = await readBatchCarryForward(supabase, batchId);
  if (applied.length === 0) return { released: 0 };

  const { data, error } = await supabase
    .from('partner_balance_adjustments')
    .select('id,metadata')
    .eq('adjustment_type', 'PARTNER_DEBIT');
  if (error) throw new Error(`Carry-forward release lookup failed: ${error.message}`);
  const alreadyReleased = new Set(
    ((data ?? []) as Array<{ metadata: Record<string, unknown> | null }>)
      .filter((r) => metaKind(r.metadata) === RELEASE_KIND && metaString(r.metadata, 'batch_id') === batchId)
      .map((r) => metaString(r.metadata, 'releases_adjustment_id')),
  );

  const inserts = applied
    .filter((a) => a.adjustmentId && !alreadyReleased.has(a.adjustmentId))
    .map((a) => ({
      partner_id: undefined as unknown as string, // set below
      adjustment_type: 'PARTNER_DEBIT',
      direction: 'debit',
      amount_minor: a.appliedMinor,
      reason: 'released from cancelled/failed settlement batch',
      metadata: { kind: RELEASE_KIND, batch_id: batchId, releases_adjustment_id: a.adjustmentId, released_amount_minor: a.appliedMinor },
      idempotency_key: `carryfwd:release:${batchId}:${a.adjustmentId}`,
      occurred_at: occurredAt,
      refund_id: a.refundId,
    }));

  if (inserts.length === 0) return { released: 0 };

  // Partner + currency come from the batch's applications; read them once.
  const partnerContext = await supabase
    .from('transfer_batches')
    .select('partner_id,currency')
    .eq('id', batchId)
    .maybeSingle();
  if (partnerContext.error) throw new Error(`Batch lookup failed: ${partnerContext.error.message}`);
  const partnerId = partnerContext.data?.partner_id as string | undefined;
  const currency = partnerContext.data?.currency as string | undefined;
  if (!partnerId || !currency) throw new Error(`Batch ${batchId} not found for carry-forward release.`);

  const rows = inserts.map((r) => ({ ...r, partner_id: partnerId, currency }));
  const { error: insertError } = await supabase.from('partner_balance_adjustments').insert(rows);
  if (insertError && !/duplicate key|unique/i.test(insertError.message)) {
    throw new Error(`Carry-forward release failed: ${insertError.message}`);
  }
  return { released: rows.length };
}

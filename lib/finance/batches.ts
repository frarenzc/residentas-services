import type { SupabaseClient } from '@supabase/supabase-js';

import { normalizeCurrency } from '@/lib/finance/money';
import { applyCarryForwardToBatch } from '@/lib/finance/adjustments';

// Phase 5.1 Slice 5: deterministic transfer-batch selection and creation.
//
// Batches group eligible, unsettled payables by partner + currency. No money
// moves here — a draft batch is an intent that an operator later approves and
// submits manually (see transfers.ts / settlements.ts).

export type BatchablePayable = {
  id: string;
  partner_id: string;
  currency: string;
  outstanding_amount_minor: number;
  eligibility_status: string;
};

export type DraftBatchItem = { payable_id: string; settle_amount_minor: number; currency: string };

export type DraftBatchGroup = {
  batchReference: string;
  idempotencyKey: string;
  partnerId: string;
  currency: string;
  totalAmountMinor: number;
  itemCount: number;
  items: DraftBatchItem[];
};

/** Only eligible/partially-settled payables with a positive outstanding balance. */
const BATCHABLE_STATUSES = new Set(['eligible', 'partially_settled']);

/**
 * Pure grouping: eligible unsettled payables → deterministic draft batch groups
 * by (partner, currency). `runKey` makes references/idempotency keys stable and
 * repeatable for a given batching run.
 */
export function groupPayablesIntoBatches(
  payables: BatchablePayable[],
  runKey: string,
): DraftBatchGroup[] {
  const groups = new Map<string, DraftBatchGroup>();

  // Stable ordering so batch composition is deterministic regardless of input order.
  const ordered = [...payables].sort((a, b) =>
    a.partner_id === b.partner_id
      ? a.currency === b.currency
        ? a.id.localeCompare(b.id)
        : a.currency.localeCompare(b.currency)
      : a.partner_id.localeCompare(b.partner_id),
  );

  for (const payable of ordered) {
    if (!BATCHABLE_STATUSES.has(payable.eligibility_status)) continue;

    const amount = payable.outstanding_amount_minor;
    if (!Number.isInteger(amount)) {
      throw new Error(`Outstanding amount for payable ${payable.id} must be an integer.`);
    }
    if (amount < 0) {
      throw new Error(`Outstanding amount for payable ${payable.id} cannot be negative.`);
    }
    if (amount === 0) continue; // nothing to transfer; never create a zero item

    const currency = normalizeCurrency(payable.currency);
    const key = `${payable.partner_id}:${currency}`;

    let group = groups.get(key);
    if (!group) {
      group = {
        batchReference: `BATCH-${runKey}-${payable.partner_id.slice(0, 8)}-${currency}`,
        idempotencyKey: `batch:${runKey}:${payable.partner_id}:${currency}`,
        partnerId: payable.partner_id,
        currency,
        totalAmountMinor: 0,
        itemCount: 0,
        items: [],
      };
      groups.set(key, group);
    }

    group.items.push({ payable_id: payable.id, settle_amount_minor: amount, currency });
    group.totalAmountMinor += amount;
    group.itemCount += 1;
  }

  return [...groups.values()];
}

export type CreatedBatch = {
  idempotencyKey: string;
  batchId: string;
  batchCreated: boolean;
  itemsAdded: number;
  /** Payable subtotal (gross), applied refund-recovery adjustments, and net transfer. */
  subtotalMinor: number;
  adjustmentsAppliedMinor: number;
  netTransferMinor: number;
};

/**
 * Persist draft batches idempotently. Re-running with the same runKey returns
 * the existing batches (batchCreated=false) without duplicating them; payables
 * already in an active batch are skipped by the DB partial-unique guard.
 *
 * When a batch is newly created, open partner refund-recovery adjustments are
 * carried forward and applied against it (Part 1), so the net transfer reflects
 * what the partner already owes back. The payables still settle at full
 * outstanding; the adjustment only reduces the cash transferred.
 */
export async function createDraftBatches(
  supabase: SupabaseClient,
  groups: DraftBatchGroup[],
): Promise<CreatedBatch[]> {
  const created: CreatedBatch[] = [];

  for (const group of groups) {
    if (group.totalAmountMinor <= 0 || group.itemCount <= 0) {
      throw new Error(`Refusing to create an empty or non-positive batch for partner ${group.partnerId}.`);
    }

    const { data, error } = await supabase.rpc('create_transfer_batch', {
      p_batch: {
        batch_reference: group.batchReference,
        partner_id: group.partnerId,
        currency: group.currency,
        status: 'draft',
        total_amount_minor: group.totalAmountMinor,
        item_count: group.itemCount,
        idempotency_key: group.idempotencyKey,
      },
      p_items: group.items,
    });
    if (error) {
      throw new Error(`Transfer batch creation failed: ${error.message}`);
    }

    const row = Array.isArray(data)
      ? (data[0] as { batch_id?: string; batch_created?: boolean; items_added?: number } | undefined)
      : (data as { batch_id?: string; batch_created?: boolean; items_added?: number } | null);
    if (!row?.batch_id) {
      throw new Error('Transfer batch RPC returned no batch id.');
    }

    const allocation = await applyCarryForwardToBatch(supabase, {
      batchId: row.batch_id,
      partnerId: group.partnerId,
      currency: group.currency,
      subtotalMinor: group.totalAmountMinor,
      occurredAt: new Date().toISOString(),
    });

    created.push({
      idempotencyKey: group.idempotencyKey,
      batchId: row.batch_id,
      batchCreated: Boolean(row.batch_created),
      itemsAdded: Number(row.items_added ?? 0),
      subtotalMinor: group.totalAmountMinor,
      adjustmentsAppliedMinor: allocation.appliedTotalMinor,
      netTransferMinor: allocation.netTransferMinor,
    });
  }

  return created;
}

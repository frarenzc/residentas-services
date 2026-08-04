import type { SupabaseClient } from '@supabase/supabase-js';

import type { TransitionResult } from '@/lib/finance/transfers';

// Phase 5.1 Slice 5: settlement.
//
// Completing a submitted batch applies each item's amount to its payable
// (marking it partially_settled or settled), appends an append-only
// PAYABLE_SETTLED settlement-ledger event per payable, and records the batch
// completion. Fully idempotent: re-completing a completed batch is a no-op and
// never double-settles (the transition is a no-op and the per-payable settle
// events are keyed by batch+payable).

/**
 * Mark a manually-submitted batch as completed and settle its payables.
 * `payablesSettled` reports how many payables were settled by this call
 * (0 on an idempotent replay of an already-completed batch).
 */
export async function completeBatch(
  supabase: SupabaseClient,
  batchId: string,
  occurredAt: string,
): Promise<TransitionResult> {
  const { data, error } = await supabase.rpc('record_batch_transition', {
    p_batch_id: batchId,
    p_to_status: 'completed',
    p_external_reference: null,
    p_occurred_at: occurredAt,
  });
  if (error) {
    throw new Error(`Batch completion failed: ${error.message}`);
  }
  const row = Array.isArray(data)
    ? (data[0] as { applied?: boolean; payables_settled?: number } | undefined)
    : (data as { applied?: boolean; payables_settled?: number } | null);
  return { applied: Boolean(row?.applied), payablesSettled: Number(row?.payables_settled ?? 0) };
}

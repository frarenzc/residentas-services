import type { SupabaseClient } from '@supabase/supabase-js';

import { releaseCarryForwardForBatch } from '@/lib/finance/adjustments';

// Phase 5.1 Slice 5: transfer batch lifecycle (manual boundary).
//
// This module NEVER calls Stripe and NEVER moves money. Automatic transfer
// submission is not enabled (the current account capability has not been
// verified/approved, and Stripe Connect is out of scope). Submission is a
// manual step where an operator records the external transfer reference.

export type BatchTransition = 'approved' | 'submitted' | 'completed' | 'failed' | 'cancelled';

export type TransitionResult = { applied: boolean; payablesSettled: number };

async function transition(
  supabase: SupabaseClient,
  batchId: string,
  toStatus: BatchTransition,
  externalReference: string | null,
  occurredAt: string,
): Promise<TransitionResult> {
  const { data, error } = await supabase.rpc('record_batch_transition', {
    p_batch_id: batchId,
    p_to_status: toStatus,
    p_external_reference: externalReference,
    p_occurred_at: occurredAt,
  });
  if (error) {
    throw new Error(`Batch transition to ${toStatus} failed: ${error.message}`);
  }
  const row = Array.isArray(data)
    ? (data[0] as { applied?: boolean; payables_settled?: number } | undefined)
    : (data as { applied?: boolean; payables_settled?: number } | null);
  return { applied: Boolean(row?.applied), payablesSettled: Number(row?.payables_settled ?? 0) };
}

/** Approve a draft batch for submission. */
export function approveBatch(supabase: SupabaseClient, batchId: string, occurredAt: string) {
  return transition(supabase, batchId, 'approved', null, occurredAt);
}

/**
 * Record a MANUAL submission: the operator has initiated the payout outside
 * this system and supplies the external transfer reference. No Stripe call is
 * made here. An empty reference is rejected so a submission is always traceable.
 */
export async function submitBatchManually(
  supabase: SupabaseClient,
  batchId: string,
  externalReference: string,
  occurredAt: string,
): Promise<TransitionResult> {
  const ref = externalReference?.trim() ?? '';
  if (!ref) {
    throw new Error('A manual submission requires a non-empty external transfer reference.');
  }
  return transition(supabase, batchId, 'submitted', ref, occurredAt);
}

/**
 * Mark a submitted batch as failed; its payables are released for re-batching
 * and any carried-forward refund-recovery adjustments become open again (the
 * recovery was not realised because the transfer did not happen).
 */
export async function failBatch(supabase: SupabaseClient, batchId: string, occurredAt: string) {
  const result = await transition(supabase, batchId, 'failed', null, occurredAt);
  if (result.applied) await releaseCarryForwardForBatch(supabase, batchId, occurredAt);
  return result;
}

/**
 * Cancel a draft/approved batch; its payables are released for re-batching and
 * any carried-forward adjustments become open again for the next batch.
 */
export async function cancelBatch(supabase: SupabaseClient, batchId: string, occurredAt: string) {
  const result = await transition(supabase, batchId, 'cancelled', null, occurredAt);
  if (result.applied) await releaseCarryForwardForBatch(supabase, batchId, occurredAt);
  return result;
}

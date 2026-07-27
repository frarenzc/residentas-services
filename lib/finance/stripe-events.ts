import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { StripeAccountKey } from '@/lib/stripe-routing';

type StripeEventStatus = 'received' | 'processing' | 'processed' | 'failed' | 'ignored';

type StripeEventRow = {
  id: string;
  processing_status: StripeEventStatus;
};

export type StripeEventClaim =
  | { kind: 'claimed'; id: string }
  | { kind: 'already_processed'; id: string; status: StripeEventStatus }
  | { kind: 'in_progress'; id: string };

function stripeObjectId(event: Stripe.Event): string | null {
  const object = event.data.object as { id?: unknown } | undefined;
  return typeof object?.id === 'string' ? object.id : null;
}

export async function claimStripeEvent(
  supabase: SupabaseClient,
  event: Stripe.Event,
  accountKey: StripeAccountKey,
): Promise<StripeEventClaim> {
  const payload = {
    stripe_event_id: event.id,
    stripe_account_key: accountKey,
    event_type: event.type,
    livemode: Boolean(event.livemode),
    api_version: event.api_version ?? null,
    object_id: stripeObjectId(event),
    payload: null,
    processing_status: 'processing',
    received_at: new Date().toISOString(),
  };

  const { data, error } = await supabase
    .from('stripe_events')
    .insert(payload)
    .select('id,processing_status')
    .single();

  if (!error && data) {
    return { kind: 'claimed', id: (data as StripeEventRow).id };
  }

  if ((error as { code?: string } | null)?.code !== '23505') {
    throw new Error(`Stripe event claim failed: ${error?.message ?? 'unknown error'}`);
  }

  const existing = await supabase
    .from('stripe_events')
    .select('id,processing_status')
    .eq('stripe_account_key', accountKey)
    .eq('stripe_event_id', event.id)
    .maybeSingle();

  if (existing.error) {
    throw new Error(`Stripe event lookup failed: ${existing.error.message}`);
  }

  const row = existing.data as StripeEventRow | null;
  if (!row) {
    throw new Error('Stripe event unique conflict could not be resolved.');
  }

  if (row.processing_status === 'processed' || row.processing_status === 'ignored') {
    return { kind: 'already_processed', id: row.id, status: row.processing_status };
  }
  if (row.processing_status === 'processing') {
    return { kind: 'in_progress', id: row.id };
  }

  const update = await supabase
    .from('stripe_events')
    .update({ processing_status: 'processing', processing_error: null })
    .eq('id', row.id);

  if (update.error) {
    throw new Error(`Stripe event re-claim failed: ${update.error.message}`);
  }

  return { kind: 'claimed', id: row.id };
}

export async function markStripeEventProcessed(supabase: SupabaseClient, id: string): Promise<void> {
  const { error } = await supabase
    .from('stripe_events')
    .update({
      processing_status: 'processed',
      processing_error: null,
      processed_at: new Date().toISOString(),
    })
    .eq('id', id);

  if (error) throw new Error(`Stripe event processed update failed: ${error.message}`);
}

export async function markStripeEventIgnored(supabase: SupabaseClient, id: string, reason: string): Promise<void> {
  const { error } = await supabase
    .from('stripe_events')
    .update({
      processing_status: 'ignored',
      processing_error: reason.slice(0, 1000),
      processed_at: new Date().toISOString(),
    })
    .eq('id', id);

  if (error) throw new Error(`Stripe event ignored update failed: ${error.message}`);
}

export async function markStripeEventFailed(supabase: SupabaseClient, id: string, reason: string): Promise<void> {
  const { error } = await supabase
    .from('stripe_events')
    .update({
      processing_status: 'failed',
      processing_error: reason.slice(0, 1000),
    })
    .eq('id', id);

  if (error) throw new Error(`Stripe event failed update failed: ${error.message}`);
}


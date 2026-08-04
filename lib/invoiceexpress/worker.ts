import type { SupabaseClient } from '@supabase/supabase-js';

import {
  isInvoiceExpressApiEnabled,
  isInvoiceExpressEventsEnabled,
  loadInvoiceExpressConfig,
  type InvoiceExpressConfig,
} from '@/lib/invoiceexpress/config';
import type { FetchLike } from '@/lib/invoiceexpress/client';
import type { InvoiceEventRow } from '@/lib/invoiceexpress/documents';
import { processInvoiceEvent, type ProcessResult } from '@/lib/finance/invoice-events';

export type InvoiceWorkerOptions = {
  fetchFn?: FetchLike;
  config?: InvoiceExpressConfig;
  limit?: number;
  now?: string;
  apiEnabled?: boolean;
  eventsEnabled?: boolean;
};

export type InvoiceWorkerResult = {
  status: 'skipped' | 'completed';
  reason?: string;
  scanned: number;
  completed: number;
  failed: number;
  blocked: number;
  skipped: number;
  results: Array<{ eventId: string; result: ProcessResult }>;
};

const DEFAULT_LIMIT = 20;

export function invoiceWorkerEnabled(options: InvoiceWorkerOptions = {}): { enabled: boolean; reason?: string } {
  const eventsEnabled = options.eventsEnabled ?? isInvoiceExpressEventsEnabled();
  if (!eventsEnabled) return { enabled: false, reason: 'INVOICEEXPRESS_EVENTS_ENABLED is not true' };
  const apiEnabled = options.apiEnabled ?? isInvoiceExpressApiEnabled();
  if (!apiEnabled) return { enabled: false, reason: 'INVOICEEXPRESS_API_ENABLED is not true' };
  return { enabled: true };
}

export async function processInvoiceQueue(
  supabase: SupabaseClient,
  options: InvoiceWorkerOptions = {},
): Promise<InvoiceWorkerResult> {
  const enabled = invoiceWorkerEnabled(options);
  if (!enabled.enabled) {
    return {
      status: 'skipped',
      reason: enabled.reason,
      scanned: 0,
      completed: 0,
      failed: 0,
      blocked: 0,
      skipped: 0,
      results: [],
    };
  }

  const now = options.now ?? new Date().toISOString();
  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_LIMIT, 100));
  const fetchFn = options.fetchFn ?? fetch;
  const config = options.config ?? loadInvoiceExpressConfig();

  const { data, error } = await supabase
    .from('invoice_events')
    .select('id,event_type,idempotency_key,payload,processing_status,retry_count,max_retries,next_attempt_at')
    .in('processing_status', ['pending', 'failed'])
    .or(`next_attempt_at.is.null,next_attempt_at.lte.${now}`)
    .order('created_at', { ascending: true })
    .limit(limit);

  if (error) {
    throw new Error(`InvoiceExpress queue poll failed: ${error.message}`);
  }

  const events = (data ?? []) as InvoiceEventRow[];
  const output: InvoiceWorkerResult = {
    status: 'completed',
    scanned: events.length,
    completed: 0,
    failed: 0,
    blocked: 0,
    skipped: 0,
    results: [],
  };

  for (const event of events) {
    const result = await processInvoiceEvent(supabase, event, {
      fetchFn,
      config,
      apiEnabled: true,
      eventsEnabled: true,
    });
    output.results.push({ eventId: event.id, result });
    if (result.status === 'completed') output.completed += 1;
    else if (result.status === 'blocked') output.blocked += 1;
    else if (result.status === 'failed') output.failed += 1;
    else output.skipped += 1;
  }

  return output;
}

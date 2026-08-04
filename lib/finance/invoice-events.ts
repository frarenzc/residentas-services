import type { SupabaseClient } from '@supabase/supabase-js';

import {
  isInvoiceExpressApiEnabled,
  isInvoiceExpressEventsEnabled,
  loadInvoiceExpressConfig,
  type InvoiceExpressConfig,
} from '@/lib/invoiceexpress/config';
import {
  buildDocumentRequest,
  documentTypeFor,
  InvoiceConfigError,
  withResolvedCustomer,
  type InvoiceEventRow,
  type InvoiceEventType,
} from '@/lib/invoiceexpress/documents';
import {
  fetchDocument,
  InvoiceExpressApiError,
  submitDocument,
  redact,
  type FetchLike,
} from '@/lib/invoiceexpress/client';
import {
  commissionInvoiceKey,
  creditNoteKey,
  guestInvoiceKey,
} from '@/lib/invoiceexpress/idempotency';
import { resolveInvoiceExpressCustomer } from '@/lib/invoiceexpress/customers';

// Phase 5.1 Slice 7: two-layer InvoiceExpress boundary.
//   Layer 1 — enqueue durable invoice events from finance facts (flag-gated).
//   Layer 2 — optionally submit documents to InvoiceExpress (flag-gated).
// Safe defaults: both flags off → this module is inert.

export type EnqueueResult =
  | { skipped: true; reason: string }
  | { skipped: false; eventId: string; created: boolean };

async function createEvent(
  supabase: SupabaseClient,
  event: Record<string, unknown>,
): Promise<EnqueueResult> {
  if (!isInvoiceExpressEventsEnabled()) {
    return { skipped: true, reason: 'INVOICEEXPRESS_EVENTS_ENABLED is not true' };
  }
  const { data, error } = await supabase.rpc('create_invoice_event', { p_event: event });
  if (error) throw new Error(`Invoice event create failed: ${error.message}`);
  const row = Array.isArray(data)
    ? (data[0] as { event_id?: string; created?: boolean } | undefined)
    : (data as { event_id?: string; created?: boolean } | null);
  if (!row?.event_id) throw new Error('Invoice event RPC returned no id.');
  return { skipped: false, eventId: row.event_id, created: Boolean(row.created) };
}

/** Guest payment → InvoiceExpress guest invoice for 100% of the amount. */
export function enqueueGuestInvoice(
  supabase: SupabaseClient,
  input: {
    financialSnapshotId: string;
    bookingRef: string | null;
    amountMinor: number;
    currency: string;
    customer?: Record<string, unknown> | null;
    service?: Record<string, unknown> | null;
    metadata?: Record<string, unknown> | null;
    vat?: Record<string, unknown> | null;
  },
): Promise<EnqueueResult> {
  return createEvent(supabase, {
    event_type: 'GUEST_INVOICE_REQUIRED',
    booking_ref: input.bookingRef,
    financial_snapshot_id: input.financialSnapshotId,
    idempotency_key: guestInvoiceKey(input.financialSnapshotId),
    payload: {
      kind: 'guest_invoice',
      bookingRef: input.bookingRef,
      amountMinor: input.amountMinor,
      currency: input.currency,
      customer: input.customer ?? null,
      service: input.service ?? null,
      metadata: input.metadata ?? null,
      vat: input.vat ?? null,
    },
  });
}

/** Refund → InvoiceExpress credit note. */
export function enqueueGuestCreditNote(
  supabase: SupabaseClient,
  input: {
    refundId: string;
    financialSnapshotId: string;
    bookingRef: string | null;
    amountMinor: number;
    currency: string;
    refundReason?: string | null;
    originalInvoiceId?: string | null;
    originalInvoiceNumber?: string | null;
    customer?: Record<string, unknown> | null;
    service?: Record<string, unknown> | null;
    metadata?: Record<string, unknown> | null;
    vat?: Record<string, unknown> | null;
  },
): Promise<EnqueueResult> {
  return createEvent(supabase, {
    event_type: 'GUEST_CREDIT_NOTE_REQUIRED',
    booking_ref: input.bookingRef,
    financial_snapshot_id: input.financialSnapshotId,
    refund_id: input.refundId,
    idempotency_key: creditNoteKey(input.refundId),
    payload: {
      kind: 'credit_note',
      bookingRef: input.bookingRef,
      refundReason: input.refundReason ?? null,
      originalInvoiceId: input.originalInvoiceId ?? null,
      originalInvoiceNumber: input.originalInvoiceNumber ?? null,
      amountMinor: input.amountMinor,
      currency: input.currency,
      customer: input.customer ?? null,
      service: input.service ?? null,
      metadata: input.metadata ?? null,
      vat: input.vat ?? null,
    },
  });
}

/** Month end → Residentas commission invoice to the transfer company. */
export function enqueueCommissionInvoice(
  supabase: SupabaseClient,
  input: { partnerId: string; period: string; amountMinor: number; currency: string },
): Promise<EnqueueResult> {
  return createEvent(supabase, {
    event_type: 'PARTNER_COMMISSION_INVOICE_REQUIRED',
    partner_id: input.partnerId,
    idempotency_key: commissionInvoiceKey(input.partnerId, input.period),
    payload: { kind: 'commission_invoice', period: input.period, amountMinor: input.amountMinor, currency: input.currency },
  });
}

// ---- Layer 2: optional API processing --------------------------------------

export type ProcessOptions = {
  fetchFn: FetchLike;
  config?: InvoiceExpressConfig;
  apiEnabled?: boolean;
  eventsEnabled?: boolean;
};

export type ProcessResult =
  | { status: 'skipped'; reason: string }
  | { status: 'blocked'; missing: string[] }
  | { status: 'failed'; error: string; retryable: boolean; retryCount: number; nextAttemptAt: string | null }
  | { status: 'completed'; externalDocumentId: string; externalDocumentNumber: string | null; customerId: string };

function retryDelayMs(retryCount: number): number {
  const capped = Math.min(Math.max(retryCount, 1), 6);
  return Math.min(60 * 60 * 1000, 2 ** capped * 60 * 1000);
}

function nextAttempt(now: Date, retryCount: number): string {
  return new Date(now.getTime() + retryDelayMs(retryCount)).toISOString();
}

async function markBlocked(supabase: SupabaseClient, id: string, error: string) {
  const result = await supabase
    .from('invoice_events')
    .update({
      processing_status: 'blocked',
      error: error.slice(0, 1000),
      processed_at: new Date().toISOString(),
      locked_at: null,
    })
    .eq('id', id);
  if (result.error) throw new Error(`Invoice event block update failed: ${result.error.message}`);
}

async function markFailed(
  supabase: SupabaseClient,
  event: InvoiceEventRow,
  error: string,
  retryable: boolean,
): Promise<{ retryCount: number; nextAttemptAt: string | null; status: 'failed' | 'permanent_failed' }> {
  const retryCount = Number(event.retry_count ?? 0) + 1;
  const maxRetries = Number(event.max_retries ?? 5);
  const permanent = !retryable || retryCount > maxRetries;
  const nextAttemptAt = permanent ? null : nextAttempt(new Date(), retryCount);
  const status = permanent ? 'permanent_failed' : 'failed';

  const result = await supabase
    .from('invoice_events')
    .update({
      processing_status: status,
      retry_count: retryCount,
      next_attempt_at: nextAttemptAt,
      error: error.slice(0, 1000),
      processed_at: permanent ? new Date().toISOString() : null,
      locked_at: null,
    })
    .eq('id', event.id);
  if (result.error) throw new Error(`Invoice event failure update failed: ${result.error.message}`);

  return { retryCount, nextAttemptAt, status };
}

function retryableFromError(error: unknown): boolean {
  if (error instanceof InvoiceExpressApiError) return error.retryable;
  return true;
}

/**
 * Process one invoice event through the API boundary. Idempotent and safe:
 *  - no-op when the API flag is off (event stays queued for later);
 *  - blocks (never submits) when accountant configuration is missing;
 *  - claims pending/failed events only, so completed events are never resent.
 */
export async function processInvoiceEvent(
  supabase: SupabaseClient,
  event: InvoiceEventRow,
  opts: ProcessOptions,
): Promise<ProcessResult> {
  const apiEnabled = opts.apiEnabled ?? isInvoiceExpressApiEnabled();
  if (!apiEnabled) {
    return { status: 'skipped', reason: 'INVOICEEXPRESS_API_ENABLED is not true' };
  }
  // Safety gate: API execution requires the EVENTS flag too. This guarantees
  // the flag matrix — API_ENABLED=true alone (with EVENTS_ENABLED=false) must
  // never submit a fiscal document, even for a pre-existing queued event.
  const eventsEnabled = opts.eventsEnabled ?? isInvoiceExpressEventsEnabled();
  if (!eventsEnabled) {
    return { status: 'skipped', reason: 'INVOICEEXPRESS_EVENTS_ENABLED is not true (execution requires both flags)' };
  }
  const config = opts.config ?? loadInvoiceExpressConfig();

  // Atomically claim a pending/failed event; completed/processing are skipped.
  const claim = await supabase
    .from('invoice_events')
    .update({ processing_status: 'processing', error: null, last_attempt_at: new Date().toISOString(), locked_at: new Date().toISOString() })
    .eq('id', event.id)
    .in('processing_status', ['pending', 'failed'])
    .select('id')
    .maybeSingle();
  if (claim.error) throw new Error(`Invoice event claim failed: ${claim.error.message}`);
  if (!claim.data) return { status: 'skipped', reason: 'event not claimable (already processing or completed)' };

  // Build the request; missing accountant config blocks submission entirely.
  let request;
  try {
    request = buildDocumentRequest(event, config);
  } catch (error) {
    if (error instanceof InvoiceConfigError) {
      await markBlocked(supabase, event.id, error.message);
      return { status: 'blocked', missing: error.missing };
    }
    const reason = redact(error instanceof Error ? error.message : String(error));
    const marked = await markFailed(supabase, event, reason, false);
    return { status: 'failed', error: reason, retryable: false, retryCount: marked.retryCount, nextAttemptAt: marked.nextAttemptAt };
  }

  try {
    const customer = await resolveInvoiceExpressCustomer(config, request.customer, opts.fetchFn);
    const requestWithCustomer = withResolvedCustomer(request, customer.customerId);
    const submitted = await submitDocument(config.apiKey!, config.accountName!, requestWithCustomer, opts.fetchFn);
    const completed = await supabase
      .from('invoice_events')
      .update({
        processing_status: 'completed',
        external_customer_id: customer.customerId,
        external_document_id: submitted.externalDocumentId,
        external_document_number: submitted.externalDocumentNumber,
        external_document_status: submitted.externalDocumentStatus,
        external_document_url: submitted.externalDocumentUrl,
        external_pdf_url: submitted.externalPdfUrl,
        request_payload: requestWithCustomer.payload,
        response_payload: {
          externalDocumentId: submitted.externalDocumentId,
          externalDocumentNumber: submitted.externalDocumentNumber,
          externalDocumentStatus: submitted.externalDocumentStatus,
          externalDocumentUrl: submitted.externalDocumentUrl,
          externalPdfUrl: submitted.externalPdfUrl,
        },
        error: null,
        locked_at: null,
        processed_at: new Date().toISOString(),
      })
      .eq('id', event.id);
    if (completed.error) throw new Error(`Invoice event completion update failed: ${completed.error.message}`);
    return {
      status: 'completed',
      externalDocumentId: submitted.externalDocumentId,
      externalDocumentNumber: submitted.externalDocumentNumber,
      customerId: customer.customerId,
    };
  } catch (error) {
    const reason = redact(error instanceof Error ? error.message : String(error));
    const retryable = retryableFromError(error);
    const marked = await markFailed(supabase, event, reason, retryable);
    return {
      status: 'failed',
      error: reason,
      retryable: marked.status === 'failed',
      retryCount: marked.retryCount,
      nextAttemptAt: marked.nextAttemptAt,
    };
  }
}

// ---- Read-only status refresh (Part 2D) ------------------------------------

export type RefreshResult =
  | { status: 'skipped'; reason: string }
  | { status: 'no_document'; reason: string }
  | { status: 'unchanged'; externalDocumentId: string }
  | {
      status: 'refreshed';
      externalDocumentId: string;
      externalDocumentNumber: string | null;
      externalDocumentStatus: string | null;
    };

/**
 * Re-read one event's fiscal document from InvoiceExpress and refresh the
 * mirrored metadata (status, number, URLs). It is strictly READ-ONLY: it never
 * creates or mutates a document and never changes the processing_status. It is
 * flag-gated on the fiscal API — with the API off it is a safe no-op — so it can
 * be wired into staff operations without any risk of live document creation.
 */
export async function refreshInvoiceEventStatus(
  supabase: SupabaseClient,
  eventId: string,
  opts: ProcessOptions,
): Promise<RefreshResult> {
  const apiEnabled = opts.apiEnabled ?? isInvoiceExpressApiEnabled();
  if (!apiEnabled) {
    return { status: 'skipped', reason: 'INVOICEEXPRESS_API_ENABLED is not true' };
  }
  const config = opts.config ?? loadInvoiceExpressConfig();
  if (!config.apiKey || !config.accountName) {
    return { status: 'skipped', reason: 'InvoiceExpress account/API key not configured' };
  }

  const { data, error } = await supabase
    .from('invoice_events')
    .select('id,event_type,external_document_id')
    .eq('id', eventId)
    .maybeSingle();
  if (error) throw new Error(`Invoice event lookup failed: ${error.message}`);
  const externalDocumentId = (data?.external_document_id as string | null | undefined) ?? null;
  const eventType = data?.event_type as InvoiceEventType | undefined;
  if (!data || !eventType) return { status: 'no_document', reason: 'event not found' };
  if (!externalDocumentId) {
    return { status: 'no_document', reason: 'event has no external document to refresh' };
  }

  const documentType = documentTypeFor(eventType);
  const doc = await fetchDocument(config.apiKey, config.accountName, documentType, externalDocumentId, opts.fetchFn);
  if (!doc) return { status: 'unchanged', externalDocumentId };

  await supabase
    .from('invoice_events')
    .update({
      external_document_number: doc.externalDocumentNumber,
      external_document_status: doc.externalDocumentStatus,
      external_document_url: doc.externalDocumentUrl,
      external_pdf_url: doc.externalPdfUrl,
    })
    .eq('id', eventId);

  return {
    status: 'refreshed',
    externalDocumentId,
    externalDocumentNumber: doc.externalDocumentNumber,
    externalDocumentStatus: doc.externalDocumentStatus,
  };
}

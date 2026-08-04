import {
  loadInvoiceExpressConfig,
  missingConfigFor,
  type InvoiceExpressConfig,
  type InvoiceDocumentType,
} from '@/lib/invoiceexpress/config';
import { documentIdempotencyKey } from '@/lib/invoiceexpress/idempotency';
import {
  buildFiscalDocumentPayload,
  customerFromPayload,
  parseFiscalPayload,
  type InvoiceCustomerPayload,
} from '@/lib/invoiceexpress/payloads';

// Phase 5.1 Slice 7: map an invoice event to an InvoiceExpress document request.
// This module NEVER performs network I/O and NEVER guesses VAT or series — it
// blocks when accountant configuration is missing.

export type InvoiceEventType =
  | 'GUEST_INVOICE_REQUIRED'
  | 'GUEST_CREDIT_NOTE_REQUIRED'
  | 'PARTNER_COMMISSION_INVOICE_REQUIRED';

export type InvoiceEventRow = {
  id: string;
  event_type: InvoiceEventType;
  idempotency_key: string;
  payload: Record<string, unknown> | null;
  processing_status: string;
  retry_count?: number | null;
  max_retries?: number | null;
  next_attempt_at?: string | null;
};

export type DocumentRequest = {
  documentType: InvoiceDocumentType;
  series: string;
  accountName: string;
  idempotencyKey: string;
  customer: InvoiceCustomerPayload;
  payload: Record<string, unknown>;
};

export class InvoiceConfigError extends Error {
  missing: string[];
  constructor(missing: string[]) {
    super(`InvoiceExpress submission blocked; missing configuration: ${missing.join(', ')}`);
    this.name = 'InvoiceConfigError';
    this.missing = missing;
  }
}

export function documentTypeFor(eventType: InvoiceEventType): InvoiceDocumentType {
  switch (eventType) {
    case 'GUEST_INVOICE_REQUIRED':
      return 'invoice';
    case 'GUEST_CREDIT_NOTE_REQUIRED':
      return 'credit_note';
    case 'PARTNER_COMMISSION_INVOICE_REQUIRED':
      return 'commission_invoice';
  }
}

function seriesFor(docType: InvoiceDocumentType, config: InvoiceExpressConfig): string | null {
  if (docType === 'invoice') return config.invoiceSeries;
  if (docType === 'credit_note') return config.creditNoteSeries;
  return config.commissionSeries;
}

/**
 * Build the document request for an event, or throw InvoiceConfigError when the
 * accountant configuration (account, API key, series, VAT treatment) is
 * incomplete. VAT amounts are never computed here.
 */
export function buildDocumentRequest(
  event: InvoiceEventRow,
  config: InvoiceExpressConfig = loadInvoiceExpressConfig(),
): DocumentRequest {
  const documentType = documentTypeFor(event.event_type);

  const missing = missingConfigFor(documentType, config);
  if (missing.length > 0) {
    throw new InvoiceConfigError(missing);
  }

  const fiscalPayload = parseFiscalPayload(event.payload);

  return {
    documentType,
    series: seriesFor(documentType, config)!,
    accountName: config.accountName!,
    idempotencyKey: documentIdempotencyKey(event.idempotency_key),
    customer: customerFromPayload(fiscalPayload),
    payload: buildFiscalDocumentPayload(fiscalPayload, fiscalPayload.customer?.invoiceExpressCustomerId ?? null),
  };
}

export function withResolvedCustomer(request: DocumentRequest, customerId: string): DocumentRequest {
  return {
    ...request,
    customer: { ...request.customer, invoiceExpressCustomerId: customerId },
    payload: {
      ...request.payload,
      client: {
        ...((request.payload.client && typeof request.payload.client === 'object' && !Array.isArray(request.payload.client))
          ? (request.payload.client as Record<string, unknown>)
          : {}),
        id: customerId,
      },
    },
  };
}

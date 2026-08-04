import type { DocumentRequest } from '@/lib/invoiceexpress/documents';

// Phase 5.1 Slice 7: minimal InvoiceExpress API boundary.
//
// Network I/O is injected (FetchLike) so it is fully testable and NEVER runs in
// tests or when the API flag is off. Secrets and guest-sensitive data are never
// logged. This does not run unless INVOICEEXPRESS_API_ENABLED is true and the
// caller supplies a validated config-backed request.

export type FetchLike = (url: string, init: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}>;

export type SubmittedDocument = {
  externalDocumentId: string;
  externalDocumentNumber: string | null;
  externalDocumentStatus: string | null;
  externalDocumentUrl: string | null;
  externalPdfUrl: string | null;
};

export class InvoiceExpressApiError extends Error {
  status: number | null;
  retryable: boolean;

  constructor(message: string, status: number | null, retryable: boolean) {
    super(message);
    this.name = 'InvoiceExpressApiError';
    this.status = status;
    this.retryable = retryable;
  }
}

export type InvoiceExpressCustomer = {
  id: string;
  name: string | null;
};

export type CustomerInput = {
  name: string;
  email: string | null;
  phone: string | null;
  taxNumber: string | null;
};

/** Redact anything secret/guest-sensitive from a message before it is logged. */
export function redact(message: string): string {
  return message
    .replace(/api_key=[^&\s"]+/gi, 'api_key=[REDACTED]')
    .replace(/"?api_key"?\s*[:=]\s*"?[^",\s}]+/gi, 'api_key=[REDACTED]');
}

function invoiceExpressUrl(accountName: string, path: string, apiKey: string): string {
  const joiner = path.includes('?') ? '&' : '?';
  return `https://${encodeURIComponent(accountName)}.app.invoicexpress.com/${path}${joiner}api_key=${encodeURIComponent(apiKey)}`;
}

async function readErrorBody(response: Awaited<ReturnType<FetchLike>>): Promise<string> {
  return response.text().catch(() => '');
}

function retryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function numberOrString(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function firstArray(value: unknown): Record<string, unknown> | null {
  if (!Array.isArray(value)) return null;
  const first = value.find((entry) => entry && typeof entry === 'object' && !Array.isArray(entry));
  return first ? (first as Record<string, unknown>) : null;
}

function parseCustomer(data: unknown): InvoiceExpressCustomer | null {
  const root = asRecord(data);
  const client =
    asRecord(root.client).id != null
      ? asRecord(root.client)
      : firstArray(root.clients) ?? firstArray(root.data) ?? root;
  const id = numberOrString(client.id);
  if (!id) return null;
  return { id, name: stringValue(client.name) };
}

function parseDocument(data: unknown): SubmittedDocument | null {
  const root = asRecord(data);
  const doc =
    asRecord(root.document).id != null
      ? asRecord(root.document)
      : asRecord(root.invoice).id != null
        ? asRecord(root.invoice)
        : asRecord(root.credit_note).id != null
          ? asRecord(root.credit_note)
          : root;
  const externalDocumentId = numberOrString(doc.id);
  if (!externalDocumentId) return null;

  return {
    externalDocumentId,
    externalDocumentNumber:
      stringValue(doc.number) ?? stringValue(doc.sequence_number) ?? stringValue(doc.inverted_sequence_number),
    externalDocumentStatus: stringValue(doc.status),
    externalDocumentUrl: stringValue(doc.permalink) ?? stringValue(doc.url),
    externalPdfUrl: stringValue(doc.pdf_url) ?? stringValue(doc.pdfUrl),
  };
}

async function requestJson(
  apiKey: string,
  accountName: string,
  path: string,
  init: RequestInit,
  fetchFn: FetchLike,
): Promise<unknown> {
  const url = invoiceExpressUrl(accountName, path, apiKey);
  let response: Awaited<ReturnType<FetchLike>>;
  try {
    response = await fetchFn(url, init);
  } catch (error) {
    throw new InvoiceExpressApiError(
      `InvoiceExpress request failed: ${redact(error instanceof Error ? error.message : String(error))}`,
      null,
      true,
    );
  }

  if (!response.ok) {
    const body = await readErrorBody(response);
    throw new InvoiceExpressApiError(
      `InvoiceExpress responded ${response.status}: ${redact(body).slice(0, 300)}`,
      response.status,
      retryableStatus(response.status),
    );
  }

  return response.json().catch(() => null);
}

export async function searchCustomer(
  apiKey: string,
  accountName: string,
  query: string,
  fetchFn: FetchLike,
): Promise<InvoiceExpressCustomer | null> {
  if (!query.trim()) return null;
  const path = `clients.json?filter=${encodeURIComponent(query.trim())}`;
  const data = await requestJson(
    apiKey,
    accountName,
    path,
    { method: 'GET', headers: { accept: 'application/json' } },
    fetchFn,
  );
  return parseCustomer(data);
}

export async function createCustomer(
  apiKey: string,
  accountName: string,
  customer: CustomerInput,
  fetchFn: FetchLike,
): Promise<InvoiceExpressCustomer> {
  const data = await requestJson(
    apiKey,
    accountName,
    'clients.json',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client: {
          name: customer.name,
          email: customer.email,
          phone: customer.phone,
          fiscal_id: customer.taxNumber,
        },
      }),
    },
    fetchFn,
  );

  const parsed = parseCustomer(data);
  if (!parsed) {
    throw new InvoiceExpressApiError('InvoiceExpress customer response did not include a customer id.', null, false);
  }
  return parsed;
}

/** Path segment for a document type's REST collection. */
function documentCollection(documentType: DocumentRequest['documentType']): string {
  return documentType === 'credit_note' ? 'credit_notes' : 'invoices';
}

/**
 * Read-only fetch of an existing InvoiceExpress document's current state (status,
 * number, permalink, PDF). This NEVER creates or mutates a document — it only
 * refreshes the metadata Residentas mirrors. Callers must have the fiscal API
 * enabled; the query API key is never logged.
 */
export async function fetchDocument(
  apiKey: string,
  accountName: string,
  documentType: DocumentRequest['documentType'],
  externalDocumentId: string,
  fetchFn: FetchLike,
): Promise<SubmittedDocument | null> {
  const id = (externalDocumentId ?? '').trim();
  if (!id) return null;
  const path = `${documentCollection(documentType)}/${encodeURIComponent(id)}.json`;
  const data = await requestJson(
    apiKey,
    accountName,
    path,
    { method: 'GET', headers: { accept: 'application/json' } },
    fetchFn,
  );
  return parseDocument(data);
}

/**
 * Submit a document to InvoiceExpress. The API key is sent as a query parameter
 * per the InvoiceExpress convention; it is never logged. Returns the external
 * document identifiers on success; throws a redacted error otherwise.
 */
export async function submitDocument(
  apiKey: string,
  accountName: string,
  request: DocumentRequest,
  fetchFn: FetchLike,
): Promise<SubmittedDocument> {
  const rootKey = request.documentType === 'credit_note' ? 'credit_note' : 'invoice';
  const path =
    request.documentType === 'credit_note'
      ? 'credit_notes.json'
      : request.documentType === 'commission_invoice'
        ? 'invoices.json'
        : 'invoices.json';

  const data = await requestJson(
    apiKey,
    accountName,
    path,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        [rootKey]: request.payload,
        proprietary_uid: request.idempotencyKey,
      }),
    },
    fetchFn,
  );

  const parsed = parseDocument(data);
  if (!parsed) {
    throw new InvoiceExpressApiError('InvoiceExpress response did not include a document id.', null, false);
  }

  return parsed;
}

// Phase 5.1 Slice 7: InvoiceExpress configuration + feature flags.
//
// Safe defaults: both flags absent/false. Values are NEVER logged. VAT and
// invoice series are accountant-approved configuration and are never guessed.

export type InvoiceDocumentType = 'invoice' | 'credit_note' | 'commission_invoice';

/** Layer 1: create durable invoice events from finance events. */
export function isInvoiceExpressEventsEnabled(): boolean {
  return process.env.INVOICEEXPRESS_EVENTS_ENABLED === 'true';
}

/** Layer 2: submit documents to the InvoiceExpress API. */
export function isInvoiceExpressApiEnabled(): boolean {
  return process.env.INVOICEEXPRESS_API_ENABLED === 'true';
}

/**
 * Safety gate for any InvoiceExpress API execution. Execution is permitted ONLY
 * when BOTH flags are true. This guarantees the required flag matrix — in
 * particular that a misconfiguration of API_ENABLED=true while
 * EVENTS_ENABLED=false can never submit a fiscal document. Defense in depth:
 * the actual submission path (processInvoiceEvent) enforces this too.
 */
export function isInvoiceExpressExecutionEnabled(): boolean {
  return isInvoiceExpressApiEnabled() && isInvoiceExpressEventsEnabled();
}

export type InvoiceExpressConfig = {
  accountName: string | null;
  apiKey: string | null;
  invoiceSeries: string | null;
  creditNoteSeries: string | null;
  commissionSeries: string | null;
  /**
   * Whether an accountant-approved VAT treatment is configured. We only record
   * PRESENCE here — the actual rate/exemption code is never interpreted or
   * defaulted in code. The exact env var name is pending accountant sign-off
   * (e.g. INVOICEEXPRESS_TAX_EXEMPTION_CODE or INVOICEEXPRESS_VAT_RATE).
   */
  vatConfigured: boolean;
};

export function loadInvoiceExpressConfig(): InvoiceExpressConfig {
  return {
    accountName: process.env.INVOICEEXPRESS_ACCOUNT_NAME ?? null,
    apiKey: process.env.INVOICEEXPRESS_API_KEY ?? null,
    invoiceSeries: process.env.INVOICEEXPRESS_INVOICE_SERIES ?? null,
    creditNoteSeries: process.env.INVOICEEXPRESS_CREDIT_NOTE_SERIES ?? null,
    commissionSeries: process.env.INVOICEEXPRESS_COMMISSION_SERIES ?? null,
    vatConfigured: Boolean(
      process.env.INVOICEEXPRESS_TAX_EXEMPTION_CODE || process.env.INVOICEEXPRESS_VAT_RATE,
    ),
  };
}

/** The series field required for each document type. */
function requiredSeries(docType: InvoiceDocumentType): keyof InvoiceExpressConfig {
  switch (docType) {
    case 'invoice':
      return 'invoiceSeries';
    case 'credit_note':
      return 'creditNoteSeries';
    case 'commission_invoice':
      return 'commissionSeries';
  }
}

/**
 * List the accountant-configuration keys that are missing for a document type.
 * An empty list means submission is permitted. Never guesses missing values.
 */
export function missingConfigFor(docType: InvoiceDocumentType, config: InvoiceExpressConfig): string[] {
  const missing: string[] = [];
  if (!config.accountName) missing.push('INVOICEEXPRESS_ACCOUNT_NAME');
  if (!config.apiKey) missing.push('INVOICEEXPRESS_API_KEY');

  const seriesKey = requiredSeries(docType);
  if (!config[seriesKey]) {
    missing.push(
      docType === 'invoice'
        ? 'INVOICEEXPRESS_INVOICE_SERIES'
        : docType === 'credit_note'
          ? 'INVOICEEXPRESS_CREDIT_NOTE_SERIES'
          : 'INVOICEEXPRESS_COMMISSION_SERIES',
    );
  }

  if (!config.vatConfigured) missing.push('VAT_CONFIGURATION');

  return missing;
}

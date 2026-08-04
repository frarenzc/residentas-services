import { normalizeCurrency } from '@/lib/finance/money';

export type InvoiceCustomerPayload = {
  name: string;
  email: string | null;
  phone: string | null;
  taxNumber: string | null;
  invoiceExpressCustomerId?: string | null;
};

export type FiscalLineItem = {
  name: string;
  description: string;
  quantity: number;
  unitPriceMinor: number;
  amountMinor: number;
  currency: string;
  vat: Record<string, unknown> | null;
};

export type FiscalPayloadInput = {
  kind: 'guest_invoice' | 'credit_note' | 'commission_invoice';
  bookingRef?: string | null;
  refundReason?: string | null;
  originalInvoiceId?: string | null;
  originalInvoiceNumber?: string | null;
  amountMinor: number;
  currency: string;
  customer?: Partial<InvoiceCustomerPayload> | null;
  service?: {
    serviceType?: string | null;
    property?: string | null;
    propertyCode?: string | null;
    serviceDate?: string | null;
  } | null;
  metadata?: Record<string, unknown> | null;
  vat?: Record<string, unknown> | null;
};

function assertMinor(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error('InvoiceExpress payload amount must be a non-negative integer minor-unit value.');
  }
  return value;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function euros(amountMinor: number): number {
  return Number((amountMinor / 100).toFixed(2));
}

function invoiceExpressDate(date = new Date()): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Lisbon',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(date);
}

function taxPayload(vat: Record<string, unknown> | null): Record<string, unknown> | undefined {
  const name = text(vat?.name);
  return name ? { name } : undefined;
}

function taxExemptionReason(vat: Record<string, unknown> | null): string | undefined {
  return text(vat?.tax_exemption_reason) ?? text(vat?.exemption_reason) ?? undefined;
}

export function parseFiscalPayload(raw: Record<string, unknown> | null): FiscalPayloadInput {
  const payload = raw ?? {};
  const customer = object(payload.customer);
  const service = object(payload.service);
  const metadata = object(payload.metadata);
  const vat = object(payload.vat);
  const kind = payload.kind === 'credit_note' || payload.kind === 'commission_invoice' ? payload.kind : 'guest_invoice';

  return {
    kind,
    bookingRef: text(payload.bookingRef),
    refundReason: text(payload.refundReason),
    originalInvoiceId: text(payload.originalInvoiceId),
    originalInvoiceNumber: text(payload.originalInvoiceNumber),
    amountMinor: assertMinor(payload.amountMinor),
    currency: normalizeCurrency(text(payload.currency) ?? 'EUR'),
    customer: customer
      ? {
          name: text(customer.name) ?? undefined,
          email: text(customer.email) ?? undefined,
          phone: text(customer.phone) ?? undefined,
          taxNumber: text(customer.taxNumber) ?? undefined,
          invoiceExpressCustomerId: text(customer.invoiceExpressCustomerId) ?? undefined,
        }
      : null,
    service: service
      ? {
          serviceType: text(service.serviceType),
          property: text(service.property),
          propertyCode: text(service.propertyCode),
          serviceDate: text(service.serviceDate),
        }
      : null,
    metadata,
    vat,
  };
}

export function customerFromPayload(input: FiscalPayloadInput): InvoiceCustomerPayload {
  const name = text(input.customer?.name) ?? 'Residentas Guest';
  return {
    name,
    email: text(input.customer?.email),
    phone: text(input.customer?.phone),
    taxNumber: text(input.customer?.taxNumber),
    invoiceExpressCustomerId: text(input.customer?.invoiceExpressCustomerId),
  };
}

function serviceDescription(input: FiscalPayloadInput): string {
  const service = text(input.service?.serviceType) ?? 'Guest service';
  const property = text(input.service?.property) ?? text(input.service?.propertyCode);
  const ref = text(input.bookingRef);
  return [service, property, ref ? `Booking ${ref}` : null].filter(Boolean).join(' · ');
}

function lineItem(input: FiscalPayloadInput): FiscalLineItem {
  const amountMinor = assertMinor(input.amountMinor);
  return {
    name: input.kind === 'credit_note' ? 'Guest service refund' : 'Residentas guest service',
    description: serviceDescription(input),
    quantity: 1,
    unitPriceMinor: amountMinor,
    amountMinor,
    currency: input.currency,
    vat: input.vat ?? null,
  };
}

export function buildFiscalDocumentPayload(input: FiscalPayloadInput, invoiceExpressCustomerId: string | null) {
  const customer = customerFromPayload(input);
  const item = lineItem(input);
  const common = {
    client: {
      id: invoiceExpressCustomerId ?? customer.invoiceExpressCustomerId ?? null,
      name: customer.name,
      email: customer.email,
      phone: customer.phone,
      fiscal_id: customer.taxNumber,
    },
    currency: input.currency,
    items: [
      {
        name: item.name,
        description: item.description,
        quantity: item.quantity,
        unit_price: euros(item.unitPriceMinor),
        total: euros(item.amountMinor),
        tax: taxPayload(item.vat),
      },
    ],
    totals: {
      gross_amount_minor: input.amountMinor,
      gross_amount: euros(input.amountMinor),
      currency: input.currency,
    },
    metadata: {
      ...(input.metadata ?? {}),
      booking_ref: input.bookingRef ?? null,
      service_type: input.service?.serviceType ?? null,
      property_code: input.service?.propertyCode ?? null,
      fiscal_source: 'residentas_finance_invoice_events',
    },
  };

  const fiscalDocument = {
    date: invoiceExpressDate(),
    due_date: invoiceExpressDate(),
    reference: input.bookingRef ?? undefined,
    tax_exemption_reason: taxExemptionReason(input.vat ?? null),
    observations: [
      input.kind === 'credit_note' ? `Credit note for Residentas test/booking ${input.bookingRef ?? ''}` : null,
      input.kind !== 'credit_note' ? `Residentas booking ${input.bookingRef ?? ''}` : null,
      input.metadata?.fiscal_note,
    ]
      .filter(Boolean)
      .join(' · ') || undefined,
    ...common,
  };

  if (input.kind !== 'credit_note') return fiscalDocument;

  return {
    ...fiscalDocument,
    owner_invoice_id: input.originalInvoiceId ?? undefined,
    observations: [
      `Credit note for invoice ${input.originalInvoiceNumber ?? input.originalInvoiceId ?? ''}`,
      input.refundReason ?? 'Guest refund',
      input.bookingRef ? `Booking ${input.bookingRef}` : null,
    ]
      .filter(Boolean)
      .join(' · '),
  };
}

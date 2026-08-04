import {
  createCustomer,
  searchCustomer,
  type CustomerInput,
  type FetchLike,
  type InvoiceExpressCustomer,
} from '@/lib/invoiceexpress/client';
import type { InvoiceExpressConfig } from '@/lib/invoiceexpress/config';
import type { InvoiceCustomerPayload } from '@/lib/invoiceexpress/payloads';

export type CustomerResolutionResult = {
  customerId: string;
  created: boolean;
};

function clean(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function searchTerms(customer: InvoiceCustomerPayload): string[] {
  const terms = [customer.taxNumber, customer.email, customer.name].map(clean).filter(Boolean) as string[];
  return Array.from(new Set(terms));
}

function toCustomerInput(customer: InvoiceCustomerPayload): CustomerInput {
  return {
    name: clean(customer.name) ?? 'Residentas Guest',
    email: clean(customer.email),
    phone: clean(customer.phone),
    taxNumber: clean(customer.taxNumber),
  };
}

export async function resolveInvoiceExpressCustomer(
  config: InvoiceExpressConfig,
  customer: InvoiceCustomerPayload,
  fetchFn: FetchLike,
): Promise<CustomerResolutionResult> {
  const existingId = clean(customer.invoiceExpressCustomerId);
  if (existingId) return { customerId: existingId, created: false };

  if (!config.apiKey || !config.accountName) {
    throw new Error('InvoiceExpress customer resolution requires account name and API key.');
  }

  for (const term of searchTerms(customer)) {
    const found: InvoiceExpressCustomer | null = await searchCustomer(config.apiKey, config.accountName, term, fetchFn);
    if (found?.id) return { customerId: found.id, created: false };
  }

  const created = await createCustomer(config.apiKey, config.accountName, toCustomerInput(customer), fetchFn);
  return { customerId: created.id, created: true };
}

import { expect, test, vi } from "vitest";

import { recordSupplierInvoice, recordSupplierPayment } from "@/lib/finance/supplier-invoices";

function client(payable: Record<string, unknown> | null, capture: (u: Record<string, unknown>) => void) {
  const q: Record<string, unknown> = {};
  for (const m of ["select", "eq"]) q[m] = () => q;
  q.maybeSingle = async () => ({ data: payable, error: null });
  q.update = (u: Record<string, unknown>) => {
    capture(u);
    const uq: Record<string, unknown> = { eq: () => Promise.resolve({ error: null }) };
    return uq;
  };
  return { from: () => q } as never;
}

// Scenario 1/2: supplier invoice recorded, discrepancy surfaced not corrected.
test("records a supplier invoice and reports the payable (no discrepancy at €100)", async () => {
  let update: Record<string, unknown> = {};
  const c = client({ payable_amount_minor: 10000, supplier_payment_status: "unpaid" }, (u) => (update = u));
  const r = await recordSupplierInvoice(c, { payableId: "pay-1", invoiceNumber: "SUP-2026-001", invoiceDate: "2026-08-01", amountMinor: 10000 });
  expect(r.supplierPayableMinor).toBe(10000);
  expect(r.invoiceAmountMinor).toBe(10000);
  expect(r.discrepancyMinor).toBe(0);
  expect(update).toMatchObject({ supplier_invoice_number: "SUP-2026-001", supplier_payment_status: "invoiced" });
});

test("surfaces a supplier invoice discrepancy without overwriting the payable", async () => {
  const c = client({ payable_amount_minor: 10000, supplier_payment_status: "unpaid" }, () => {});
  const r = await recordSupplierInvoice(c, { payableId: "pay-1", invoiceNumber: "SUP-2", invoiceDate: "2026-08-01", amountMinor: 9500 });
  expect(r.discrepancyMinor).toBe(-500); // invoice €95 vs payable €100
});

// Scenario 3: external supplier payment recorded, no money moved.
test("records an external supplier payment and computes outstanding", async () => {
  let update: Record<string, unknown> = {};
  const c = client({ payable_amount_minor: 10000 }, (u) => (update = u));
  const r = await recordSupplierPayment(c, { payableId: "pay-1", paymentReference: "SEPA-TEST-001", paymentDate: "2026-08-03T00:00:00Z", amountPaidMinor: 10000, actor: "owner@residentas.com" });
  expect(r.outstandingMinor).toBe(0);
  expect(update).toMatchObject({ supplier_payment_status: "paid", supplier_payment_reference: "SEPA-TEST-001" });
});

test("supplier invoice requires a number and a valid date; payment requires a reference and actor", async () => {
  const c = client({ payable_amount_minor: 10000, supplier_payment_status: "unpaid" }, () => {});
  await expect(recordSupplierInvoice(c, { payableId: "p", invoiceNumber: "", invoiceDate: "2026-08-01", amountMinor: 10000 })).rejects.toThrow(/number/i);
  await expect(recordSupplierInvoice(c, { payableId: "p", invoiceNumber: "X", invoiceDate: "bad", amountMinor: 10000 })).rejects.toThrow(/date/i);
  await expect(recordSupplierPayment(c, { payableId: "p", paymentReference: "", paymentDate: "2026-08-03T00:00:00Z", amountPaidMinor: 100, actor: "a" })).rejects.toThrow(/reference/i);
  await expect(recordSupplierPayment(c, { payableId: "p", paymentReference: "R", paymentDate: "2026-08-03T00:00:00Z", amountPaidMinor: 100, actor: "" })).rejects.toThrow(/acting user/i);
});

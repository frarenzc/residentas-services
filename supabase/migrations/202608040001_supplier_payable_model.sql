-- Phase 4B: supplier-payable accounting model.
--
-- Confirmed model (Henrique): Residentas collects the full service amount from
-- the guest, the partner invoices Residentas for the FULL service amount (a
-- supplier payable), and Residentas separately bills the partner its commission
-- (a receivable). The partner payable is therefore the FULL gross, not
-- gross − commission.
--
-- This migration is ADDITIVE and PROSPECTIVE. It NEVER rewrites historical rows:
-- it only relaxes two equation constraints so new rows can carry the supplier
-- payable = gross, and adds nullable supplier-invoice / external-payment columns.
-- Existing historical rows (created under the old net model) remain exactly as
-- they were and stay valid.

begin;

-- 1) Relax the snapshot equation (old: gross = commission + partner).
--    Under the new model the partner amount equals gross, so this equality no
--    longer holds. We drop the equality but keep the non-negativity and
--    commission-bound guarantees.
alter table public.financial_snapshots
  drop constraint if exists financial_snapshots_accounting_equation;

alter table public.financial_snapshots
  add constraint financial_snapshots_commission_bound
  check (commission_amount_minor <= gross_amount_minor);

-- 2) Relax the payable equation (old: payable = gross − commission).
--    New model: supplier payable = gross. Historical rows satisfied the old
--    equation; we drop it rather than replace it with `payable = gross`, because
--    historical rows would violate the stricter new form. The application is the
--    authoritative source of the payable amount.
alter table public.partner_payables
  drop constraint if exists partner_payables_payable_equation;

alter table public.partner_payables
  add constraint partner_payables_commission_bound
  check (commission_amount_minor <= gross_amount_minor);

-- 3) Supplier invoice + external-payment tracking (Section 5/7).
--    A payable can record the invoice RECEIVED from the partner and the payment
--    that accounting makes EXTERNALLY. Residentas records these facts; it never
--    executes the payment. All nullable, so historical rows are untouched.
alter table public.partner_payables
  add column if not exists supplier_invoice_number text,
  add column if not exists supplier_invoice_date date,
  add column if not exists supplier_payment_status text not null default 'unpaid',
  add column if not exists supplier_payment_reference text,
  add column if not exists supplier_payment_date timestamptz,
  add column if not exists supplier_notes text;

alter table public.partner_payables
  drop constraint if exists partner_payables_supplier_payment_status_check;
alter table public.partner_payables
  add constraint partner_payables_supplier_payment_status_check
  check (supplier_payment_status in ('unpaid', 'invoiced', 'scheduled', 'paid'));

commit;

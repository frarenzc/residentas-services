import { expect, test } from "vitest";

const MIGRATION = new URL("../supabase/migrations/202607270001_finance_foundation.sql", import.meta.url);
const BASELINE = new URL("../supabase/baseline/0000_guest_services_operational_baseline.sql", import.meta.url);

test("the operational schema baseline documents bookings and booking_events", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(BASELINE, "utf8");

  expect(sql).toContain("create table if not exists public.bookings");
  expect(sql).toContain("create table if not exists public.booking_events");
  expect(sql).toContain("PostgREST OpenAPI metadata");
  expect(sql).toContain("not exportable");
});

test("finance migration creates durable Stripe events, snapshots, and ledger tables", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(MIGRATION, "utf8");

  expect(sql).toContain("create table if not exists public.stripe_events");
  expect(sql).toContain("create table if not exists public.financial_snapshots");
  expect(sql).toContain("create table if not exists public.financial_ledger_entries");
  expect(sql).toContain("stripe_events_account_event_unique");
  expect(sql).toContain("financial_snapshots_accounting_equation");
  expect(sql).toContain("idempotency_key text not null unique");
});

test("finance history tables reject updates and deletes", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(MIGRATION, "utf8");

  expect(sql).toContain("reject_finance_history_mutation");
  expect(sql).toContain("financial_snapshots_reject_update");
  expect(sql).toContain("financial_snapshots_reject_delete");
  expect(sql).toContain("financial_ledger_reject_update");
  expect(sql).toContain("financial_ledger_reject_delete");
});

test("finance tables are protected from anonymous and authenticated browser clients", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(MIGRATION, "utf8");

  for (const table of ["stripe_events", "financial_snapshots", "financial_ledger_entries"]) {
    expect(sql).toContain(`alter table public.${table} enable row level security`);
    expect(sql).toContain(`revoke all on public.${table} from anon, authenticated`);
  }
});

const PARTNERS_MIGRATION = new URL(
  "../supabase/migrations/202607280001_finance_partners.sql",
  import.meta.url,
);

test("slice 3 migration adds the partner model additively", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(PARTNERS_MIGRATION, "utf8");

  expect(sql).toContain("create table if not exists public.finance_partners");
  expect(sql).toContain("create table if not exists public.finance_partner_mappings");
  // Commission is validated as basis points in [0, 10000].
  expect(sql).toContain("default_commission_bps >= 0 and default_commission_bps <= 10000");
  // partner_code is stable/unique.
  expect(sql).toContain("partner_code text not null unique");
  // Deterministic precedence via priority.
  expect(sql).toContain("priority integer not null default 100");
  // Additive FK from the existing (Slice 2) snapshot column.
  expect(sql).toContain("financial_snapshots_partner_id_fkey");
  // The 20% rule is seeded, not hard-coded.
  expect(sql).toContain("'residentas-default'");
});

test("slice 3 partner tables are service-role only (no public writes)", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(PARTNERS_MIGRATION, "utf8");

  for (const table of ["finance_partners", "finance_partner_mappings"]) {
    expect(sql).toContain(`alter table public.${table} enable row level security`);
    expect(sql).toContain(`alter table public.${table} force row level security`);
    expect(sql).toContain(`revoke all on public.${table} from anon, authenticated`);
  }
});

const PAYABLES_MIGRATION = new URL(
  "../supabase/migrations/202607280002_partner_payables.sql",
  import.meta.url,
);

test("slice 4 migration adds payables and an append-only eligibility history", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(PAYABLES_MIGRATION, "utf8");

  expect(sql).toContain("create table if not exists public.partner_payables");
  expect(sql).toContain("create table if not exists public.payable_status_events");
  // All six eligibility statuses.
  for (const status of ["pending", "eligible", "blocked", "cancelled", "partially_settled", "settled"]) {
    expect(sql).toContain(status);
  }
  // Idempotent creation basis + settlement bookkeeping.
  expect(sql).toContain("partner_payables_snapshot_partner_unique unique (financial_snapshot_id, partner_id)");
  expect(sql).toContain("outstanding_amount_minor = payable_amount_minor - settled_amount_minor");
  // Append-only status history (reuses the Slice 2 guard).
  expect(sql).toContain("payable_status_events_reject_update");
  expect(sql).toContain("payable_status_events_reject_delete");
  expect(sql).toContain("reject_finance_history_mutation");
  // Idempotent write RPCs.
  expect(sql).toContain("function public.create_partner_payable");
  expect(sql).toContain("function public.apply_payable_eligibility");
});

test("slice 4 payable tables are service-role only (no public writes)", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(PAYABLES_MIGRATION, "utf8");

  for (const table of ["partner_payables", "payable_status_events"]) {
    expect(sql).toContain(`alter table public.${table} enable row level security`);
    expect(sql).toContain(`alter table public.${table} force row level security`);
    expect(sql).toContain(`revoke all on public.${table} from anon, authenticated`);
  }
});

const BATCHES_MIGRATION = new URL(
  "../supabase/migrations/202607280003_transfer_batches.sql",
  import.meta.url,
);

test("slice 5 migration adds batches, items, and append-only settlement history", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(BATCHES_MIGRATION, "utf8");

  expect(sql).toContain("create table if not exists public.transfer_batches");
  expect(sql).toContain("create table if not exists public.transfer_batch_items");
  expect(sql).toContain("create table if not exists public.settlement_ledger_events");
  for (const status of ["draft", "approved", "submitted", "completed", "failed", "cancelled"]) {
    expect(sql).toContain(status);
  }
  // A payable can be in at most one active (non-released) batch.
  expect(sql).toContain("transfer_batch_items_active_payable_unique");
  expect(sql).toContain("(payable_id) where not released");
  // Idempotent creation + lifecycle RPCs.
  expect(sql).toContain("function public.create_transfer_batch");
  expect(sql).toContain("function public.record_batch_transition");
  // Settlement math: partial vs full, never exceeding the payable.
  expect(sql).toContain("settlement exceeds payable");
  expect(sql).toContain("'settled' else 'partially_settled'");
  // Append-only settlement history (reuses the Slice 2 guard).
  expect(sql).toContain("settlement_ledger_reject_update");
  expect(sql).toContain("settlement_ledger_reject_delete");
  expect(sql).toContain("reject_finance_history_mutation");
});

test("slice 5 transfer tables are service-role only (no public writes)", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(BATCHES_MIGRATION, "utf8");

  for (const table of ["transfer_batches", "transfer_batch_items", "settlement_ledger_events"]) {
    expect(sql).toContain(`alter table public.${table} enable row level security`);
    expect(sql).toContain(`alter table public.${table} force row level security`);
    expect(sql).toContain(`revoke all on public.${table} from anon, authenticated`);
  }
});

const REFUNDS_MIGRATION = new URL("../supabase/migrations/202607280004_refunds.sql", import.meta.url);

test("slice 6 migration adds refunds, adjustments and reversals", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(REFUNDS_MIGRATION, "utf8");

  expect(sql).toContain("create table if not exists public.finance_refunds");
  expect(sql).toContain("create table if not exists public.partner_balance_adjustments");
  expect(sql).toContain("create table if not exists public.transfer_reversals");
  // Refund dedup + the five adjustment types.
  expect(sql).toContain("stripe_refund_id text unique");
  for (const t of ["REFUND_ADJUSTMENT", "TRANSFER_REVERSAL", "PARTNER_DEBIT", "PARTNER_CREDIT", "MANUAL_CORRECTION"]) {
    expect(sql).toContain(t);
  }
  // Reversal availability is explicit; unavailable → negative balance.
  expect(sql).toContain("'recorded'");
  expect(sql).toContain("'unavailable'");
  // Append-only adjustments/reversals.
  expect(sql).toContain("partner_balance_adjustments_reject_update");
  expect(sql).toContain("transfer_reversals_reject_delete");
  // Idempotent refund RPC.
  expect(sql).toContain("function public.record_finance_refund");
});

test("slice 6 refund processing never mutates the snapshot or existing ledger", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(REFUNDS_MIGRATION, "utf8");

  // The refund migration only INSERTs into finance/ledger tables; it must never
  // UPDATE or DELETE the immutable snapshot or existing ledger rows.
  expect(sql).not.toMatch(/update\s+public\.financial_snapshots/i);
  expect(sql).not.toMatch(/update\s+public\.financial_ledger_entries/i);
  expect(sql).not.toMatch(/delete\s+from\s+public\.financial_/i);
});

test("slice 6 refund tables are service-role only (no public writes)", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(REFUNDS_MIGRATION, "utf8");

  for (const table of ["finance_refunds", "partner_balance_adjustments", "transfer_reversals"]) {
    expect(sql).toContain(`alter table public.${table} enable row level security`);
    expect(sql).toContain(`alter table public.${table} force row level security`);
    expect(sql).toContain(`revoke all on public.${table} from anon, authenticated`);
  }
});

const INVOICE_MIGRATION = new URL("../supabase/migrations/202607280005_invoice_events.sql", import.meta.url);

test("slice 7 migration adds the invoice_events queue", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(INVOICE_MIGRATION, "utf8");

  expect(sql).toContain("create table if not exists public.invoice_events");
  for (const t of ["GUEST_INVOICE_REQUIRED", "GUEST_CREDIT_NOTE_REQUIRED", "PARTNER_COMMISSION_INVOICE_REQUIRED"]) {
    expect(sql).toContain(t);
  }
  for (const s of ["pending", "processing", "completed", "failed", "permanent_failed", "blocked", "ignored"]) {
    expect(sql).toContain(s);
  }
  expect(sql).toContain("idempotency_key text not null unique");
  expect(sql).toContain("retry_count integer not null default 0");
  expect(sql).toContain("next_attempt_at timestamptz not null default now()");
  expect(sql).toContain("external_customer_id");
  expect(sql).toContain("external_document_id");
  expect(sql).toContain("external_document_number");
  expect(sql).toContain("external_document_url");
  expect(sql).toContain("external_pdf_url");
  expect(sql).toContain("invoice_events_next_attempt_idx");
  expect(sql).toContain("function public.create_invoice_event");
});

test("slice 7 invoice_events table is service-role only (no public writes)", async () => {
  const { readFile } = await import("node:fs/promises");
  const sql = await readFile(INVOICE_MIGRATION, "utf8");

  expect(sql).toContain("alter table public.invoice_events enable row level security");
  expect(sql).toContain("alter table public.invoice_events force row level security");
  expect(sql).toContain("revoke all on public.invoice_events from anon, authenticated");
});

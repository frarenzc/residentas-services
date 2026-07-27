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


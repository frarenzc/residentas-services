-- Phase 5.1 finance — ROLLBACK / UNDO script.
--
-- Cleanly removes every object created by the finance migrations
-- (202607270001 … 202607280005), in reverse dependency order. Idempotent
-- (`if exists`). It ONLY drops finance objects — it never touches the
-- operational `bookings` / `booking_events` tables or their data. The FKs that
-- point FROM finance tables TO bookings are removed when those finance tables
-- are dropped; `bookings` itself is untouched.
--
-- Use as the safety net for the additive apply: if anything looks wrong after
-- applying, run this to return `public` to exactly { bookings, booking_events }.

begin;

-- ── Slice 7 (202607280005_invoice_events) ─────────────────────────────────
drop function if exists public.create_invoice_event(jsonb);
drop table if exists public.invoice_events cascade;

-- ── Slice 6 (202607280004_refunds) ────────────────────────────────────────
drop function if exists public.record_finance_refund(jsonb, jsonb, jsonb, jsonb);
drop table if exists public.transfer_reversals cascade;
drop table if exists public.partner_balance_adjustments cascade;
drop table if exists public.finance_refunds cascade;

-- ── Slice 5 (202607280003_transfer_batches) ───────────────────────────────
drop function if exists public.record_batch_transition(uuid, text, text, timestamptz);
drop function if exists public.create_transfer_batch(jsonb, jsonb);
drop function if exists public.set_transfer_batch_updated_at();
drop table if exists public.settlement_ledger_events cascade;
drop table if exists public.transfer_batch_items cascade;
drop table if exists public.transfer_batches cascade;

-- ── Slice 4 (202607280002_partner_payables) ───────────────────────────────
drop function if exists public.apply_payable_eligibility(uuid, text, timestamptz, text, jsonb);
drop function if exists public.create_partner_payable(jsonb, jsonb);
drop function if exists public.set_partner_payable_updated_at();
drop table if exists public.payable_status_events cascade;
drop table if exists public.partner_payables cascade;

-- ── Slice 3 (202607280001_finance_partners) ───────────────────────────────
alter table if exists public.financial_snapshots drop constraint if exists financial_snapshots_partner_id_fkey;
drop function if exists public.set_finance_partner_updated_at();
drop table if exists public.finance_partner_mappings cascade;
drop table if exists public.finance_partners cascade;

-- ── Slice 2 (202607270001_finance_foundation) ─────────────────────────────
drop function if exists public.record_initial_finance_records(jsonb, jsonb);
drop table if exists public.financial_ledger_entries cascade;
drop table if exists public.financial_snapshots cascade;
drop table if exists public.stripe_events cascade;
-- Drop the shared append-only guard LAST (later triggers depend on it; cascade
-- removes any remaining references).
drop function if exists public.reject_finance_history_mutation() cascade;

commit;

-- Verify afterwards:
--   select table_name from information_schema.tables
--   where table_schema = 'public' order by table_name;
-- Expected: booking_events, bookings (only).

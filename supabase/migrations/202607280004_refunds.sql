-- Phase 5.1 Slice 6: refunds, reversals, and negative balances.
-- Additive only. Refund accounting NEVER alters the original financial snapshot
-- or existing ledger entries and never overwrites a payable — every effect is a
-- NEW append-only record (corrections as new entries). Transfer reversals are
-- NOT automatic; when a reversal is unavailable the amount is recovered from
-- future partner payouts via a negative balance.

create extension if not exists pgcrypto;

-- A. finance_refunds ---------------------------------------------------------
create table if not exists public.finance_refunds (
  id uuid primary key default gen_random_uuid(),
  booking_ref text references public.bookings(ref),
  financial_snapshot_id uuid not null references public.financial_snapshots(id),
  partner_id uuid references public.finance_partners(id),
  stripe_refund_id text unique,
  stripe_charge_id text,
  amount_minor bigint not null,
  currency text not null,
  status text not null,
  reason text,
  source_event_id text,
  created_at timestamptz not null default now(),
  processed_at timestamptz,
  constraint finance_refunds_amount_positive check (amount_minor > 0),
  constraint finance_refunds_currency_format check (currency = upper(currency) and currency ~ '^[A-Z]{3}$')
);

create index if not exists finance_refunds_snapshot_idx on public.finance_refunds (financial_snapshot_id);
create index if not exists finance_refunds_charge_idx on public.finance_refunds (stripe_charge_id) where stripe_charge_id is not null;

-- B. partner_balance_adjustments --------------------------------------------
-- Append-only. Represents refund reductions, reversals, negative balances, and
-- manual corrections without ever overwriting a payable. A partner's NET
-- position = sum(payable outstanding) + sum(credits) - sum(debits).
create table if not exists public.partner_balance_adjustments (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null references public.finance_partners(id),
  financial_snapshot_id uuid references public.financial_snapshots(id),
  refund_id uuid references public.finance_refunds(id),
  adjustment_type text not null,
  direction text not null,
  amount_minor bigint not null,
  currency text not null,
  reason text,
  metadata jsonb,
  idempotency_key text not null unique,
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint partner_balance_adjustment_type_check check (
    adjustment_type in ('REFUND_ADJUSTMENT', 'TRANSFER_REVERSAL', 'PARTNER_DEBIT', 'PARTNER_CREDIT', 'MANUAL_CORRECTION')
  ),
  constraint partner_balance_adjustment_direction_check check (direction in ('credit', 'debit')),
  constraint partner_balance_adjustment_amount_non_negative check (amount_minor >= 0),
  constraint partner_balance_adjustment_currency_format check (currency = upper(currency) and currency ~ '^[A-Z]{3}$')
);

create index if not exists partner_balance_adjustments_partner_idx on public.partner_balance_adjustments (partner_id);
create index if not exists partner_balance_adjustments_refund_idx on public.partner_balance_adjustments (refund_id);

-- C. transfer_reversals ------------------------------------------------------
-- Records a reversal where supported. `status` = 'recorded' when a reversal was
-- (manually) performed and referenced; 'unavailable' when reversal is not
-- possible and the amount was pushed to a negative balance instead.
create table if not exists public.transfer_reversals (
  id uuid primary key default gen_random_uuid(),
  refund_id uuid references public.finance_refunds(id),
  financial_snapshot_id uuid references public.financial_snapshots(id),
  partner_id uuid references public.finance_partners(id),
  batch_id uuid references public.transfer_batches(id),
  amount_minor bigint not null,
  currency text not null,
  status text not null,
  external_reference text,
  reason text,
  idempotency_key text not null unique,
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint transfer_reversals_status_check check (status in ('recorded', 'unavailable')),
  constraint transfer_reversals_amount_positive check (amount_minor > 0)
);

create index if not exists transfer_reversals_refund_idx on public.transfer_reversals (refund_id);

-- Refund/adjustment/reversal history is append-only (reuses the Slice 2 guard).
drop trigger if exists partner_balance_adjustments_reject_update on public.partner_balance_adjustments;
create trigger partner_balance_adjustments_reject_update
  before update on public.partner_balance_adjustments
  for each row execute function public.reject_finance_history_mutation();

drop trigger if exists partner_balance_adjustments_reject_delete on public.partner_balance_adjustments;
create trigger partner_balance_adjustments_reject_delete
  before delete on public.partner_balance_adjustments
  for each row execute function public.reject_finance_history_mutation();

drop trigger if exists transfer_reversals_reject_update on public.transfer_reversals;
create trigger transfer_reversals_reject_update
  before update on public.transfer_reversals
  for each row execute function public.reject_finance_history_mutation();

drop trigger if exists transfer_reversals_reject_delete on public.transfer_reversals;
create trigger transfer_reversals_reject_delete
  before delete on public.transfer_reversals
  for each row execute function public.reject_finance_history_mutation();

-- Idempotent refund processing. Creates the refund record and its append-only
-- effects atomically. Re-processing the same stripe_refund_id is a no-op.
-- NEVER updates financial_snapshots or existing financial_ledger_entries.
create or replace function public.record_finance_refund(
  p_refund jsonb,
  p_ledger_entries jsonb,
  p_adjustments jsonb,
  p_reversal jsonb
)
returns table(refund_id uuid, refund_created boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_refund_id uuid;
  v_created boolean := false;
  v_entry jsonb;
begin
  insert into public.finance_refunds (
    booking_ref, financial_snapshot_id, partner_id, stripe_refund_id, stripe_charge_id,
    amount_minor, currency, status, reason, source_event_id, processed_at
  )
  values (
    nullif(p_refund->>'booking_ref', ''),
    (p_refund->>'financial_snapshot_id')::uuid,
    nullif(p_refund->>'partner_id', '')::uuid,
    nullif(p_refund->>'stripe_refund_id', ''),
    nullif(p_refund->>'stripe_charge_id', ''),
    (p_refund->>'amount_minor')::bigint,
    upper(p_refund->>'currency'),
    p_refund->>'status',
    nullif(p_refund->>'reason', ''),
    nullif(p_refund->>'source_event_id', ''),
    now()
  )
  on conflict (stripe_refund_id) do nothing
  returning id into v_refund_id;

  if v_refund_id is not null then
    v_created := true;
  else
    select id into v_refund_id from public.finance_refunds
      where stripe_refund_id = p_refund->>'stripe_refund_id';
  end if;

  -- Idempotent replay: refund already recorded, do nothing further.
  if not v_created then
    return query select v_refund_id, false;
    return;
  end if;

  -- Append new ledger entries (never overwrite existing rows).
  for v_entry in select * from jsonb_array_elements(p_ledger_entries)
  loop
    insert into public.financial_ledger_entries (
      booking_ref, financial_snapshot_id, partner_id, event_type, direction,
      amount_minor, currency, stripe_account_key, stripe_object_id, source_event_id,
      idempotency_key, metadata, occurred_at
    )
    values (
      nullif(v_entry->>'booking_ref', ''),
      (v_entry->>'financial_snapshot_id')::uuid,
      nullif(v_entry->>'partner_id', '')::uuid,
      v_entry->>'event_type',
      v_entry->>'direction',
      (v_entry->>'amount_minor')::bigint,
      upper(v_entry->>'currency'),
      nullif(v_entry->>'stripe_account_key', ''),
      nullif(v_entry->>'stripe_object_id', ''),
      nullif(v_entry->>'source_event_id', ''),
      v_entry->>'idempotency_key',
      v_entry->'metadata',
      (v_entry->>'occurred_at')::timestamptz
    )
    on conflict (idempotency_key) do nothing;
  end loop;

  for v_entry in select * from jsonb_array_elements(p_adjustments)
  loop
    insert into public.partner_balance_adjustments (
      partner_id, financial_snapshot_id, refund_id, adjustment_type, direction,
      amount_minor, currency, reason, metadata, idempotency_key, occurred_at
    )
    values (
      (v_entry->>'partner_id')::uuid,
      nullif(v_entry->>'financial_snapshot_id', '')::uuid,
      v_refund_id,
      v_entry->>'adjustment_type',
      v_entry->>'direction',
      (v_entry->>'amount_minor')::bigint,
      upper(v_entry->>'currency'),
      nullif(v_entry->>'reason', ''),
      v_entry->'metadata',
      v_entry->>'idempotency_key',
      (v_entry->>'occurred_at')::timestamptz
    )
    on conflict (idempotency_key) do nothing;
  end loop;

  if p_reversal is not null and p_reversal <> 'null'::jsonb then
    insert into public.transfer_reversals (
      refund_id, financial_snapshot_id, partner_id, amount_minor, currency, status,
      external_reference, reason, idempotency_key, occurred_at
    )
    values (
      v_refund_id,
      nullif(p_reversal->>'financial_snapshot_id', '')::uuid,
      nullif(p_reversal->>'partner_id', '')::uuid,
      (p_reversal->>'amount_minor')::bigint,
      upper(p_reversal->>'currency'),
      p_reversal->>'status',
      nullif(p_reversal->>'external_reference', ''),
      nullif(p_reversal->>'reason', ''),
      p_reversal->>'idempotency_key',
      (p_reversal->>'occurred_at')::timestamptz
    )
    on conflict (idempotency_key) do nothing;
  end if;

  return query select v_refund_id, true;
end;
$$;

-- Security: no public access; service-role only.
alter table public.finance_refunds enable row level security;
alter table public.finance_refunds force row level security;
alter table public.partner_balance_adjustments enable row level security;
alter table public.partner_balance_adjustments force row level security;
alter table public.transfer_reversals enable row level security;
alter table public.transfer_reversals force row level security;

revoke all on public.finance_refunds from anon, authenticated;
revoke all on public.partner_balance_adjustments from anon, authenticated;
revoke all on public.transfer_reversals from anon, authenticated;
revoke execute on function public.record_finance_refund(jsonb, jsonb, jsonb, jsonb) from anon, authenticated;

grant select, insert, update on public.finance_refunds to service_role;
grant select, insert on public.partner_balance_adjustments to service_role;
grant select, insert on public.transfer_reversals to service_role;
grant execute on function public.record_finance_refund(jsonb, jsonb, jsonb, jsonb) to service_role;

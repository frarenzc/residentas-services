-- Phase 5.1 Slice 4: partner payables and the payout eligibility engine.
-- Additive only. No money is moved here; this records what is owed and when it
-- becomes eligible. Checkout, booking, and Stripe account routing are unchanged.
--
-- Schema note: the rest of the finance schema keys bookings by `booking_ref`
-- (bookings.ref is a TEXT primary key, not a uuid), so this table uses
-- `booking_ref text` rather than the spec's suggested `booking_id uuid`.

create extension if not exists pgcrypto;

-- A. partner_payables --------------------------------------------------------
-- Current-state record of an amount owed to a partner for one financial
-- snapshot. Mutable status (pending → eligible → settled), but every change is
-- mirrored into the append-only payable_status_events table.
create table if not exists public.partner_payables (
  id uuid primary key default gen_random_uuid(),
  booking_ref text references public.bookings(ref),
  financial_snapshot_id uuid not null references public.financial_snapshots(id),
  partner_id uuid not null references public.finance_partners(id),
  gross_amount_minor bigint not null,
  commission_amount_minor bigint not null,
  payable_amount_minor bigint not null,
  currency text not null,
  eligibility_status text not null default 'pending',
  eligible_at timestamptz,
  blocked_reason text,
  service_completed_at timestamptz,
  cancellation_deadline_at timestamptz,
  settled_amount_minor bigint not null default 0,
  outstanding_amount_minor bigint not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- One payable per (snapshot, partner): the basis of idempotent creation.
  constraint partner_payables_snapshot_partner_unique unique (financial_snapshot_id, partner_id),
  constraint partner_payables_status_check check (
    eligibility_status in ('pending', 'eligible', 'blocked', 'cancelled', 'partially_settled', 'settled')
  ),
  constraint partner_payables_currency_format check (currency = upper(currency) and currency ~ '^[A-Z]{3}$'),
  constraint partner_payables_amounts_non_negative check (
    gross_amount_minor >= 0
    and commission_amount_minor >= 0
    and payable_amount_minor >= 0
    and settled_amount_minor >= 0
    and outstanding_amount_minor >= 0
  ),
  constraint partner_payables_payable_equation check (
    payable_amount_minor = gross_amount_minor - commission_amount_minor
  ),
  constraint partner_payables_settlement_bounds check (
    settled_amount_minor <= payable_amount_minor
    and outstanding_amount_minor = payable_amount_minor - settled_amount_minor
  )
);

create index if not exists partner_payables_partner_idx on public.partner_payables (partner_id);
create index if not exists partner_payables_status_idx on public.partner_payables (eligibility_status);
create index if not exists partner_payables_snapshot_idx on public.partner_payables (financial_snapshot_id);
create index if not exists partner_payables_booking_ref_idx
  on public.partner_payables (booking_ref) where booking_ref is not null;

-- B. payable_status_events ---------------------------------------------------
-- Append-only history of eligibility decisions. Immutable (Slice 2 trigger).
create table if not exists public.payable_status_events (
  id uuid primary key default gen_random_uuid(),
  payable_id uuid not null references public.partner_payables(id),
  from_status text,
  to_status text not null,
  reason text,
  metadata jsonb,
  idempotency_key text not null unique,
  occurred_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists payable_status_events_payable_idx on public.payable_status_events (payable_id);
create index if not exists payable_status_events_occurred_idx on public.payable_status_events (occurred_at desc);

-- Keep updated_at fresh on the mutable payable record.
create or replace function public.set_partner_payable_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists partner_payables_set_updated_at on public.partner_payables;
create trigger partner_payables_set_updated_at
  before update on public.partner_payables
  for each row execute function public.set_partner_payable_updated_at();

-- Eligibility history is append-only (reuses the Slice 2 guard function).
drop trigger if exists payable_status_events_reject_update on public.payable_status_events;
create trigger payable_status_events_reject_update
  before update on public.payable_status_events
  for each row execute function public.reject_finance_history_mutation();

drop trigger if exists payable_status_events_reject_delete on public.payable_status_events;
create trigger payable_status_events_reject_delete
  before delete on public.payable_status_events
  for each row execute function public.reject_finance_history_mutation();

-- Idempotent payable creation + its initial status event, atomically.
create or replace function public.create_partner_payable(
  p_payable jsonb,
  p_event jsonb
)
returns table(payable_id uuid, payable_created boolean, event_created boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_payable_id uuid;
  v_payable_created boolean := false;
  v_event_created boolean := false;
  v_event_rows integer := 0;
begin
  insert into public.partner_payables (
    booking_ref,
    financial_snapshot_id,
    partner_id,
    gross_amount_minor,
    commission_amount_minor,
    payable_amount_minor,
    currency,
    eligibility_status,
    eligible_at,
    blocked_reason,
    service_completed_at,
    cancellation_deadline_at,
    settled_amount_minor,
    outstanding_amount_minor
  )
  values (
    nullif(p_payable->>'booking_ref', ''),
    (p_payable->>'financial_snapshot_id')::uuid,
    (p_payable->>'partner_id')::uuid,
    (p_payable->>'gross_amount_minor')::bigint,
    (p_payable->>'commission_amount_minor')::bigint,
    (p_payable->>'payable_amount_minor')::bigint,
    upper(p_payable->>'currency'),
    coalesce(p_payable->>'eligibility_status', 'pending'),
    nullif(p_payable->>'eligible_at', '')::timestamptz,
    nullif(p_payable->>'blocked_reason', ''),
    nullif(p_payable->>'service_completed_at', '')::timestamptz,
    nullif(p_payable->>'cancellation_deadline_at', '')::timestamptz,
    coalesce((p_payable->>'settled_amount_minor')::bigint, 0),
    (p_payable->>'outstanding_amount_minor')::bigint
  )
  on conflict (financial_snapshot_id, partner_id) do nothing
  returning id into v_payable_id;

  if v_payable_id is not null then
    v_payable_created := true;
  else
    select id into v_payable_id
    from public.partner_payables
    where financial_snapshot_id = (p_payable->>'financial_snapshot_id')::uuid
      and partner_id = (p_payable->>'partner_id')::uuid;
  end if;

  if v_payable_id is null then
    raise exception 'partner payable could not be created or resolved';
  end if;

  insert into public.payable_status_events (
    payable_id, from_status, to_status, reason, metadata, idempotency_key, occurred_at
  )
  values (
    v_payable_id,
    nullif(p_event->>'from_status', ''),
    p_event->>'to_status',
    nullif(p_event->>'reason', ''),
    p_event->'metadata',
    p_event->>'idempotency_key',
    (p_event->>'occurred_at')::timestamptz
  )
  on conflict (idempotency_key) do nothing;

  get diagnostics v_event_rows = row_count;
  v_event_created := v_event_rows > 0;

  return query select v_payable_id, v_payable_created, v_event_created;
end;
$$;

-- Apply an eligibility decision idempotently: no-op when the status is
-- unchanged; otherwise update the payable and append one status event.
create or replace function public.apply_payable_eligibility(
  p_payable_id uuid,
  p_to_status text,
  p_eligible_at timestamptz,
  p_blocked_reason text,
  p_event jsonb
)
returns table(applied boolean, event_created boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_current text;
  v_event_rows integer := 0;
begin
  select eligibility_status into v_current
  from public.partner_payables
  where id = p_payable_id
  for update;

  if v_current is null then
    raise exception 'partner payable % not found', p_payable_id;
  end if;

  if v_current = p_to_status then
    return query select false, false;
    return;
  end if;

  update public.partner_payables
  set eligibility_status = p_to_status,
      eligible_at = case when p_to_status = 'eligible' then coalesce(p_eligible_at, now()) else eligible_at end,
      blocked_reason = p_blocked_reason
  where id = p_payable_id;

  insert into public.payable_status_events (
    payable_id, from_status, to_status, reason, metadata, idempotency_key, occurred_at
  )
  values (
    p_payable_id,
    v_current,
    p_to_status,
    nullif(p_event->>'reason', ''),
    p_event->'metadata',
    p_event->>'idempotency_key',
    (p_event->>'occurred_at')::timestamptz
  )
  on conflict (idempotency_key) do nothing;

  get diagnostics v_event_rows = row_count;

  return query select true, v_event_rows > 0;
end;
$$;

-- Security: no public access; service-role only.
alter table public.partner_payables enable row level security;
alter table public.partner_payables force row level security;
alter table public.payable_status_events enable row level security;
alter table public.payable_status_events force row level security;

revoke all on public.partner_payables from anon, authenticated;
revoke all on public.payable_status_events from anon, authenticated;
revoke execute on function public.create_partner_payable(jsonb, jsonb) from anon, authenticated;
revoke execute on function public.apply_payable_eligibility(uuid, text, timestamptz, text, jsonb) from anon, authenticated;

grant select, insert, update on public.partner_payables to service_role;
grant select, insert on public.payable_status_events to service_role;
grant execute on function public.create_partner_payable(jsonb, jsonb) to service_role;
grant execute on function public.apply_payable_eligibility(uuid, text, timestamptz, text, jsonb) to service_role;

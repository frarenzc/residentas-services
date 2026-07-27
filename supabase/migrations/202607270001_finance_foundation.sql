-- Phase 5.1 Slice 2: financial snapshots and immutable ledger.
-- Additive only. Existing checkout, booking, and Stripe account routing remain
-- unchanged.

create extension if not exists pgcrypto;

create table if not exists public.stripe_events (
  id uuid primary key default gen_random_uuid(),
  stripe_event_id text not null unique,
  stripe_account_key text not null,
  event_type text not null,
  livemode boolean not null,
  api_version text,
  object_id text,
  payload jsonb,
  processing_status text not null,
  processing_error text,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  created_at timestamptz not null default now(),
  constraint stripe_events_account_event_unique unique (stripe_account_key, stripe_event_id),
  constraint stripe_events_processing_status_check check (
    processing_status in ('received', 'processing', 'processed', 'failed', 'ignored')
  )
);

create index if not exists stripe_events_event_type_idx on public.stripe_events (event_type);
create index if not exists stripe_events_processing_status_idx on public.stripe_events (processing_status);
create index if not exists stripe_events_received_at_idx on public.stripe_events (received_at desc);

create table if not exists public.financial_snapshots (
  id uuid primary key default gen_random_uuid(),
  booking_ref text not null references public.bookings(ref),
  snapshot_version integer not null default 1,
  stripe_account_key text not null,
  stripe_checkout_session_id text not null,
  stripe_payment_intent_id text,
  stripe_charge_id text,
  currency text not null,
  gross_amount_minor bigint not null,
  commission_rate_bps integer not null,
  commission_amount_minor bigint not null,
  partner_amount_minor bigint not null,
  service_type text,
  property_code text,
  partner_id uuid,
  payment_status text not null,
  paid_at timestamptz not null,
  is_test boolean not null default false,
  source_event_id text not null,
  metadata jsonb,
  created_at timestamptz not null default now(),
  constraint financial_snapshots_booking_version_unique unique (booking_ref, snapshot_version),
  constraint financial_snapshots_session_version_unique unique (
    stripe_account_key,
    stripe_checkout_session_id,
    snapshot_version
  ),
  constraint financial_snapshots_amounts_non_negative check (
    gross_amount_minor >= 0
    and commission_amount_minor >= 0
    and partner_amount_minor >= 0
  ),
  constraint financial_snapshots_accounting_equation check (
    gross_amount_minor = commission_amount_minor + partner_amount_minor
  ),
  constraint financial_snapshots_currency_format check (currency = upper(currency) and currency ~ '^[A-Z]{3}$'),
  constraint financial_snapshots_commission_rate_check check (
    commission_rate_bps >= 0 and commission_rate_bps <= 10000
  )
);

create index if not exists financial_snapshots_booking_ref_idx on public.financial_snapshots (booking_ref);
create index if not exists financial_snapshots_payment_intent_idx
  on public.financial_snapshots (stripe_payment_intent_id)
  where stripe_payment_intent_id is not null;
create index if not exists financial_snapshots_created_at_idx on public.financial_snapshots (created_at desc);

create table if not exists public.financial_ledger_entries (
  id uuid primary key default gen_random_uuid(),
  booking_ref text references public.bookings(ref),
  financial_snapshot_id uuid references public.financial_snapshots(id),
  partner_id uuid,
  event_type text not null,
  direction text not null,
  amount_minor bigint not null,
  currency text not null,
  stripe_account_key text,
  stripe_object_id text,
  source_event_id text,
  idempotency_key text not null unique,
  metadata jsonb,
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint financial_ledger_event_type_check check (
    event_type in (
      'PAYMENT_CONFIRMED',
      'COMMISSION_RECOGNIZED',
      'PARTNER_PAYABLE_CREATED',
      'PARTNER_PAYABLE_ELIGIBLE',
      'PARTNER_TRANSFER_CREATED',
      'PARTNER_TRANSFER_PAID',
      'PARTNER_TRANSFER_FAILED',
      'REFUND_CREATED',
      'PARTNER_TRANSFER_REVERSED',
      'PARTNER_NEGATIVE_BALANCE_CREATED',
      'PARTNER_NEGATIVE_BALANCE_APPLIED',
      'MANUAL_ADJUSTMENT'
    )
  ),
  constraint financial_ledger_direction_check check (direction in ('credit', 'debit', 'memo')),
  constraint financial_ledger_amount_non_negative check (amount_minor >= 0),
  constraint financial_ledger_currency_format check (currency = upper(currency) and currency ~ '^[A-Z]{3}$')
);

create index if not exists financial_ledger_booking_ref_idx on public.financial_ledger_entries (booking_ref);
create index if not exists financial_ledger_snapshot_idx on public.financial_ledger_entries (financial_snapshot_id);
create index if not exists financial_ledger_event_type_idx on public.financial_ledger_entries (event_type);
create index if not exists financial_ledger_occurred_at_idx on public.financial_ledger_entries (occurred_at desc);
create index if not exists financial_ledger_partner_idx
  on public.financial_ledger_entries (partner_id)
  where partner_id is not null;

create or replace function public.reject_finance_history_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception 'financial history is append-only: % on %.% is not allowed', tg_op, tg_table_schema, tg_table_name
    using errcode = '55000';
end;
$$;

drop trigger if exists financial_snapshots_reject_update on public.financial_snapshots;
create trigger financial_snapshots_reject_update
  before update on public.financial_snapshots
  for each row execute function public.reject_finance_history_mutation();

drop trigger if exists financial_snapshots_reject_delete on public.financial_snapshots;
create trigger financial_snapshots_reject_delete
  before delete on public.financial_snapshots
  for each row execute function public.reject_finance_history_mutation();

drop trigger if exists financial_ledger_reject_update on public.financial_ledger_entries;
create trigger financial_ledger_reject_update
  before update on public.financial_ledger_entries
  for each row execute function public.reject_finance_history_mutation();

drop trigger if exists financial_ledger_reject_delete on public.financial_ledger_entries;
create trigger financial_ledger_reject_delete
  before delete on public.financial_ledger_entries
  for each row execute function public.reject_finance_history_mutation();

create or replace function public.record_initial_finance_records(
  p_snapshot jsonb,
  p_ledger_entries jsonb
)
returns table(snapshot_id uuid, snapshot_created boolean, ledger_entries_created integer)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_snapshot_id uuid;
  v_snapshot_created boolean := false;
  v_ledger_entry jsonb;
  v_inserted integer := 0;
  v_total_inserted integer := 0;
begin
  insert into public.financial_snapshots (
    booking_ref,
    snapshot_version,
    stripe_account_key,
    stripe_checkout_session_id,
    stripe_payment_intent_id,
    stripe_charge_id,
    currency,
    gross_amount_minor,
    commission_rate_bps,
    commission_amount_minor,
    partner_amount_minor,
    service_type,
    property_code,
    partner_id,
    payment_status,
    paid_at,
    is_test,
    source_event_id,
    metadata
  )
  values (
    p_snapshot->>'booking_ref',
    coalesce((p_snapshot->>'snapshot_version')::integer, 1),
    p_snapshot->>'stripe_account_key',
    p_snapshot->>'stripe_checkout_session_id',
    nullif(p_snapshot->>'stripe_payment_intent_id', ''),
    nullif(p_snapshot->>'stripe_charge_id', ''),
    upper(p_snapshot->>'currency'),
    (p_snapshot->>'gross_amount_minor')::bigint,
    (p_snapshot->>'commission_rate_bps')::integer,
    (p_snapshot->>'commission_amount_minor')::bigint,
    (p_snapshot->>'partner_amount_minor')::bigint,
    nullif(p_snapshot->>'service_type', ''),
    nullif(p_snapshot->>'property_code', ''),
    nullif(p_snapshot->>'partner_id', '')::uuid,
    p_snapshot->>'payment_status',
    (p_snapshot->>'paid_at')::timestamptz,
    coalesce((p_snapshot->>'is_test')::boolean, false),
    p_snapshot->>'source_event_id',
    p_snapshot->'metadata'
  )
  on conflict (booking_ref, snapshot_version) do nothing
  returning id into v_snapshot_id;

  if v_snapshot_id is not null then
    v_snapshot_created := true;
  else
    select id into v_snapshot_id
    from public.financial_snapshots
    where booking_ref = p_snapshot->>'booking_ref'
      and snapshot_version = coalesce((p_snapshot->>'snapshot_version')::integer, 1);
  end if;

  if v_snapshot_id is null then
    raise exception 'financial snapshot could not be created or resolved';
  end if;

  for v_ledger_entry in select * from jsonb_array_elements(p_ledger_entries)
  loop
    insert into public.financial_ledger_entries (
      booking_ref,
      financial_snapshot_id,
      partner_id,
      event_type,
      direction,
      amount_minor,
      currency,
      stripe_account_key,
      stripe_object_id,
      source_event_id,
      idempotency_key,
      metadata,
      occurred_at
    )
    values (
      nullif(v_ledger_entry->>'booking_ref', ''),
      v_snapshot_id,
      nullif(v_ledger_entry->>'partner_id', '')::uuid,
      v_ledger_entry->>'event_type',
      v_ledger_entry->>'direction',
      (v_ledger_entry->>'amount_minor')::bigint,
      upper(v_ledger_entry->>'currency'),
      nullif(v_ledger_entry->>'stripe_account_key', ''),
      nullif(v_ledger_entry->>'stripe_object_id', ''),
      nullif(v_ledger_entry->>'source_event_id', ''),
      v_ledger_entry->>'idempotency_key',
      v_ledger_entry->'metadata',
      (v_ledger_entry->>'occurred_at')::timestamptz
    )
    on conflict (idempotency_key) do nothing;

    get diagnostics v_inserted = row_count;
    v_total_inserted := v_total_inserted + v_inserted;
  end loop;

  return query select v_snapshot_id, v_snapshot_created, v_total_inserted;
end;
$$;

alter table public.stripe_events enable row level security;
alter table public.stripe_events force row level security;
alter table public.financial_snapshots enable row level security;
alter table public.financial_snapshots force row level security;
alter table public.financial_ledger_entries enable row level security;
alter table public.financial_ledger_entries force row level security;

revoke all on public.stripe_events from anon, authenticated;
revoke all on public.financial_snapshots from anon, authenticated;
revoke all on public.financial_ledger_entries from anon, authenticated;
revoke execute on function public.record_initial_finance_records(jsonb, jsonb) from anon, authenticated;

grant select, insert, update on public.stripe_events to service_role;
grant select, insert on public.financial_snapshots to service_role;
grant select, insert on public.financial_ledger_entries to service_role;
grant execute on function public.record_initial_finance_records(jsonb, jsonb) to service_role;


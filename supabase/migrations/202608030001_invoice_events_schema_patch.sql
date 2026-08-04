-- Production schema patch for the InvoiceExpress queue.
--
-- Some environments already created invoice_events with the early queue shape.
-- CREATE TABLE IF NOT EXISTS in 202607280005_invoice_events.sql does not add
-- columns to an existing table, so this patch brings the table up to the worker
-- contract without recreating or deleting existing queue rows.

create extension if not exists pgcrypto;

alter table public.invoice_events
  add column if not exists financial_snapshot_id uuid,
  add column if not exists partner_id uuid,
  add column if not exists refund_id uuid,
  add column if not exists retry_count integer not null default 0,
  add column if not exists max_retries integer not null default 5,
  add column if not exists next_attempt_at timestamptz not null default now(),
  add column if not exists last_attempt_at timestamptz,
  add column if not exists locked_at timestamptz,
  add column if not exists external_customer_id text,
  add column if not exists external_document_id text,
  add column if not exists external_document_number text,
  add column if not exists external_document_status text,
  add column if not exists external_document_url text,
  add column if not exists external_pdf_url text,
  add column if not exists request_payload jsonb,
  add column if not exists response_payload jsonb,
  add column if not exists payload jsonb,
  add column if not exists error text,
  add column if not exists processed_at timestamptz;

do $$
begin
  if to_regclass('public.financial_snapshots') is not null
     and not exists (
       select 1
       from pg_constraint
       where conrelid = 'public.invoice_events'::regclass
         and conname = 'invoice_events_financial_snapshot_id_fkey'
     ) then
    alter table public.invoice_events
      add constraint invoice_events_financial_snapshot_id_fkey
      foreign key (financial_snapshot_id) references public.financial_snapshots(id);
  end if;

  if to_regclass('public.finance_partners') is not null
     and not exists (
       select 1
       from pg_constraint
       where conrelid = 'public.invoice_events'::regclass
         and conname = 'invoice_events_partner_id_fkey'
     ) then
    alter table public.invoice_events
      add constraint invoice_events_partner_id_fkey
      foreign key (partner_id) references public.finance_partners(id);
  end if;

  if to_regclass('public.finance_refunds') is not null
     and not exists (
       select 1
       from pg_constraint
       where conrelid = 'public.invoice_events'::regclass
         and conname = 'invoice_events_refund_id_fkey'
     ) then
    alter table public.invoice_events
      add constraint invoice_events_refund_id_fkey
      foreign key (refund_id) references public.finance_refunds(id);
  end if;

  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.invoice_events'::regclass
      and conname = 'invoice_events_retry_count_check'
  ) then
    alter table public.invoice_events
      add constraint invoice_events_retry_count_check check (retry_count >= 0);
  end if;

  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.invoice_events'::regclass
      and conname = 'invoice_events_max_retries_check'
  ) then
    alter table public.invoice_events
      add constraint invoice_events_max_retries_check check (max_retries >= 0);
  end if;
end;
$$;

alter table public.invoice_events drop constraint if exists invoice_events_type_check;
alter table public.invoice_events
  add constraint invoice_events_type_check check (
    event_type in (
      'GUEST_INVOICE_REQUIRED',
      'GUEST_CREDIT_NOTE_REQUIRED',
      'PARTNER_COMMISSION_INVOICE_REQUIRED'
    )
  );

alter table public.invoice_events drop constraint if exists invoice_events_status_check;
alter table public.invoice_events
  add constraint invoice_events_status_check check (
    processing_status in (
      'pending',
      'processing',
      'completed',
      'failed',
      'permanent_failed',
      'blocked',
      'ignored'
    )
  );

create index if not exists invoice_events_status_idx on public.invoice_events (processing_status);
create index if not exists invoice_events_next_attempt_idx
  on public.invoice_events (next_attempt_at)
  where processing_status in ('pending', 'failed');
create index if not exists invoice_events_type_idx on public.invoice_events (event_type);
create index if not exists invoice_events_snapshot_idx on public.invoice_events (financial_snapshot_id);
create index if not exists invoice_events_refund_idx on public.invoice_events (refund_id);

create or replace function public.create_invoice_event(p_event jsonb)
returns table(event_id uuid, created boolean)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
  v_created boolean := false;
begin
  insert into public.invoice_events (
    event_type, booking_ref, financial_snapshot_id, partner_id, refund_id,
    idempotency_key, processing_status, payload
  )
  values (
    p_event->>'event_type',
    nullif(p_event->>'booking_ref', ''),
    nullif(p_event->>'financial_snapshot_id', '')::uuid,
    nullif(p_event->>'partner_id', '')::uuid,
    nullif(p_event->>'refund_id', '')::uuid,
    p_event->>'idempotency_key',
    'pending',
    p_event->'payload'
  )
  on conflict (idempotency_key) do nothing
  returning id into v_id;

  if v_id is not null then
    v_created := true;
  else
    select id into v_id
    from public.invoice_events
    where idempotency_key = p_event->>'idempotency_key';
  end if;

  return query select v_id, v_created;
end;
$$;

alter table public.invoice_events enable row level security;
alter table public.invoice_events force row level security;

revoke all on public.invoice_events from anon, authenticated;
revoke execute on function public.create_invoice_event(jsonb) from anon, authenticated;

grant select, insert, update on public.invoice_events to service_role;
grant execute on function public.create_invoice_event(jsonb) to service_role;

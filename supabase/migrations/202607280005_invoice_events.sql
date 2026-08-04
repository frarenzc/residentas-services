-- Phase 5.1 Slice 7: InvoiceExpress integration boundary.
-- Additive only. This records durable invoice EVENTS derived from finance
-- events; actual API submission is optional and feature-flagged. No VAT rate or
-- invoice series is assumed here — those are accountant-approved configuration.

create extension if not exists pgcrypto;

-- invoice_events: a durable, inspectable processing queue. Mutable status
-- (pending → processing → completed/failed/ignored); not immutable history, so
-- retries and external-reference storage are updates on the same row. Idempotent
-- creation via idempotency_key guarantees one event per finance fact.
create table if not exists public.invoice_events (
  id uuid primary key default gen_random_uuid(),
  event_type text not null,
  booking_ref text references public.bookings(ref),
  financial_snapshot_id uuid references public.financial_snapshots(id),
  partner_id uuid references public.finance_partners(id),
  refund_id uuid references public.finance_refunds(id),
  idempotency_key text not null unique,
  processing_status text not null default 'pending',
  retry_count integer not null default 0,
  max_retries integer not null default 5,
  next_attempt_at timestamptz not null default now(),
  last_attempt_at timestamptz,
  locked_at timestamptz,
  external_customer_id text,
  external_document_id text,
  external_document_number text,
  external_document_status text,
  external_document_url text,
  external_pdf_url text,
  request_payload jsonb,
  response_payload jsonb,
  payload jsonb,
  error text,
  created_at timestamptz not null default now(),
  processed_at timestamptz,
  constraint invoice_events_retry_count_check check (retry_count >= 0),
  constraint invoice_events_max_retries_check check (max_retries >= 0),
  constraint invoice_events_type_check check (
    event_type in (
      'GUEST_INVOICE_REQUIRED',
      'GUEST_CREDIT_NOTE_REQUIRED',
      'PARTNER_COMMISSION_INVOICE_REQUIRED'
    )
  ),
  constraint invoice_events_status_check check (
    processing_status in ('pending', 'processing', 'completed', 'failed', 'permanent_failed', 'blocked', 'ignored')
  )
);

create index if not exists invoice_events_status_idx on public.invoice_events (processing_status);
create index if not exists invoice_events_next_attempt_idx
  on public.invoice_events (next_attempt_at)
  where processing_status in ('pending', 'failed');
create index if not exists invoice_events_type_idx on public.invoice_events (event_type);
create index if not exists invoice_events_snapshot_idx on public.invoice_events (financial_snapshot_id);
create index if not exists invoice_events_refund_idx on public.invoice_events (refund_id);

-- Idempotent event creation. One durable event per finance fact.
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
    select id into v_id from public.invoice_events where idempotency_key = p_event->>'idempotency_key';
  end if;

  return query select v_id, v_created;
end;
$$;

-- Security: no public access; service-role only.
alter table public.invoice_events enable row level security;
alter table public.invoice_events force row level security;

revoke all on public.invoice_events from anon, authenticated;
revoke execute on function public.create_invoice_event(jsonb) from anon, authenticated;

grant select, insert, update on public.invoice_events to service_role;
grant execute on function public.create_invoice_event(jsonb) to service_role;

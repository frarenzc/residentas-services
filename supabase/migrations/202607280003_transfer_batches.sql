-- Phase 5.1 Slice 5: transfer batches and settlement.
-- Additive only. No money is moved automatically. Stripe Connect is NOT used;
-- the existing dual-account structure and checkout are unchanged. Actual payout
-- submission is a MANUAL boundary: an operator records an external transfer
-- reference. This slice records intent, approval, and settlement bookkeeping.

create extension if not exists pgcrypto;

-- A. transfer_batches --------------------------------------------------------
create table if not exists public.transfer_batches (
  id uuid primary key default gen_random_uuid(),
  batch_reference text not null unique,
  partner_id uuid not null references public.finance_partners(id),
  currency text not null,
  status text not null default 'draft',
  total_amount_minor bigint not null,
  item_count integer not null,
  scheduled_for timestamptz,
  submitted_at timestamptz,
  completed_at timestamptz,
  failed_at timestamptz,
  external_transfer_reference text,
  stripe_account_key text,
  idempotency_key text not null unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint transfer_batches_status_check check (
    status in ('draft', 'approved', 'submitted', 'completed', 'failed', 'cancelled')
  ),
  constraint transfer_batches_currency_format check (currency = upper(currency) and currency ~ '^[A-Z]{3}$'),
  constraint transfer_batches_total_positive check (total_amount_minor > 0),
  constraint transfer_batches_item_count_positive check (item_count > 0)
);

create index if not exists transfer_batches_partner_idx on public.transfer_batches (partner_id);
create index if not exists transfer_batches_status_idx on public.transfer_batches (status);

-- B. transfer_batch_items ----------------------------------------------------
-- Links an eligible payable to a batch. `released` returns a payable to the
-- pool when its batch fails or is cancelled. The partial unique index enforces
-- the core invariant: a payable can be in at most ONE active (non-released)
-- batch at a time.
create table if not exists public.transfer_batch_items (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references public.transfer_batches(id),
  payable_id uuid not null references public.partner_payables(id),
  settle_amount_minor bigint not null,
  currency text not null,
  released boolean not null default false,
  created_at timestamptz not null default now(),
  constraint transfer_batch_items_amount_positive check (settle_amount_minor > 0),
  constraint transfer_batch_items_batch_payable_unique unique (batch_id, payable_id)
);

create unique index if not exists transfer_batch_items_active_payable_unique
  on public.transfer_batch_items (payable_id) where not released;
create index if not exists transfer_batch_items_batch_idx on public.transfer_batch_items (batch_id);

-- C. settlement_ledger_events ------------------------------------------------
-- Append-only settlement/lifecycle history for batches and payable settlement.
create table if not exists public.settlement_ledger_events (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid references public.transfer_batches(id),
  payable_id uuid references public.partner_payables(id),
  event_type text not null,
  amount_minor bigint,
  currency text,
  external_reference text,
  reason text,
  metadata jsonb,
  idempotency_key text not null unique,
  occurred_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint settlement_ledger_event_type_check check (
    event_type in (
      'BATCH_CREATED',
      'BATCH_APPROVED',
      'BATCH_SUBMITTED',
      'BATCH_COMPLETED',
      'BATCH_FAILED',
      'BATCH_CANCELLED',
      'PAYABLE_SETTLED'
    )
  ),
  constraint settlement_ledger_amount_non_negative check (amount_minor is null or amount_minor >= 0)
);

create index if not exists settlement_ledger_batch_idx on public.settlement_ledger_events (batch_id);
create index if not exists settlement_ledger_payable_idx on public.settlement_ledger_events (payable_id);

-- updated_at maintenance for the mutable batch record.
create or replace function public.set_transfer_batch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists transfer_batches_set_updated_at on public.transfer_batches;
create trigger transfer_batches_set_updated_at
  before update on public.transfer_batches
  for each row execute function public.set_transfer_batch_updated_at();

-- Settlement history is append-only (reuses the Slice 2 guard).
drop trigger if exists settlement_ledger_reject_update on public.settlement_ledger_events;
create trigger settlement_ledger_reject_update
  before update on public.settlement_ledger_events
  for each row execute function public.reject_finance_history_mutation();

drop trigger if exists settlement_ledger_reject_delete on public.settlement_ledger_events;
create trigger settlement_ledger_reject_delete
  before delete on public.settlement_ledger_events
  for each row execute function public.reject_finance_history_mutation();

-- Idempotent draft batch creation with its items. Skips any payable already in
-- an active batch (partial unique index conflict → do nothing).
create or replace function public.create_transfer_batch(
  p_batch jsonb,
  p_items jsonb
)
returns table(batch_id uuid, batch_created boolean, items_added integer)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_batch_id uuid;
  v_batch_created boolean := false;
  v_item jsonb;
  v_rows integer := 0;
  v_added integer := 0;
begin
  insert into public.transfer_batches (
    batch_reference, partner_id, currency, status, total_amount_minor, item_count,
    scheduled_for, stripe_account_key, idempotency_key
  )
  values (
    p_batch->>'batch_reference',
    (p_batch->>'partner_id')::uuid,
    upper(p_batch->>'currency'),
    coalesce(p_batch->>'status', 'draft'),
    (p_batch->>'total_amount_minor')::bigint,
    (p_batch->>'item_count')::integer,
    nullif(p_batch->>'scheduled_for', '')::timestamptz,
    nullif(p_batch->>'stripe_account_key', ''),
    p_batch->>'idempotency_key'
  )
  on conflict (idempotency_key) do nothing
  returning id into v_batch_id;

  if v_batch_id is not null then
    v_batch_created := true;
  else
    select id into v_batch_id from public.transfer_batches
      where idempotency_key = p_batch->>'idempotency_key';
  end if;

  if v_batch_id is null then
    raise exception 'transfer batch could not be created or resolved';
  end if;

  if v_batch_created then
    for v_item in select * from jsonb_array_elements(p_items)
    loop
      insert into public.transfer_batch_items (batch_id, payable_id, settle_amount_minor, currency)
      values (
        v_batch_id,
        (v_item->>'payable_id')::uuid,
        (v_item->>'settle_amount_minor')::bigint,
        upper(v_item->>'currency')
      )
      on conflict (payable_id) where (not released) do nothing;

      get diagnostics v_rows = row_count;
      v_added := v_added + v_rows;
    end loop;

    insert into public.settlement_ledger_events (
      batch_id, event_type, amount_minor, currency, idempotency_key, occurred_at
    )
    values (
      v_batch_id, 'BATCH_CREATED', (p_batch->>'total_amount_minor')::bigint,
      upper(p_batch->>'currency'), 'settle:created:' || v_batch_id, now()
    )
    on conflict (idempotency_key) do nothing;
  end if;

  return query select v_batch_id, v_batch_created, v_added;
end;
$$;

-- Atomic, idempotent batch lifecycle transition. On 'completed' it applies
-- settlement to each item's payable; on 'failed'/'cancelled' it releases items.
create or replace function public.record_batch_transition(
  p_batch_id uuid,
  p_to_status text,
  p_external_reference text,
  p_occurred_at timestamptz
)
returns table(applied boolean, payables_settled integer)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_current text;
  v_settled integer := 0;
  v_item record;
  v_new_settled bigint;
  v_new_status text;
begin
  select status into v_current from public.transfer_batches where id = p_batch_id for update;
  if v_current is null then
    raise exception 'transfer batch % not found', p_batch_id;
  end if;

  if v_current = p_to_status then
    return query select false, 0;  -- idempotent no-op
    return;
  end if;

  -- Enforce the allowed lifecycle.
  if not (
    (v_current = 'draft'     and p_to_status in ('approved', 'cancelled')) or
    (v_current = 'approved'  and p_to_status in ('submitted', 'cancelled')) or
    (v_current = 'submitted' and p_to_status in ('completed', 'failed'))
  ) then
    raise exception 'illegal transfer batch transition % -> %', v_current, p_to_status;
  end if;

  update public.transfer_batches
  set status = p_to_status,
      external_transfer_reference = coalesce(nullif(p_external_reference, ''), external_transfer_reference),
      submitted_at = case when p_to_status = 'submitted' then coalesce(p_occurred_at, now()) else submitted_at end,
      completed_at = case when p_to_status = 'completed' then coalesce(p_occurred_at, now()) else completed_at end,
      failed_at    = case when p_to_status = 'failed'    then coalesce(p_occurred_at, now()) else failed_at end
  where id = p_batch_id;

  if p_to_status in ('failed', 'cancelled') then
    update public.transfer_batch_items set released = true where batch_id = p_batch_id and not released;
  end if;

  if p_to_status = 'completed' then
    for v_item in
      select i.payable_id, i.settle_amount_minor, i.currency, p.payable_amount_minor, p.settled_amount_minor
      from public.transfer_batch_items i
      join public.partner_payables p on p.id = i.payable_id
      where i.batch_id = p_batch_id and not i.released
    loop
      v_new_settled := v_item.settled_amount_minor + v_item.settle_amount_minor;
      if v_new_settled > v_item.payable_amount_minor then
        raise exception 'settlement exceeds payable for %', v_item.payable_id;
      end if;
      v_new_status := case when v_new_settled = v_item.payable_amount_minor then 'settled' else 'partially_settled' end;

      update public.partner_payables
      set settled_amount_minor = v_new_settled,
          outstanding_amount_minor = payable_amount_minor - v_new_settled,
          eligibility_status = v_new_status
      where id = v_item.payable_id;

      insert into public.settlement_ledger_events (
        batch_id, payable_id, event_type, amount_minor, currency, idempotency_key, occurred_at
      )
      values (
        p_batch_id, v_item.payable_id, 'PAYABLE_SETTLED', v_item.settle_amount_minor, v_item.currency,
        'settle:' || p_batch_id || ':' || v_item.payable_id, coalesce(p_occurred_at, now())
      )
      on conflict (idempotency_key) do nothing;

      v_settled := v_settled + 1;
    end loop;
  end if;

  insert into public.settlement_ledger_events (
    batch_id, event_type, external_reference, idempotency_key, occurred_at
  )
  values (
    p_batch_id,
    'BATCH_' || upper(p_to_status),
    nullif(p_external_reference, ''),
    'settle:transition:' || p_batch_id || ':' || p_to_status,
    coalesce(p_occurred_at, now())
  )
  on conflict (idempotency_key) do nothing;

  return query select true, v_settled;
end;
$$;

-- Security: no public access; service-role only.
alter table public.transfer_batches enable row level security;
alter table public.transfer_batches force row level security;
alter table public.transfer_batch_items enable row level security;
alter table public.transfer_batch_items force row level security;
alter table public.settlement_ledger_events enable row level security;
alter table public.settlement_ledger_events force row level security;

revoke all on public.transfer_batches from anon, authenticated;
revoke all on public.transfer_batch_items from anon, authenticated;
revoke all on public.settlement_ledger_events from anon, authenticated;
revoke execute on function public.create_transfer_batch(jsonb, jsonb) from anon, authenticated;
revoke execute on function public.record_batch_transition(uuid, text, text, timestamptz) from anon, authenticated;

grant select, insert, update on public.transfer_batches to service_role;
grant select, insert, update on public.transfer_batch_items to service_role;
grant select, insert on public.settlement_ledger_events to service_role;
grant execute on function public.create_transfer_batch(jsonb, jsonb) to service_role;
grant execute on function public.record_batch_transition(uuid, text, text, timestamptz) to service_role;

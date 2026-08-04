-- Phase 5.1 Slice 3: partner model and finance configuration.
-- Additive only. No changes to checkout, booking, or Stripe account routing.
--
-- Introduces a durable partner model so commission is read from configuration
-- rather than a hard-coded 20% assumption. The existing 20% rule is seeded here
-- as the DEFAULT partner configuration only; it is no longer hard-coded in the
-- application calculation services.

create extension if not exists pgcrypto;

-- A. finance_partners --------------------------------------------------------
-- Durable partner records. Commission is stored in integer basis points.
-- This table is mutable configuration (rates change over time); finance
-- SNAPSHOTS remain immutable (Slice 2 append-only triggers), so a later rate
-- change never rewrites historical snapshots.
create table if not exists public.finance_partners (
  id uuid primary key default gen_random_uuid(),
  partner_code text not null unique,
  legal_name text not null,
  display_name text,
  tax_id text,
  country_code text,
  active boolean not null default true,
  default_commission_bps integer not null,
  payout_method text,
  stripe_account_key text,
  future_stripe_connect_account_id text,
  invoiceexpress_customer_id text,
  metadata jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint finance_partners_commission_bps_check check (
    default_commission_bps >= 0 and default_commission_bps <= 10000
  )
);

create index if not exists finance_partners_active_idx
  on public.finance_partners (active) where active;

-- B. finance_partner_mappings ------------------------------------------------
-- Resolve a booking context (property_code / hotel / service_type /
-- stripe_account_key) to a finance partner. NULL columns act as wildcards.
-- `priority` gives deterministic precedence (LOWER number wins). Time-bounding
-- via valid_from/valid_until lets partner assignment change over time without
-- rewriting old snapshots.
create table if not exists public.finance_partner_mappings (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null references public.finance_partners(id),
  property_code text,
  hotel text,
  service_type text,
  stripe_account_key text,
  priority integer not null default 100,
  active boolean not null default true,
  valid_from timestamptz,
  valid_until timestamptz,
  metadata jsonb,
  created_at timestamptz not null default now(),
  constraint finance_partner_mappings_priority_non_negative check (priority >= 0)
);

create index if not exists finance_partner_mappings_partner_idx
  on public.finance_partner_mappings (partner_id);
create index if not exists finance_partner_mappings_lookup_idx
  on public.finance_partner_mappings (active, priority) where active;

-- Additive FK: financial_snapshots.partner_id already exists (Slice 2, nullable).
-- Existing rows carry NULL and remain valid; this only constrains future writes.
-- Guarded so the migration is safe to re-run.
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'financial_snapshots_partner_id_fkey'
  ) then
    alter table public.financial_snapshots
      add constraint financial_snapshots_partner_id_fkey
      foreign key (partner_id) references public.finance_partners(id);
  end if;
end;
$$;

-- Maintain updated_at on the mutable partner configuration table.
create or replace function public.set_finance_partner_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists finance_partners_set_updated_at on public.finance_partners;
create trigger finance_partners_set_updated_at
  before update on public.finance_partners
  for each row execute function public.set_finance_partner_updated_at();

-- Seed the existing 20% rule as the default partner + a catch-all mapping.
-- This preserves current behavior (every booking resolves to 2000 bps) while
-- removing the hard-coded rate from the application. Idempotent.
insert into public.finance_partners (
  partner_code, legal_name, display_name, default_commission_bps, active, metadata
)
values (
  'residentas-default',
  'Residentas (default partner)',
  'Residentas',
  2000,
  true,
  jsonb_build_object('seededBy', 'phase-5-1-slice-3', 'note', 'initial default commission configuration')
)
on conflict (partner_code) do nothing;

insert into public.finance_partner_mappings (partner_id, priority, active, metadata)
select p.id, 1000, true, jsonb_build_object('seededBy', 'phase-5-1-slice-3', 'catchAll', true)
from public.finance_partners p
where p.partner_code = 'residentas-default'
  and not exists (
    select 1 from public.finance_partner_mappings m
    where m.partner_id = p.id
      and m.property_code is null
      and m.hotel is null
      and m.service_type is null
      and m.stripe_account_key is null
  );

-- Security: no public access; service-role only.
alter table public.finance_partners enable row level security;
alter table public.finance_partners force row level security;
alter table public.finance_partner_mappings enable row level security;
alter table public.finance_partner_mappings force row level security;

revoke all on public.finance_partners from anon, authenticated;
revoke all on public.finance_partner_mappings from anon, authenticated;

grant select, insert, update on public.finance_partners to service_role;
grant select, insert, update, delete on public.finance_partner_mappings to service_role;

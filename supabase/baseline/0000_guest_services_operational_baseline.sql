-- Residentas Services operational schema baseline
-- Captured: 2026-07-27
--
-- Provenance:
-- - Supabase PostgREST OpenAPI metadata for project fmpyjgbhteiruxeeapft.
-- - Existing application read/write paths for public.bookings and
--   public.booking_events.
--
-- Important limitation:
-- The available application credentials do not expose a full schema dump
-- facility (no public.exec_sql RPC and no direct pg_dump connection string).
-- This file records the relevant Phase 4 operational schema known to the app
-- before additive Phase 5 finance migrations. Reconcile it with a full
-- Supabase CLI/Postgres dump before any destructive schema operation.
--
-- This baseline is intentionally non-destructive.

create extension if not exists pgcrypto;

create table if not exists public.bookings (
  ref text primary key,
  type text not null,
  status text not null default 'pending',
  guest text not null,
  room text,
  email text,
  phone text,
  hotel text not null,
  "submittedAt" timestamptz not null default now(),
  price numeric,
  pax text,
  notes text,
  direction text,
  arrival date,
  flight text,
  "arrivalFlight" text,
  "departureFlight" text,
  "arrivalTime" text,
  origin text,
  departure date,
  "pickupTime" text,
  destination text,
  "bagsCheckin" text,
  "bagsCabin" text,
  "childSeats" text,
  route text,
  "durationMins" integer,
  staff_notes text,
  payment_status text,
  payment_currency text,
  payment_amount integer,
  stripe_checkout_session_id text,
  stripe_payment_intent_id text,
  paid_at timestamptz,
  property_code text,
  stripe_account_key text
);

create table if not exists public.booking_events (
  id uuid primary key default gen_random_uuid(),
  booking_ref text not null references public.bookings(ref) on delete cascade,
  event_type text not null,
  old_value text,
  new_value text,
  created_at timestamptz not null default now(),
  created_by text
);

create index if not exists bookings_submitted_at_idx on public.bookings ("submittedAt" desc);
create index if not exists bookings_status_idx on public.bookings (status);
create index if not exists bookings_type_idx on public.bookings (type);
create index if not exists bookings_stripe_checkout_session_idx
  on public.bookings (stripe_checkout_session_id)
  where stripe_checkout_session_id is not null;
create index if not exists booking_events_booking_ref_idx on public.booking_events (booking_ref);
create index if not exists booking_events_created_at_idx on public.booking_events (created_at desc);

-- RLS/policy/triggers:
-- Full production RLS policy and trigger definitions were not exportable through
-- the app credentials. Current application writes use server-only service-role
-- code, and Hub access goes through bearer-authenticated internal API routes.


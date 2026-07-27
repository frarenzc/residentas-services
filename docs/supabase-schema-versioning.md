# Supabase Schema Versioning Checklist

Phase 4 closeout found that `residentas-services` does not yet contain the
authoritative Guest Services Supabase schema. Before Phase 5, the production
schema should be exported and committed as version-controlled migrations or a
baseline schema.

This document is a checklist, not a schema migration. Do not run financial
changes from here.

## Tables to baseline

- `public.bookings`
- `public.booking_events`

If additional operational tables exist in production, include them in the export.

## Required schema evidence

For each table, capture:

- columns and data types
- defaults
- nullable/not-null settings
- primary keys
- foreign keys
- unique indexes
- non-unique indexes
- check constraints
- triggers and trigger functions
- RLS enabled/disabled state
- RLS policies
- grants for `anon`, `authenticated` and `service_role`

## Known operational columns expected by the app

`bookings` should include the operational booking fields used by checkout,
webhooks and Hub detail views, including:

- `ref`
- `type`
- `status`
- `guest`
- `room`
- `email`
- `phone`
- `hotel`
- `submittedAt`
- `price`
- transfer/tuk-tuk detail fields
- `staff_notes`
- `payment_status`
- `payment_currency`
- `payment_amount`
- `stripe_checkout_session_id`
- `stripe_payment_intent_id`
- `paid_at`
- `property_code`
- `stripe_account_key`

`booking_events` should include the operational audit fields used by Hub:

- `id`
- `booking_ref`
- `event_type`
- `old_value`
- `new_value`
- `created_at`
- `created_by`

## Recommended export process

Use a read-only schema dump from Supabase or Postgres tooling and store it in a
future `supabase/` folder in this repository. The export should exclude row data
and secrets.

Suggested target structure:

```
supabase/
  README.md
  migrations/
    0001_guest_services_baseline.sql
```

Acceptance criteria:

- A new developer can recreate the Guest Services operational schema from the
  repository.
- The schema includes booking payment and audit columns required by current code.
- RLS and grants are explicit.
- No production row data or secrets are committed.
- Future Phase 5 finance migrations can be added after this baseline.

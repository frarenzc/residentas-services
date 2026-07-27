# Supabase schema baseline and migrations

This folder starts the version-controlled database history for the Residentas
Services app.

## Baseline provenance

The Phase 4 operational schema did not have a version-controlled Supabase
baseline in this repository. The baseline file in `baseline/` was captured from:

- Supabase PostgREST OpenAPI metadata for the connected project.
- The application code paths that read and write `bookings` and
  `booking_events`.
- Existing Phase 4 documentation.

The app credentials available locally do not expose a safe catalog dump
mechanism: `public.exec_sql(sql)` is not present, and no direct Postgres
connection string is configured for `pg_dump`. Because of that, the baseline is
documented as the best available schema representation and should be reconciled
against a full Supabase CLI or Postgres schema dump before major destructive
schema work. Phase 5 finance migrations are additive only.


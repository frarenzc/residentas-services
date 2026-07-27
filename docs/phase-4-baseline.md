# Phase 4 Baseline

Phase 4 is frozen for the Residentas Services application as the public booking
and payment surface for Guest Services.

## Production URL

- `https://services.residentas.com`

## Production architecture

Residentas Services owns:

- public booking form
- quote API
- Stripe Checkout session creation
- Stripe webhook processing
- paid booking persistence in Supabase
- authenticated internal Guest Services API

Central Hub must consume Guest Services booking data through the authenticated
internal API only. It must not connect directly to the Guest Services booking
tables.

## Rollback reference

Use the annotated Git tag `phase-4-complete` as the Phase 4 rollback baseline.
If that tag already existed at freeze time, use `phase-4-complete-v2`.

Rollback process:

1. Identify the tag for this repository.
2. Deploy that tagged commit through the normal production deployment workflow.
3. Confirm `https://services.residentas.com` loads.
4. Confirm `/api/internal/guest-services/bookings` returns `401` without a token.

## Known limitations

- Finance, commissions, refunds and partner settlements are not implemented.
- The Guest Services Supabase schema still needs to be exported and versioned
  before Phase 5 financial development.

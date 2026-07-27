# Guest Services Operations Runbook

Phase 4 closeout runbook for the production Guest Services ecosystem. This is
operational documentation only; it does not define finance, commissions, refunds
or settlements.

## Production boundaries

- Public booking and payment live at `https://services.residentas.com`.
- Internal staff operations live in Central Hub at
  `https://hub.residentas.com/guest-services`.
- Central Hub must use only the authenticated Services internal API for Guest
  Services data. It must not connect directly to Guest Services booking tables.
- The legacy `/staff` portal may remain available as a fallback while Hub is the
  primary operational surface.

## Booking lifecycle

1. Guest completes the public form on `services.residentas.com`.
2. The form requests a read-only quote from `GET /api/quote`.
3. The guest starts checkout through `POST /api/checkout/create-session`.
4. Services recomputes the price server-side and routes Stripe by property:
   - Arco do Bandeira -> RMI Stripe account.
   - All other properties -> Activos Reais Stripe account.
5. Stripe redirects the guest to Checkout.
6. Stripe posts a signed webhook to the matching account endpoint.
7. Services verifies the signature and persists the paid booking to Supabase.
8. Hub reads bookings through `/api/internal/guest-services/*`.
9. Hub status and staff-note writes go back through the same authenticated
   internal API and append operational audit events.

## Daily health checklist

- `https://services.residentas.com` loads the public booking form.
- `https://hub.residentas.com/guest-services/requests` loads after Microsoft
  authentication.
- Requests show recent bookings.
- A known booking detail opens and shows pricing, payment status, notes and audit
  history.
- Schedule resolves from loading state to the monthly calendar.
- Reports page opens and can run a report.
- Unauthenticated requests to `/api/internal/guest-services/bookings` return
  `401`.
- Browser console has no app-generated React, hydration, CORS, `401`, `403`,
  `404` or `500` errors after authenticated load.

## Staff workflow

1. Open Hub -> Guest Services -> Requests.
2. Review newest requests first.
3. Open booking detail before making any operational change.
4. Confirm the booking has the operational information needed for fulfillment.
5. Use status as operational state only:
   - `Pending`: needs staff review or confirmation.
   - `Confirmed`: accepted and ready for fulfillment.
   - `Completed`: service was fulfilled.
   - `Cancelled`: no longer active operationally.
6. Use staff notes for concise internal context. Notes replace the current note;
   they are not a chronological note timeline.
7. Use Schedule for date-based fulfillment planning.
8. Use Reports for operational counts and revenue estimates, not settlement or
   commission decisions.

## Handling missing information

If a booking is missing phone, email, flight, arrival/departure date, pickup time,
luggage or payment confirmation, keep the booking in `Pending` until staff has
resolved the gap. For now this is a manual check; a future operational
`Needs Attention` flag can be added without changing finance behavior.

## API unavailable procedure

If Hub shows a Guest Services API error:

1. Refresh once.
2. Check `services.residentas.com` health.
3. Confirm the Hub `GUEST_SERVICES_API_URL` and `GUEST_SERVICES_API_TOKEN` are set
   in the deployment environment without exposing their values.
4. Confirm the Services internal API returns `401` without a token.
5. Use the legacy `/staff` portal only as a temporary fallback if Hub cannot read
   operational bookings.

## Demo precautions

- Use Stripe test mode only.
- Do not complete a payment unless explicitly performing a test booking with a
  planned cleanup/classification step.
- Do not edit production notes/status during a client demo.
- Prefer an existing known booking such as a QA/demo booking for detail viewing.
- Keep the old `/staff` portal out of the demo unless explaining rollback.

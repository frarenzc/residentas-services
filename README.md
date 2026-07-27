# Residentas Services

Public booking application for Residentas Guest Services — airport transfers and
tuk-tuk tours. Intended to be served at **https://services.residentas.com**.

> `book.residentas.com` is **not** used by this app. That domain belongs to the
> Guesty accommodation-booking experience and must not be repurposed.

## Architecture

This app is the production source of truth for the public Guest Services
booking and payment flow:

| Concern | Owner |
| --- | --- |
| Public booking UI, service/property selection, client validation | **residentas-services** (this app) |
| Public quote API and authoritative pricing table | **residentas-services** (`/api/quote`, `lib/pricing.ts`) |
| Stripe Checkout session creation and account routing | **residentas-services** (`/api/checkout/create-session`) |
| Stripe webhook processing and paid booking persistence | **residentas-services** (`/api/stripe/webhook/*`) |
| Supabase booking source data and operational audit writes | **residentas-services** via server-only service role |
| Internal staff UI | **residentas-central-hub** via authenticated internal API |

Central Hub must never connect directly to the Guest Services booking tables. It
reads and writes operational data only through this app's authenticated internal
API under `/api/internal/guest-services/*`.

The browser never calls a bearer-protected internal endpoint. Stripe secrets,
webhook secrets, Supabase service-role keys and the Guest Services internal API
token are all server-only.

## Checkout

Checkout is connected, server-mediated end to end:

```
browser → GET /api/quote (this app, same origin)
browser → POST /api/checkout/create-session (this app, same origin)
        → Stripe Checkout URL
browser → Stripe → /success or /cancel (this app)
Stripe  → /api/stripe/webhook/rmi or /api/stripe/webhook/activos-reais
        → Supabase bookings + booking_events
Hub     → /api/internal/guest-services/* (bearer-authenticated)
```

The checkout route re-validates the booking, recomputes the authoritative price,
picks the Stripe account and generates the booking reference. The estimate shown
in the form is never accepted as authoritative pricing.

**Return destinations are server-controlled.** `NEXT_PUBLIC_SITE_URL` must be a
bare `https://` production origin. Checkout refuses to start when production
return URLs are misconfigured rather than taking a payment that cannot return the
guest safely.

## Environment variables

See `.env.local.example` — names only, never real values.

## Local setup

```bash
npm install
cp .env.local.example .env.local   # fill in local values
npm run dev -- --port 3002
```

Ports used locally: Guest Services `3000`, Central Hub `3001`, this app `3002`.

## Scripts

```bash
npm run dev        # local dev server
npm run typecheck  # tsc --noEmit
npm run lint       # eslint
npm run test       # vitest
npm run build      # production build
```

## Routes

| Route | Purpose |
| --- | --- |
| `/` | Public booking form |
| `/success` | Post-payment landing |
| `/cancel` | Cancelled-payment landing |
| `/api/checkout` | Starts checkout via Guest Services (POST) |
| `/api/quote` | Same-origin proxy to the authoritative quote endpoint (GET) |
| `/api/booking` | Validation-only boundary from the initial migration (POST). Superseded by `/api/checkout`; retained rather than deleted because this repo is not under version control. |

## Environment variables

Names only — never commit real values. Set them in `.env.local` (local) and in
the deployment environment (production). See `.env.local.example` for the full
template.

| Name | Scope | Purpose |
| --- | --- | --- |
| `NEXT_PUBLIC_SITE_URL` | Public | Bare origin of this app, used to build the Stripe return URLs. **Must be a valid `https://` origin in production** — checkout refuses to start otherwise rather than stranding a paying guest at an unreachable address. Plain `http://localhost` is accepted outside production only. |
| `STRIPE_SECRET_KEY_RMI` | Server only | Secret key for the Residentas RMI account (Arco do Bandeira bookings). |
| `STRIPE_SECRET_KEY_ACTIVOS_REAIS` | Server only | Secret key for the Activos Reais account (all other properties). |
| `STRIPE_WEBHOOK_SECRET_RMI` | Server only | Signing secret for `/api/stripe/webhook/rmi`. |
| `STRIPE_WEBHOOK_SECRET_ACTIVOS_REAIS` | Server only | Signing secret for `/api/stripe/webhook/activos-reais`. |
| `NEXT_PUBLIC_SUPABASE_URL` | Public | Supabase project URL. |
| `SUPABASE_SERVICE_ROLE_KEY` | Server only | Service-role key used solely by the webhook to insert paid bookings. Bypasses RLS — never expose to the browser. |

`GUEST_SERVICES_BASE_URL` is no longer used. Pricing, checkout, persistence and
webhooks all run in this application.

## Webhook ownership

**residentas-services is the sole owner of production Stripe webhook
deliveries.** Both accounts must register their endpoint against this app only:

| Stripe account | Production endpoint |
| --- | --- |
| Residentas RMI | `https://services.residentas.com/api/stripe/webhook/rmi` |
| Activos Reais | `https://services.residentas.com/api/stripe/webhook/activos-reais` |

Guest Services still contains identical webhook routes and remains deployable as
a **rollback path**, but its endpoints must **not** be registered in Stripe while
this app owns delivery. Both apps write to the same `bookings` table, so
registering both would have each attempt the same insert. The duplicate guard
(matching on `ref` or `stripe_checkout_session_id`) makes that safe for data
integrity, but it produces confusing double-processing in logs and should be
avoided.

To roll back: unregister this app's endpoints, register the Guest Services
equivalents, and point guests at `/book`.

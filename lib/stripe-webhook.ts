import { NextRequest, NextResponse } from 'next/server';
import type Stripe from 'stripe';

import { isFinanceLedgerEnabled } from '@/lib/finance/config';
import { enqueueGuestInvoice } from '@/lib/finance/invoice-events';
import { createPayableForSnapshot } from '@/lib/finance/payables';
import { handleRefundEvent } from '@/lib/finance/refunds';
import { recordInitialFinanceForPaidBooking } from '@/lib/finance/snapshots';
import {
  claimStripeEvent,
  markStripeEventFailed,
  markStripeEventIgnored,
  markStripeEventProcessed,
  type StripeEventClaim,
} from '@/lib/finance/stripe-events';
import { getStripeClient } from '@/lib/stripe';
import { getSupabaseAdmin, supabaseAdmin } from '@/lib/supabaseAdmin';
import type { StripeAccountKey } from '@/lib/stripe-routing';

// Phase 3D.1 — shared Stripe webhook handler used by both account endpoints
// (/api/stripe/webhook/rmi and /api/stripe/webhook/activos-reais). Each endpoint
// passes its own account key; this module resolves that account's signing secret
// and Stripe client, so signatures are verified against the correct account and
// there is no dynamic env swapping.

const WEBHOOK_SECRET_ENV: Record<StripeAccountKey, string> = {
  rmi: 'STRIPE_WEBHOOK_SECRET_RMI',
  activos_reais: 'STRIPE_WEBHOOK_SECRET_ACTIVOS_REAIS',
};

// Rebuild the booking row from Stripe session metadata + payment result.
function bookingFromSession(
  session: Stripe.Checkout.Session,
  accountKey: StripeAccountKey
): Record<string, unknown> {
  const m = (session.metadata ?? {}) as Record<string, string>;
  const booking: Record<string, unknown> = { ...m };

  // Coerce numeric columns that were stored as strings in metadata.
  if (m.durationMins !== undefined) booking.durationMins = Number(m.durationMins);
  if (m.price !== undefined) booking.price = Number(m.price);

  const paymentIntentId =
    typeof session.payment_intent === 'string'
      ? session.payment_intent
      : session.payment_intent?.id ?? null;

  booking.payment_status = 'paid';
  booking.payment_currency = (session.currency ?? 'eur').toUpperCase();
  booking.payment_amount = session.amount_total ?? null; // minor units
  booking.stripe_checkout_session_id = session.id;
  booking.stripe_payment_intent_id = paymentIntentId;
  booking.paid_at = new Date().toISOString();

  // The endpoint that verified the signature is the authoritative source of the
  // account, so override whatever came through metadata.
  booking.stripe_account_key = accountKey;

  return booking;
}

function stripeLog(event: string, details: Record<string, unknown>) {
  console.info(`[finance] ${event}`, details);
}

function stripeWarn(event: string, details: Record<string, unknown>) {
  console.warn(`[finance] ${event}`, details);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function paymentIntentIdFromSession(session: Stripe.Checkout.Session): string | null {
  return typeof session.payment_intent === 'string'
    ? session.payment_intent
    : session.payment_intent?.id ?? null;
}

function chargeIdFromPaymentIntent(paymentIntent: Stripe.PaymentIntent | string | null | undefined): string | null {
  if (!paymentIntent || typeof paymentIntent === 'string') return null;

  const latestCharge = paymentIntent.latest_charge;
  if (typeof latestCharge === 'string') return latestCharge;
  if (latestCharge && typeof latestCharge === 'object') return latestCharge.id;
  return null;
}

async function resolveChargeId(
  stripe: Stripe,
  session: Stripe.Checkout.Session,
  accountKey: StripeAccountKey,
): Promise<string | null> {
  const fromExpandedSession = chargeIdFromPaymentIntent(session.payment_intent);
  if (fromExpandedSession) return fromExpandedSession;

  const paymentIntentId = paymentIntentIdFromSession(session);
  if (!paymentIntentId) {
    throw new Error('Missing payment intent for paid Checkout Session.');
  }

  try {
    const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId, {
      expand: ['latest_charge'],
    });
    return chargeIdFromPaymentIntent(paymentIntent);
  } catch (error) {
    stripeWarn('stripe_charge_lookup_failed', {
      accountKey,
      checkoutSessionId: session.id,
      paymentIntentId,
      reason: errorMessage(error),
    });
    return null;
  }
}

async function readPaidBooking(bookingRef: string) {
  return supabaseAdmin
    .from('bookings')
    .select(
      'ref,type,guest,email,phone,hotel,arrival,departure,arrivalTime,pickupTime,property_code,payment_status,payment_currency,payment_amount,paid_at,stripe_checkout_session_id,stripe_payment_intent_id,stripe_account_key',
    )
    .eq('ref', bookingRef)
    .maybeSingle();
}

async function markFailedIfClaimed(claim: StripeEventClaim | null, reason: string) {
  if (claim?.kind !== 'claimed') return;
  try {
    await markStripeEventFailed(getSupabaseAdmin(), claim.id, reason);
  } catch (error) {
    stripeWarn('stripe_event_failed_mark_failed', { stripeEventRowId: claim.id, reason: errorMessage(error) });
  }
}

async function processFinanceForSession(
  event: Stripe.Event,
  session: Stripe.Checkout.Session,
  accountKey: StripeAccountKey,
) {
  const ref = session.metadata?.ref;
  if (!ref) throw new Error('Cannot create finance records without booking reference.');

  const paymentIntentId = paymentIntentIdFromSession(session);
  if (!paymentIntentId) {
    throw new Error('Cannot create finance records without payment intent.');
  }

  const bookingResult = await readPaidBooking(ref);
  if (bookingResult.error) {
    throw new Error(`Finance booking resolve failed: ${bookingResult.error.message}`);
  }
  if (!bookingResult.data) {
    throw new Error(`Finance booking resolve failed: booking ${ref} not found.`);
  }

  stripeLog('booking_resolved', { stripeEventId: event.id, bookingRef: ref, accountKey });

  const stripe = getStripeClient(accountKey);
  const chargeId = await resolveChargeId(stripe, session, accountKey);
  if (!chargeId) {
    stripeWarn('stripe_charge_id_unavailable', {
      stripeEventId: event.id,
      bookingRef: ref,
      paymentIntentId,
      accountKey,
    });
  }

  const booking = bookingResult.data as {
    ref: string;
    type: string | null;
    guest: string | null;
    email: string | null;
    phone: string | null;
    hotel: string | null;
    arrival: string | null;
    departure: string | null;
    arrivalTime: string | null;
    pickupTime: string | null;
    property_code: string | null;
    payment_status: string | null;
    payment_currency: string | null;
    payment_amount: number | null;
    paid_at: string | null;
    stripe_checkout_session_id: string | null;
    stripe_payment_intent_id: string | null;
    stripe_account_key: string | null;
  };

  const result = await recordInitialFinanceForPaidBooking(getSupabaseAdmin(), {
    bookingRef: booking.ref,
    stripeAccountKey: booking.stripe_account_key ?? accountKey,
    checkoutSessionId: booking.stripe_checkout_session_id ?? session.id,
    paymentIntentId: booking.stripe_payment_intent_id ?? paymentIntentId,
    chargeId,
    currency: booking.payment_currency ?? session.currency ?? 'eur',
    grossAmountMinor: booking.payment_amount ?? session.amount_total ?? 0,
    serviceType: booking.type,
    propertyCode: booking.property_code,
    paymentStatus: booking.payment_status ?? 'paid',
    paidAt: booking.paid_at ?? new Date().toISOString(),
    isTest: event.livemode === false,
    sourceEventId: event.id,
    metadata: {
      snapshotSource: 'stripe_webhook',
      stripeEventType: event.type,
    },
  });

  stripeLog(result.snapshotCreated ? 'snapshot_created' : 'existing_snapshot_reused', {
    stripeEventId: event.id,
    bookingRef: ref,
    snapshotId: result.snapshotId,
    ledgerEntriesCreated: result.ledgerEntriesCreated,
  });

  // Phase 6 — Payment Success → Snapshot → Ledger → Partner Payable.
  // Idempotent; a retry resolves the existing payable. Booking completion is
  // unknown from booking data, so the payable is created in a documented
  // pending state (Slice 4 policy).
  const payable = await createPayableForSnapshot(getSupabaseAdmin(), {
    financialSnapshotId: result.snapshotId,
    partnerId: result.partnerId,
    bookingRef: result.bookingRef,
    currency: result.currency,
    grossAmountMinor: result.grossAmountMinor,
    commissionAmountMinor: result.commissionAmountMinor,
    paymentStatus: booking.payment_status ?? 'paid',
    bookingStatus: null,
    partnerActive: true,
    now: booking.paid_at ?? new Date().toISOString(),
  });
  stripeLog('partner_payable_recorded', {
    stripeEventId: event.id,
    bookingRef: ref,
    payableId: payable.payableId,
    payableCreated: payable.payableCreated,
    status: payable.status,
  });

  // Guest payment → InvoiceExpress guest invoice event. Flag-gated
  // (INVOICEEXPRESS_EVENTS_ENABLED, default off) and best-effort: a queue hiccup
  // must never fail an already-recorded payment.
  try {
    const enqueued = await enqueueGuestInvoice(getSupabaseAdmin(), {
      financialSnapshotId: result.snapshotId,
      bookingRef: result.bookingRef,
      amountMinor: result.grossAmountMinor,
      currency: result.currency,
      customer: {
        name: booking.guest,
        email: booking.email,
        phone: booking.phone,
        taxNumber: null,
      },
      service: {
        serviceType: booking.type,
        property: booking.hotel,
        propertyCode: booking.property_code,
        serviceDate: booking.arrival ?? booking.departure,
        serviceTime: booking.arrivalTime ?? booking.pickupTime,
      },
      metadata: {
        stripeAccountKey: booking.stripe_account_key ?? accountKey,
        checkoutSessionId: booking.stripe_checkout_session_id ?? session.id,
        paymentIntentId: booking.stripe_payment_intent_id ?? paymentIntentId,
      },
    });
    if (!enqueued.skipped) {
      stripeLog('guest_invoice_event_enqueued', { stripeEventId: event.id, eventId: enqueued.eventId });
    }
  } catch (error) {
    stripeWarn('guest_invoice_event_enqueue_failed', { stripeEventId: event.id, reason: errorMessage(error) });
  }
}

export async function handleStripeWebhook(
  request: NextRequest,
  accountKey: StripeAccountKey
): Promise<NextResponse> {
  const signature = request.headers.get('stripe-signature');
  const envName = WEBHOOK_SECRET_ENV[accountKey];
  const webhookSecret = process.env[envName];

  if (!signature || !webhookSecret || webhookSecret.startsWith('REPLACE_WITH')) {
    console.error(`Stripe webhook not configured (missing signature or ${envName}).`);
    return NextResponse.json({ error: 'Webhook not configured.' }, { status: 400 });
  }

  // Raw body is required for signature verification.
  const rawBody = await request.text();

  let event: Stripe.Event;
  const stripe = getStripeClient(accountKey);
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (err) {
    console.error(`Stripe webhook signature verification failed (${accountKey})`, err);
    return NextResponse.json({ error: 'Invalid signature.' }, { status: 400 });
  }

  const financeEnabled = isFinanceLedgerEnabled();
  let claim: StripeEventClaim | null = null;

  if (financeEnabled) {
    stripeLog('stripe_event_received', {
      stripeEventId: event.id,
      eventType: event.type,
      accountKey,
      livemode: event.livemode,
    });

    try {
      claim = await claimStripeEvent(getSupabaseAdmin(), event, accountKey);
    } catch (error) {
      console.error('Stripe event deduplication failed', error);
      return NextResponse.json({ error: 'Event claim failed' }, { status: 500 });
    }

    if (claim.kind === 'already_processed') {
      stripeLog('duplicate_event_ignored', {
        stripeEventId: event.id,
        accountKey,
        status: claim.status,
      });
      return NextResponse.json({ received: true, duplicate: true });
    }
    if (claim.kind === 'in_progress') {
      stripeLog('duplicate_event_processing', { stripeEventId: event.id, accountKey });
      return NextResponse.json({ received: true, duplicate: true, processing: true });
    }
  }

  // Phase 5.1 Slice 6: refund accounting (finance-gated, deduped by claim).
  // Effects are append-only; the original snapshot and ledger are never altered.
  const REFUND_EVENT_TYPES = new Set(['charge.refunded', 'refund.created', 'refund.updated']);
  if (financeEnabled && claim?.kind === 'claimed' && REFUND_EVENT_TYPES.has(event.type)) {
    try {
      const outcome = await handleRefundEvent(getSupabaseAdmin(), event, accountKey);
      if (outcome.ignored) {
        await markStripeEventIgnored(getSupabaseAdmin(), claim.id, outcome.reason);
        return NextResponse.json({ received: true, ignored: outcome.reason });
      }
      await markStripeEventProcessed(getSupabaseAdmin(), claim.id);
      stripeLog('refund_recorded', {
        stripeEventId: event.id,
        refundId: outcome.refundId,
        refundCreated: outcome.refundCreated,
        accountKey,
      });
      return NextResponse.json({ received: true, refund: outcome.refundId, account: accountKey });
    } catch (error) {
      const reason = errorMessage(error);
      console.error('Refund processing failed', reason);
      await markFailedIfClaimed(claim, reason);
      return NextResponse.json({ error: 'Refund processing failed' }, { status: 500 });
    }
  }

  if (event.type !== 'checkout.session.completed') {
    // Acknowledge unrelated events so Stripe doesn't retry them.
    if (claim?.kind === 'claimed') {
      await markStripeEventIgnored(getSupabaseAdmin(), claim.id, `ignored event type ${event.type}`);
    }
    return NextResponse.json({ received: true, ignored: event.type });
  }

  const session = event.data.object as Stripe.Checkout.Session;

  // Only fulfil truly-paid sessions.
  if (session.payment_status !== 'paid') {
    if (claim?.kind === 'claimed') {
      await markStripeEventIgnored(getSupabaseAdmin(), claim.id, 'session not paid');
    }
    return NextResponse.json({ received: true, note: 'session not paid' });
  }

  const ref = session.metadata?.ref;
  if (!ref) {
    console.error('checkout.session.completed missing metadata.ref', session.id);
    if (claim?.kind === 'claimed') {
      await markStripeEventIgnored(getSupabaseAdmin(), claim.id, 'no ref in metadata');
    }
    return NextResponse.json({ received: true, note: 'no ref in metadata' });
  }

  // Idempotency: if this booking or Stripe session already exists, do nothing
  // (duplicate/replayed webhook).
  const { data: existing, error: existErr } = await supabaseAdmin
    .from('bookings')
    .select('ref,stripe_checkout_session_id')
    .or(`ref.eq.${ref},stripe_checkout_session_id.eq.${session.id}`)
    .limit(1);
  if (existErr) {
    console.error('Webhook existence check failed', existErr);
    await markFailedIfClaimed(claim, 'Webhook existence check failed');
    return NextResponse.json({ error: 'DB error' }, { status: 500 });
  }
  if (existing && existing.length > 0) {
    if (!financeEnabled) {
      return NextResponse.json({ received: true, duplicate: true });
    }
    stripeLog('booking_already_exists_finance_continues', { stripeEventId: event.id, bookingRef: ref, accountKey });
  }

  let bookingInserted = false;

  if (!existing || existing.length === 0) {
    const booking = bookingFromSession(session, accountKey);

    // Insert the paid booking (service role → bypasses RLS; fires the
    // booking_created audit trigger automatically).
    const { error: insertErr } = await supabaseAdmin.from('bookings').insert(booking);
    if (insertErr) {
      // 23505 = unique_violation → a concurrent duplicate webhook already inserted it.
      if ((insertErr as { code?: string }).code === '23505') {
        if (!financeEnabled) {
          return NextResponse.json({ received: true, duplicate: true });
        }
        stripeLog('booking_concurrent_duplicate_finance_continues', {
          stripeEventId: event.id,
          bookingRef: ref,
          accountKey,
        });
      } else {
        console.error(`Webhook booking insert failed for ${ref}`, insertErr);
        await markFailedIfClaimed(claim, 'Booking insert failed');
        return NextResponse.json({ error: 'Insert failed' }, { status: 500 });
      }
    } else {
      bookingInserted = true;
      stripeLog('booking_resolved', { stripeEventId: event.id, bookingRef: ref, accountKey, source: 'inserted' });
    }
  }

  if (bookingInserted) {
    // Append the payment_received audit event (booking_created is logged by the trigger).
    const amountMinor = session.amount_total ?? 0;
    const currency = (session.currency ?? 'eur').toUpperCase();
    const { error: eventErr } = await supabaseAdmin.from('booking_events').insert({
      booking_ref: ref,
      event_type: 'payment_received',
      old_value: null,
      new_value: `${currency} ${(amountMinor / 100).toFixed(2)}`,
      created_by: `stripe:${accountKey}`,
    });
    if (eventErr) {
      // Booking is paid + stored; don't fail the webhook over the audit row.
      console.error(`payment_received audit insert failed for ${ref}`, eventErr);
    }
  }

  if (financeEnabled && claim?.kind === 'claimed') {
    try {
      await processFinanceForSession(event, session, accountKey);
      await markStripeEventProcessed(getSupabaseAdmin(), claim.id);
      stripeLog('ledger_entries_created', { stripeEventId: event.id, bookingRef: ref, accountKey });
    } catch (error) {
      const reason = errorMessage(error);
      console.error(`Finance processing failed for ${ref}`, reason);
      await markFailedIfClaimed(claim, reason);
      return NextResponse.json({ error: 'Finance processing failed' }, { status: 500 });
    }
  }

  return NextResponse.json({ received: true, ref, account: accountKey });
}

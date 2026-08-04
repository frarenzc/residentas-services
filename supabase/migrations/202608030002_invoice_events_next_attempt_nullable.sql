-- Allow terminal invoice event states to have no next retry.
-- The worker already treats null next_attempt_at as acceptable; permanent
-- failures, blocked, ignored, and completed events should not need a future
-- retry timestamp.

alter table public.invoice_events
  alter column next_attempt_at drop not null;

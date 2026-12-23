-- 012: billing. One row per company: the plan it chose and its Razorpay subscription.
-- Run in Supabase → SQL Editor after 011. Idempotent: safe to run more than once.
--
-- The backend (service role) is the only reader/writer: RLS is on with no policies, so nobody can give
-- themselves a plan from the browser. No card or bank details are ever stored here; Razorpay keeps those.

CREATE TABLE IF NOT EXISTS public.org_billing (
  org_id               uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  chosen_plan          text,                    -- picked at sign-up or checkout, not necessarily paid for yet
  plan                 text,                    -- the plan last paid for: founding | starter | agency
  currency             text,                    -- USD | INR
  subscription_id      text UNIQUE,             -- Razorpay sub_...
  status               text NOT NULL DEFAULT 'none',  -- none, or Razorpay's own status (created, active, pending, halted, ...)
  paid_until           timestamptz,             -- end of the last period that was paid for
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  founding_started_at  timestamptz,             -- first payment on the founding plan; its price is locked for 12 months
  test_mode            boolean NOT NULL DEFAULT false, -- made with Razorpay test keys, so it doesn't count once live keys are in
  comped               boolean NOT NULL DEFAULT false, -- set by hand: this company sends without paying
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.org_billing ENABLE ROW LEVEL SECURITY;

-- One-time payments, each for one month of a plan (used while Razorpay Subscriptions isn't available).
CREATE TABLE IF NOT EXISTS public.billing_orders (
  id            text PRIMARY KEY,                -- Razorpay order_...
  org_id        uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  plan          text NOT NULL,
  currency      text NOT NULL,
  amount        integer NOT NULL,                -- smallest unit: paise or cents
  status        text NOT NULL DEFAULT 'created', -- created | paid
  payment_id    text,                            -- Razorpay pay_..., when known
  period_start  timestamptz,                     -- the month this payment covers
  period_end    timestamptz,
  test_mode     boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS billing_orders_org_idx ON public.billing_orders (org_id, status);

ALTER TABLE public.billing_orders ENABLE ROW LEVEL SECURITY;

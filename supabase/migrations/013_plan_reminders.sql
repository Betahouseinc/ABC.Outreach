-- 013: remembers which "your plan ends soon" emails went out, so none is sent twice.
-- Run in Supabase → SQL Editor after 012. Idempotent: safe to run more than once.

ALTER TABLE public.billing_orders ADD COLUMN IF NOT EXISTS reminded_week_at timestamptz; -- in the last 7 days
ALTER TABLE public.billing_orders ADD COLUMN IF NOT EXISTS reminded_last_at timestamptz; -- in the last day

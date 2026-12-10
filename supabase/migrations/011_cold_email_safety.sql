-- 011: cold-email safety.
-- Run in Supabase → SQL Editor after 010. Idempotent: safe to run more than once.
--
-- * Per-campaign throttling: daily limit (default 50), per-minute limit, random gap between sends
-- * "Why you're getting this" footer line, UTM tagging, campaign slug
-- * Pause / cancel mid-send (run_token makes sure only one send loop owns a campaign)
-- * Daily-limit continuation: status 'waiting' + next_send_at
-- * Soft-bounce retries, replies, and multi-step sequences (campaign_steps)
--
-- Campaign statuses: draft | sending | waiting | paused | sent | cancelled
-- Recipient statuses: pending | sent | delivered | soft_bounced | bounced | complained | unsubscribed
--                     | replied | suppressed | failed | cancelled   (opened / clicked stay separate flags)

-- ---------- Campaigns ----------
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS slug text;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS recipient_reason text;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS utm_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS daily_limit integer NOT NULL DEFAULT 50;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS per_minute_limit integer NOT NULL DEFAULT 2;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS min_gap_seconds integer NOT NULL DEFAULT 20;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS max_gap_seconds integer NOT NULL DEFAULT 60;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS next_send_at timestamptz;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS run_token text;

DO $$ BEGIN
  ALTER TABLE campaigns ADD CONSTRAINT campaigns_throttle_check CHECK (
    daily_limit BETWEEN 1 AND 50000 AND per_minute_limit BETWEEN 1 AND 600
    AND min_gap_seconds >= 0 AND max_gap_seconds >= min_gap_seconds AND max_gap_seconds <= 3600);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_campaigns_waiting ON campaigns(status, next_send_at);

-- ---------- Recipients ----------
ALTER TABLE recipients ADD COLUMN IF NOT EXISTS step integer NOT NULL DEFAULT 0;          -- last sequence step sent (0 = none yet)
ALTER TABLE recipients ADD COLUMN IF NOT EXISTS sequence_started_at timestamptz;          -- when step 1 went out (follow-up delays count from here)
ALTER TABLE recipients ADD COLUMN IF NOT EXISTS soft_bounce_count integer NOT NULL DEFAULT 0;
ALTER TABLE recipients ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz;              -- soft-bounce retry time
ALTER TABLE recipients ADD COLUMN IF NOT EXISTS replied_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_recipients_org_email ON recipients(org_id, email);
CREATE INDEX IF NOT EXISTS idx_recipients_followup ON recipients(campaign_id, status, step, sequence_started_at);
CREATE INDEX IF NOT EXISTS idx_recipients_retry ON recipients(campaign_id, status, next_attempt_at);

-- ---------- Sequence steps (Email 2, Email 3, ...). Email 1 is the campaign itself. ----------
CREATE TABLE IF NOT EXISTS campaign_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  campaign_id text NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  step_no integer NOT NULL CHECK (step_no BETWEEN 2 AND 5),
  delay_days integer NOT NULL CHECK (delay_days BETWEEN 1 AND 90),   -- days after Email 1
  subject text,                                                       -- empty = "Re: <Email 1 subject>"
  html_body text NOT NULL,
  approved_at timestamptz,                                            -- a person must approve each step before it sends
  approved_by uuid,
  created_at timestamptz DEFAULT now(),
  UNIQUE (campaign_id, step_no)
);
CREATE INDEX IF NOT EXISTS idx_campaign_steps_org ON campaign_steps(org_id);

ALTER TABLE campaign_steps ENABLE ROW LEVEL SECURITY;
-- Written only by the backend (service role); members can read their org's rows.
DROP POLICY IF EXISTS campaign_steps_select ON campaign_steps;
CREATE POLICY campaign_steps_select ON campaign_steps FOR SELECT TO authenticated USING (org_id = public.current_org_id());

-- ---------- Backfill ----------
-- Recipients already sent before 010 count as having had step 1.
UPDATE recipients SET step = 1, sequence_started_at = COALESCE(sequence_started_at, sent_at)
  WHERE step = 0 AND status IN ('sent', 'delivered', 'bounced', 'complained', 'unsubscribed');

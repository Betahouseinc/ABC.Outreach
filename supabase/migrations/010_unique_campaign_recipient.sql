-- 010: one row per address per campaign.
-- Run in Supabase → SQL Editor after 009. Idempotent: safe to run more than once.
--
-- The upload route skips addresses already in a campaign, but nothing in the database enforced it, and an
-- older upload path left 8 addresses twice in one sent campaign (both copies "sent"). This removes the extra
-- copies, recounts only the campaigns that lost one, and adds a unique index so a duplicate can never be
-- inserted again (the upload route then answers 409).
--
-- Before running, to see what will be removed (expect 8 rows in "Exommerce Launch" on 10 Dec 2026):
--   SELECT c.name, r.status, count(*) FROM public.recipients r JOIN public.campaigns c ON c.id = r.campaign_id
--    WHERE r.id IN (SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY campaign_id, lower(email)
--      ORDER BY (status <> 'pending') DESC, opened DESC NULLS LAST, clicked DESC NULLS LAST, sent_at NULLS LAST, id) AS n
--      FROM public.recipients) d WHERE n > 1)
--    GROUP BY 1, 2;

BEGIN;

-- The extra copies: per campaign and address, keep the one with the most history (sent over pending, then
-- opened, then clicked, then the earliest send). Events keep their own rows (recipient_id is plain text).
CREATE TEMP TABLE extra_recipients ON COMMIT DROP AS
  SELECT id, campaign_id FROM (
    SELECT id, campaign_id, row_number() OVER (
             PARTITION BY campaign_id, lower(email)
             ORDER BY (status <> 'pending') DESC, opened DESC NULLS LAST, clicked DESC NULLS LAST, sent_at NULLS LAST, id
           ) AS n
      FROM public.recipients
  ) d
  WHERE n > 1;

DELETE FROM public.recipients WHERE id IN (SELECT id FROM extra_recipients);

-- Recount only the campaigns that lost a copy (a separate statement, so it sees the delete).
UPDATE public.campaigns c
   SET total_recipients = s.total,
       sent_count = s.sent
  FROM (
    SELECT r.campaign_id,
           count(*) AS total,
           count(*) FILTER (WHERE r.status IN ('sent', 'delivered', 'bounced', 'complained')) AS sent
      FROM public.recipients r
     WHERE r.campaign_id IN (SELECT DISTINCT campaign_id FROM extra_recipients)
     GROUP BY r.campaign_id
  ) s
 WHERE s.campaign_id = c.id;

CREATE UNIQUE INDEX IF NOT EXISTS recipients_campaign_email_unique
  ON public.recipients (campaign_id, lower(email));

COMMIT;

-- Check: expect 0 rows, then the index name.
--   SELECT campaign_id, lower(email), count(*) FROM public.recipients GROUP BY 1, 2 HAVING count(*) > 1;
--   SELECT indexname FROM pg_indexes WHERE tablename = 'recipients' AND indexname = 'recipients_campaign_email_unique';

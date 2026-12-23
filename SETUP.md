# eXoMail v1.1 — production setup

eXoMail sends campaigns through **Amazon SES** (region `ap-southeast-2`, Sydney) from `exommerce.online`,
with bounce/complaint handling over SNS, a suppression list, one-click unsubscribe and a business-address footer.

| Part | Where |
|---|---|
| Backend (Node/Express) | `backend/` → AWS Lightsail `exomail-api`, `https://exomail.exommerce.online` (one instance only) |
| Frontend (Vite/React) | `frontend/` → Vercel (`exommerce-outreach`) |
| Database | Supabase project Exommerce.online (`uwisuxbmckvcriutxerv`) |
| Email | Amazon SES, account in `ap-southeast-2`, configuration set `exomail-default` |

## 1. Database

Run the migrations in order in Supabase → SQL Editor (each is idempotent): `005` … `012`.
`011_cold_email_safety.sql` adds throttling, pause/cancel, soft-bounce retries and follow-up steps; the backend
from this version needs it. Then check RLS (every row must be `true`):

```sql
SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public'
  AND tablename IN ('organizations','profiles','campaigns','recipients','templates','suppressions','events','sender_domains','campaign_steps')
  ORDER BY tablename;
```

## 2. Amazon SES (AWS CLI, profile `exomail`)

```bash
export AWS_PROFILE=exomail AWS_REGION=ap-southeast-2
aws sesv2 create-email-identity --email-identity exommerce.online --dkim-signing-attributes NextSigningKeyLength=RSA_2048_BIT
aws sesv2 put-email-identity-mail-from-attributes --email-identity exommerce.online \
  --mail-from-domain bounce.exommerce.online --behavior-on-mx-failure USE_DEFAULT_VALUE
```

DNS at Namecheap (never change the root MX, SPF or DMARC):

| Type | Host | Value |
|---|---|---|
| CNAME ×3 | `<token>._domainkey` | `<token>.dkim.amazonses.com` (tokens: `aws sesv2 get-email-identity --email-identity exommerce.online`) |
| MX | `bounce` | `feedback-smtp.ap-southeast-2.amazonses.com` (priority 10) |
| TXT | `bounce` | `v=spf1 include:amazonses.com ~all` |

Events → SNS → backend:

```bash
TOPIC=$(aws sns create-topic --name exomail-ses-events --query TopicArn --output text)
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
aws sns set-topic-attributes --topic-arn "$TOPIC" --attribute-name Policy --attribute-value "{
  \"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"Service\":\"ses.amazonaws.com\"},
  \"Action\":\"sns:Publish\",\"Resource\":\"$TOPIC\",\"Condition\":{\"StringEquals\":{\"AWS:SourceAccount\":\"$ACCOUNT\"}}}]}"
aws sesv2 create-configuration-set --configuration-set-name exomail-default
aws sesv2 create-configuration-set-event-destination --configuration-set-name exomail-default \
  --event-destination-name to-sns --event-destination "{\"Enabled\":true,
  \"MatchingEventTypes\":[\"BOUNCE\",\"COMPLAINT\",\"DELIVERY\",\"REJECT\",\"RENDERING_FAILURE\"],
  \"SnsDestination\":{\"TopicArn\":\"$TOPIC\"}}"
```

IAM user for the backend — send, and read sending status:

```json
{ "Version": "2012-10-17", "Statement": [{ "Effect": "Allow",
  "Action": ["ses:SendEmail", "ses:SendRawEmail", "ses:GetEmailIdentity", "ses:GetAccount"], "Resource": "*" }] }
```

`ses:GetAccount` reads the daily quota and send rate before a send. Without it, sending still works, but Test run warns
that the quota wasn't checked.

### Production access request (use case)

> **Cold outreach?** Read `docs/DELIVERABILITY.md` §1 first. The text below describes an opted-in list and must
> not be submitted for a cold campaign.

Submit with `aws sesv2 put-account-details --production-access-enabled --mail-type MARKETING --website-url https://exommerce.online --contact-language EN --additional-contact-email-addresses hello@exommerce.online --use-case-description "<paragraph>"`.

> **Check the second sentence before submitting** — it must describe how your list is really collected.

> eXommerce (exommerce.online) uses SES to send occasional marketing and announcement emails (newsletters, service updates, event invitations) from addresses on exommerce.online, through our own campaign tool, eXoMail. Recipients are people who have given us their email address and agreed to hear from us, for example through our website contact form, consultations or events; we do not buy, rent or scrape lists. Every email includes our postal address and a one-click unsubscribe link (List-Unsubscribe and List-Unsubscribe-Post headers); unsubscribes are honoured immediately. SES bounce and complaint notifications are delivered to our application through SNS: hard bounces and complaints are added automatically to a suppression list that is checked before every send, and suppressed addresses are never mailed again. Sending is rate-limited, and new campaigns are test-sent to internal addresses before going out. We expect to start at a few hundred emails per month and grow gradually.

## 3. Backend server (AWS Lightsail)

One Lightsail instance `exomail-api` (Ubuntu 24.04, `nano_3_2`, ap-southeast-2a) with static IP `exomail-ip`,
ports 22/80/443 open, and DNS `A exomail.exommerce.online → <static IP>`. Node runs the app as the systemd service
`exomail`; Caddy terminates HTTPS (automatic Let's Encrypt) and proxies to 127.0.0.1:3001.

```bash
aws lightsail create-instances --instance-names exomail-api --availability-zone ap-southeast-2a \
  --blueprint-id ubuntu_24_04 --bundle-id nano_3_2 --key-pair-name exomail-key \
  --user-data file://deploy/lightsail-user-data.sh
aws lightsail allocate-static-ip --static-ip-name exomail-ip
aws lightsail attach-static-ip --static-ip-name exomail-ip --instance-name exomail-api
aws lightsail put-instance-public-ports --instance-name exomail-api \
  --port-infos fromPort=22,toPort=22,protocol=tcp fromPort=80,toPort=80,protocol=tcp fromPort=443,toPort=443,protocol=tcp
```

`deploy/lightsail-user-data.sh` installs Node (checksum-verified), Caddy, swap, unattended upgrades, the service and
`/usr/local/bin/exomail-redeploy`. If it didn't run at boot, pipe it to `sudo sh -s` over SSH.

Settings live in `/opt/exomail/.env` (owner `exomail`, mode 600): `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`,
`APP_SECRET` (set once, never change — it signs unsubscribe links), `BASE_URL=https://exomail.exommerce.online`,
`FRONTEND_URL` (Vercel URL(s), comma-separated, no trailing slash), `ADMIN_EMAILS`, 
`AWS_REGION=ap-southeast-2`, `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (IAM user `exomail-sender`),
`SES_CONFIGURATION_SET=exomail-default`, `SNS_TOPIC_ARN`, `DEFAULT_BUSINESS_ADDRESS` (house companies only: customer
companies must set their own address in Settings), `HOUSE_ORG_IDS` (our own company ids, comma-separated; only these send through
our SES account. Empty = none, so every company must connect its own),
`EMAIL_DRY_RUN=true` (until testing is done), `SEND_RATE_PER_SEC=1` (sandbox; raise to ≤ SES max send rate after approval).
After editing it: `sudo systemctl restart exomail`.

```bash
ssh -i ~/.ssh/exomail_lightsail ubuntu@exomail.exommerce.online
sudo exomail-redeploy                    # pull main, npm ci, restart (the stale production-ready branch is refused)
sudo -u exomail git -C /opt/exomail/app log -1 --oneline   # deployed commit; run git as the repo's owner
journalctl -u exomail -f                 # logs
curl https://exomail.exommerce.online/health
aws sns subscribe --topic-arn "$TOPIC" --protocol https --notification-endpoint https://exomail.exommerce.online/webhooks/ses
aws sns list-subscriptions-by-topic --topic-arn "$TOPIC"   # must not say PendingConfirmation
```

Run one instance only (the send loop runs in-process).

The backend confirms the SNS subscription itself and only accepts signed messages from `SNS_TOPIC_ARN`.

Customer domains: Settings → Sending domains → **DNS records** lists what each domain needs. The guide to send customers
is [docs/domain-setup.md](docs/domain-setup.md).

## 4. Frontend (Vercel)

Env: `VITE_API_URL=https://exomail.exommerce.online`, `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`.

## Billing (Razorpay)

Without the settings below there is no billing: the Billing page is hidden and nobody needs a plan.

1. Razorpay Dashboard, **Test mode** → Account & Settings → Websites & API keys: put `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` in `/opt/exomail/.env`.
2. From `/opt/exomail/app/backend`, run `node scripts/create-razorpay-plans.js` with those settings loaded and put the
   `RAZORPAY_PLANS=` line it prints in `.env`. Use `… INR` for rupees only, before Razorpay has approved international cards.
3. Razorpay → Webhooks: URL `https://exomail.exommerce.online/webhooks/razorpay`, a new random secret (also `RAZORPAY_WEBHOOK_SECRET`),
   and every `subscription.*` event, plus `order.paid` and `payment.authorized`.
4. Restart, then pay for a plan from a customer company with one of Razorpay's test cards.
5. Going live: repeat 1–3 in **Live mode** (new keys, plans and webhook), then set `BILLING_REQUIRED=true`. From then on a company
   without a paid plan can't send campaigns, and campaigns already waiting pause. Plans bought with test keys stop counting.

**Without Razorpay Subscriptions** (`/plans` answers 401 until Razorpay switches it on): skip step 2 and set `RAZORPAY_ONE_TIME=INR`
(or `INR,USD` once international cards are approved). Customers then pay for one month at a time, and nothing renews by itself. Once
`BILLING_REQUIRED=true`, a company's admins get an email 7 days before a paid month ends and again on the last day, from `SIGNUP_FROM_EMAIL`
(migration 013). Set `RAZORPAY_PLANS` later and subscriptions take over, starting after any month already paid.
Refunding a one-time payment in Razorpay doesn't end the month here: delete its `billing_orders` row for that.

Our own companies (`HOUSE_ORG_IDS`) never need a plan. To let a customer send free:
`INSERT INTO org_billing (org_id, comped) VALUES ('<company id>', true) ON CONFLICT (org_id) DO UPDATE SET comped = true;`

Changing a customer's plan: update the subscription in the Razorpay Dashboard; the app follows. Prices live in
`backend/lib/plans.js` and on the pricing page. Razorpay plans can't be edited, so a new price needs a new plan (step 2).

## 5. Smoke test

1. Settings → business address. Sending domains → add `exommerce.online` → Verify (needs SES DKIM + MAIL FROM = SUCCESS).
2. New campaign from `news@exommerce.online`; upload a CSV of verified inboxes; **Test run** (works in dry run).
3. Set `EMAIL_DRY_RUN=false`. **Send test** to the verified inboxes: check inbox vs spam, merge tags, unsubscribe.
4. Send test to `bounce@simulator.amazonses.com` → it appears in Settings → Suppression list (proves the webhook).

## How sending works

See `docs/DELIVERABILITY.md` for DNS (SPF, DKIM, DMARC), the sending-domain recommendation and the warm-up plan.

* **Send** refuses while `EMAIL_DRY_RUN` is on, and when: no business address, no "why you're receiving this" line,
  From domain not verified, merge tags with no value (in any email of the sequence), `APP_SECRET` unset, or Amazon
  SES has paused the account or has no daily quota left. If a campaign will try to send more in 24 h than SES has left,
  it starts with a warning, then pauses at the SES limit.
* **Limits per campaign:** max emails per 24 h (default 50), per minute (default 2), and a random gap between sends
  (default 20–60 s). `SEND_RATE_PER_SEC`, or the SES account's own maximum if lower, caps every campaign on top. When the daily limit is reached the campaign
  goes to **waiting** and carries on by itself at `next_send_at` (the scheduler re-runs every pre-flight check first
  and pauses the campaign if one fails). Suppressed addresses are skipped at import and again before every send.
* **Pause / Resume / Cancel** at any time: the send loop re-reads the campaign before every email. Throttling errors
  are retried; quota / credential / paused-account errors **pause** the campaign (Resume sends only what's left).
  Resume is refused for a moment while a paused loop finishes the email it is on. A server restart pauses any
  campaign that was mid-send. Only house companies may fall back to `DEFAULT_BUSINESS_ADDRESS`.
* **Bounces and complaints** (SES → SNS → `/webhooks/ses`): hard bounces and complaints are suppressed at once; a soft
  bounce is retried after 6 h and 24 h, and suppressed on the third.
* **Sequences:** Email 1 is the campaign (day 0); Email 2–5 have a delay in days after Email 1 (defaults: day 3, 7).
  A follow-up only sends after a person approves it, and never to anyone who replied (Mark as replied), bounced,
  complained or unsubscribed.
* **Links** get `utm_source=exomail&utm_medium=email&utm_campaign=<campaign slug>` (toggle per campaign).
* **CSV import:** up to 10 MB; a file with no header row is read as people only, with columns `{{column_1}}`, `{{column_2}}`, …; emails lowercased and trimmed; invalid, duplicate (in the file or the campaign), suppressed and
  already-contacted (in another campaign that has gone out) addresses are skipped; optional MX check per domain.
* Recipient statuses: pending, sent, delivered, soft_bounced, bounced, complained, unsubscribed, replied,
  suppressed, failed, cancelled; opened / clicked are separate flags.
* Merge tags: `{{name}}`, `{{first_name}}`, `{{email}}`, `{{unsubscribe_url}}`, `{{year}}`, `{{company_name}}`, `{{business_address}}`, plus any CSV column.
* Public routes: `/track/*` (open pixel, signed click redirects), `/u/:token` (unsubscribe), `/webhooks/ses` (SNS).
* Tests: `cd backend && npm test`.

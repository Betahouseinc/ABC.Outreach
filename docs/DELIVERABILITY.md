# Deliverability: exommerce.online and cold email

What has to be true in DNS and in Amazon SES (ap-southeast-2, Sydney) before eXoMail sends a real campaign, and how
to ramp up without hurting the exommerce.online domain.

> **Not verified from the dev environment.** The live DNS records and the SES account state could not be read when
> this was written (no AWS credentials, no DNS access). Run the checks in §5 and compare.

---

## 1. Read this first: SES and cold email

* **AWS policy.** The AWS Acceptable Use Policy and the SES terms forbid unsolicited bulk email. SES's
  production-access review asks how the list was collected, and AWS can pause or suspend an account that sends to
  people who didn't ask for mail. A lead-gen list (the `leadgenai_score` CSV) is cold outreach.
* **The use-case text in `SETUP.md` doesn't fit this campaign.** It says recipients "have given us their email
  address" and "we do not buy, rent or scrape lists". **Don't submit it for a cold campaign.** Describe what you
  actually do: small-volume, one-to-one B2B outreach to businesses' published addresses, with one-click unsubscribe
  and automatic suppression. Expect AWS may say no.
* **The safer setup for cold outreach.** Send cold email from a normal mailbox (Google Workspace or Microsoft 365)
  on a **separate domain**, at low volume. Keep SES on exommerce.online for opted-in and transactional mail.
  eXoMail's safety features (suppression, throttling, sequences, approval) work the same whichever provider sends.
* **The law** (not legal advice):
  * Australia's Spam Act 2003 needs consent. Inferred consent can cover a business address that is conspicuously
    published, when the message is relevant to the person's role and the address isn't published with a "no spam"
    statement.
  * Every message must identify the sender and carry a working unsubscribe. eXoMail does both.
  * Recipients in the US (CAN-SPAM), the UK or the EU (PECR/GDPR) bring their own rules.

## 2. Recommendation: which domain to send cold email from

**Use a separate domain, not exommerce.online and not a subdomain of it.**

| Option | Protects exommerce.online? | Notes |
|---|---|---|
| `hello@exommerce.online` (root) | ❌ | Complaints and spam-trap hits land on the domain your website, invoices and normal mail depend on. |
| `hello@outreach.exommerce.online` (subdomain) | ⚠️ Partly | Gmail and others weigh the organisational domain too, and DMARC is evaluated against exommerce.online. A bad cold campaign still dents the main domain. |
| `hello@<separate look-alike domain>` | ✅ | For example `getexommerce.com` or `exommerce-team.com` (examples only; pick and register your own). Reputation is separate. Redirect its website to exommerce.online. |

With a separate domain:

1. Register it, set up a real mailbox on it (replies must reach a person), and wait 2–4 weeks before cold sends
   if you can. New domains are treated with suspicion.
2. Add the §3 records for the new domain: DKIM, custom MAIL FROM, SPF and DMARC.
3. Add it in eXoMail under Settings → Sending domains and click Verify.
4. **Links:** every email links to the eXoMail backend for unsubscribe and click/open tracking
   (`exomail.exommerce.online`), which ties the cold domain back to exommerce.online. For full separation, also
   serve the backend on a hostname of the cold domain (Caddy can serve both) and set `BASE_URL` to it. This is a
   follow-up; there's no per-campaign tracking domain yet.

If you stay on exommerce.online for the first 75, keep it very small (§4) and watch the numbers daily.

## 3. DNS records (exommerce.online; repeat for any other sending domain)

DNS is at Namecheap. **Don't touch the existing root MX record**: it receives `hello@exommerce.online`'s mail.

### 3.1 DKIM: SES Easy DKIM (required)

```bash
aws sesv2 get-email-identity --email-identity exommerce.online --region ap-southeast-2 \
  --query 'DkimAttributes.{Status:Status,Tokens:Tokens}'
```

Add **three** CNAME records, one per token:

| Type | Host (Namecheap) | Value |
|---|---|---|
| CNAME | `<token1>._domainkey` | `<token1>.dkim.amazonses.com` |
| CNAME | `<token2>._domainkey` | `<token2>.dkim.amazonses.com` |
| CNAME | `<token3>._domainkey` | `<token3>.dkim.amazonses.com` |

If the identity doesn't exist yet, create it first with 2048-bit keys:

```bash
aws sesv2 create-email-identity --email-identity exommerce.online \
  --dkim-signing-attributes NextSigningKeyLength=RSA_2048_BIT --region ap-southeast-2
```

### 3.2 Custom MAIL FROM + SPF (required for SPF alignment)

Bounces then come back to `bounce.exommerce.online`. SPF passes and aligns with the From domain (relaxed alignment),
without changing the root SPF record.

```bash
aws sesv2 put-email-identity-mail-from-attributes --email-identity exommerce.online \
  --mail-from-domain bounce.exommerce.online --behavior-on-mx-failure USE_DEFAULT_VALUE --region ap-southeast-2
```

| Type | Host | Value | Priority |
|---|---|---|---|
| MX | `bounce` | `feedback-smtp.ap-southeast-2.amazonses.com` | 10 |
| TXT | `bounce` | `v=spf1 include:amazonses.com ~all` | |

**Root SPF** (`@` TXT): leave it as your mailbox provider set it. SES doesn't need to be in it when a custom MAIL
FROM is used. Make sure there is **exactly one** `v=spf1` record at `@`, with no more than 10 DNS lookups.

### 3.3 DMARC (required by Gmail and Yahoo for bulk senders)

Start in monitoring mode. If a `_dmarc` record already exists, **edit it** instead of adding a second one.

| Type | Host | Value |
|---|---|---|
| TXT | `_dmarc` | `v=DMARC1; p=none; rua=mailto:dmarc@exommerce.online; adkim=r; aspf=r; fo=1` |

* Create the `dmarc@exommerce.online` mailbox or alias first, or point `rua` at a DMARC report service.
* After 2–4 weeks of reports that show only SES and your mailbox provider passing, move to
  `p=quarantine; pct=25`, then `pct=100`. Consider `p=reject` later.
* A subdomain such as `outreach.exommerce.online` inherits this policy unless it has its own `_dmarc.outreach` record.

### 3.4 What "done" looks like

| Check | Expected |
|---|---|
| `aws sesv2 get-email-identity …` | `VerifiedForSendingStatus: true`, `DkimAttributes.Status: SUCCESS`, `MailFromAttributes.MailFromDomainStatus: SUCCESS` |
| Test email to a Gmail address → "Show original" | `SPF: PASS`, `DKIM: PASS`, `DMARC: PASS` |
| eXoMail → Settings → Sending domains → Verify | verified |

## 4. Warm-up and limits for the first campaign (~75 contacts)

eXoMail's per-campaign defaults are 50 emails a day, 2 a minute, and a random 20–60 s gap. They count every email
of the sequence, follow-ups included. Suggested ramp per sending domain:

| Week | Max per day (all campaigns together) |
|---|---|
| 1 | 20–30 |
| 2 | 50 |
| 3 | 100 |
| 4+ | +50% a week while bounce < 2 % and complaints < 0.1 % |

* The daily limit is **per campaign**. Two campaigns at 50/day means 100/day from the domain, so run one at a time
  while warming up.
* Import with **MX check on**, and start with your best-fit rows (`fit=high`, personal inboxes rather than
  `info@`/`sales@`).
* Send a test to yourself (Gmail and Outlook) and check: inbox, not spam; merge tags; footer reason and address;
  one-click unsubscribe (Gmail shows "Unsubscribe" next to the sender).
* **Stop and investigate** (Pause the campaign) if, for one campaign:
  * hard bounces go over **2 %**;
  * any spam complaint arrives in the first 75;
  * replies say "who are you?" or "how did you get my address?".
* SES account limits for comparison: SES reviews an account at **5 % bounces or 0.1 % complaints** and may pause
  sending at **10 % / 0.5 %**. Gmail wants a spam rate under **0.3 %**, ideally under 0.1 %.
* Mark replies in eXoMail (campaign page → Mark as replied) so nobody who answered gets a follow-up.
* Keep follow-ups short and plain; two follow-ups (day 3, day 7) is plenty.

## 5. Checks to run

```bash
export AWS_REGION=ap-southeast-2
aws sesv2 get-account --query '{production:ProductionAccessEnabled,sending:SendingEnabled,quota:SendQuota,enforcement:EnforcementStatus}'
aws sesv2 get-email-identity --email-identity exommerce.online
aws sesv2 get-configuration-set-event-destinations --configuration-set-name exomail-default
aws sns list-subscriptions-by-topic --topic-arn "$SNS_TOPIC_ARN"   # the https endpoint must not be PendingConfirmation
```

```bash
dig +short TXT exommerce.online            # exactly one v=spf1
dig +short TXT _dmarc.exommerce.online     # v=DMARC1 …
dig +short MX bounce.exommerce.online      # 10 feedback-smtp.ap-southeast-2.amazonses.com.
dig +short TXT bounce.exommerce.online     # v=spf1 include:amazonses.com ~all
dig +short CNAME <token>._domainkey.exommerce.online   # <token>.dkim.amazonses.com.
```

* `production: false` means the account is still in the **sandbox**: it can only send to addresses verified in SES,
  at most 200 a day and 1 a second. Real campaigns need production access (see §1 before requesting it).
* `enforcement` must be `HEALTHY`.

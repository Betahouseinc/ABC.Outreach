# Set up your sending domain

Do this once for each domain you send from. You need access to your Amazon SES account and to wherever your domain's
DNS is managed (for example GoDaddy, Namecheap or Cloudflare).

## 1. Create the domain in Amazon SES

1. Connect your SES account first: eXomail → Settings → **Amazon SES account**.
2. Open the SES console in the **same region** you connected.
3. Choose Identities → Create identity → **Domain**, enter your domain, and keep Easy DKIM on.
4. Recommended: turn on **Custom MAIL FROM domain** and enter `bounce.yourdomain.com`. Use a subdomain that nothing else uses.

## 2. Add the DNS records

In eXomail, go to Settings → **Sending domains**, add the domain, and click **DNS records**. It lists the exact names and
values for your domain:

| For | Type | Name | Value | Needed? |
|---|---|---|---|---|
| DKIM (3 records) | CNAME | `<token>._domainkey.yourdomain.com` | `<token>.dkim.amazonses.com` | Required |
| MAIL FROM | MX, priority 10 | `bounce.yourdomain.com` | `feedback-smtp.<region>.amazonses.com` | Recommended |
| MAIL FROM | TXT | `bounce.yourdomain.com` | `v=spf1 include:amazonses.com ~all` | Recommended |
| DMARC | TXT | `_dmarc.yourdomain.com` | `v=DMARC1; p=none;` | Recommended |

Copy the values from eXomail, not from this table: the tokens are different for every domain.

* **Leave your existing email records alone.** Don't change the MX or SPF records on your main domain. They run your normal email.
* **Already have a DMARC record?** Keep it. A domain can have only one.
* **Name showing up twice?** Many DNS providers add your domain to the end of the name. Enter only the part before `.yourdomain.com`.
* **On Cloudflare**, set the DKIM records to **DNS only** (grey cloud).

## 3. Verify

Click **Check again** under DNS records until each one says Live, then click **Verify**. New records usually show within an
hour, but can take up to 72.

| Status | What to do |
|---|---|
| Not found | The record isn't live yet, or its name is wrong. Check for a doubled domain name. |
| Different value | Another record is already at that name, or the value has a typo. |
| Couldn't check | The DNS lookup failed. Try again in a minute. |
| Domain says "not in SES" | The domain isn't in the SES account and region you connected. Go back to step 1. |

## Before your first campaign

* Add your business postal address in Settings. It goes in every email footer.
* If SES says **sandbox**, request production access in the SES console. Until it's approved you can only send to verified addresses.
* Email only people who asked to hear from you. Amazon doesn't allow bought, rented or scraped lists.

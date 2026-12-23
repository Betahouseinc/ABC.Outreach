// Campaign sending: pre-flight checks, Test run, Send test, and the paced send loop.
//
// A campaign is sent by one loop at a time (claimCampaign gives it a run token). Before every send the loop re-reads
// the campaign and stops if a person paused or cancelled it. It sends at most daily_limit emails in any 24 hours,
// with a random gap between sends; when the limit is reached, or when the only work left is a soft-bounce retry or a
// follow-up that isn't due yet, the campaign goes to "waiting" and the scheduler (lib/scheduler.js) picks it up again
// at next_send_at. Only campaigns a person started (Send / Resume) or a step a person approved ever get there.
const crypto = require('crypto');
const { renderEmail, missingTags } = require('./render');
const { throttleOf, nextGap, averageGapMs } = require('./throttle');

const BATCH_SIZE = 25;
const MAX_RETRIES = 3;
const DAY_MS = 86_400_000;
// When the daily limit is hit but a slot frees up within this time, the loop waits for it instead of stopping,
// so on day 2+ sending keeps the same pace as day 1 rather than one email per scheduler tick.
const MAX_INLINE_WAIT_MS = 10 * 60_000;

// campaigns.last_error for a pause that isn't an error. The frontend shows these as information, not a failure.
const PAUSED_BY_USER = 'Paused by a team member.';
const PAUSED_BY_RESTART = 'Paused because the server restarted while sending.';

// The campaign as it should render for one step: Email 1 is the campaign; later steps swap in their subject / body.
function contentFor(campaign, stepNo, stepsByNo) {
  if (stepNo <= 1) return campaign;
  const s = stepsByNo.get(stepNo);
  if (!s) throw new Error(`Email ${stepNo} of this sequence no longer exists`);
  const subject = String(s.subject || '').trim() || `Re: ${campaign.subject}`;
  return { ...campaign, subject, html_body: s.html_body };
}

function domainOf(email) {
  return String(email || '').split('@')[1]?.trim().toLowerCase() || '';
}

function domainAllowed(domain, verified) {
  for (const d of verified) if (domain === d || domain.endsWith(`.${d}`)) return true;
  return false;
}

// More to send in the next 24 hours (the campaign's own daily limit counts) than SES will accept: it can still
// start, and pauses itself when SES says stop.
function quotaWarning(remaining, campaign, pending) {
  const toSend = Math.min(pending, throttleOf(campaign).daily);
  if (remaining === undefined || remaining === 0 || toSend <= remaining) return null;
  return `Amazon SES will accept about ${remaining.toLocaleString('en-US')} more emails in the current 24 hours, and this campaign will try to send ${toSend.toLocaleString('en-US')} in that time. It will pause when the limit is reached. Click Resume sending the next day to send the rest.`;
}

// accounts (optional): lib/awsAccounts — per-company SES connection status. Without it, every company is "house".
// billing (optional): lib/billing — says if a company's plan doesn't cover sending. Without it, nobody needs a plan.
function createSender({ store, mailer, config, accounts = null, billing = null, sleep = ms => new Promise(r => setTimeout(r, ms)), log = console, now = () => Date.now(), random = Math.random }) {

  // Everything that must be true before real mail goes out. Errors block a real send; warnings don't.
  async function preflight(orgId, campaign) {
    const errors = [];
    const warnings = [];
    const org = await store.getOrg(orgId);
    // Customer companies send through their own SES account (never ours). Nobody sends faster than their account allows.
    const acct = accounts ? await accounts.sendingStatus(orgId) : { house: true };

    // Every email must carry the sender's own postal address. Only our own (house) companies may fall back to
    // the server default, which is our address: a customer's email must never show it.
    const businessAddress = (org.business_address || (acct.house ? config.defaultBusinessAddress : '') || '').trim();
    if (!businessAddress) errors.push('Add your business postal address in Settings. It goes in every email footer.');
    if (acct.error) errors.push(acct.error);
    if (acct.sandbox) warnings.push('Your Amazon SES account is in the sandbox, so it can only send to addresses verified in SES. Request production access in the SES console.');
    if (acct.sendingPaused) errors.push('Amazon SES has paused sending for this account. Open the SES console → Account dashboard to see why.');
    else if (acct.remaining === 0) errors.push(`The Amazon SES limit of ${acct.dailyLimit.toLocaleString('en-US')} emails in 24 hours has been reached. Try again later: it frees up as earlier sends pass 24 hours.`);
    if (acct.underReview) warnings.push('Amazon SES has this account under review because of bounces or complaints. Sending more to a poor list can get it paused.');
    if (acct.limitsUnknown) warnings.push("Couldn't read the Amazon SES limits, so this campaign wasn't checked against the daily quota.");
    const planError = billing ? await billing.sendError(orgId) : null;
    if (planError) errors.push(planError);
    const rate = Math.min(config.sendRatePerSec, acct.maxSendRate || Infinity);

    const domain = domainOf(campaign.from_email);
    if (!domain) errors.push('The From email address is not valid.');
    else if (!domainAllowed(domain, await store.verifiedDomains(orgId))) {
      errors.push(`${domain} is not a verified sending domain. Add it in Settings → Sending domains and click Verify.`);
    }

    if (!String(campaign.recipient_reason || '').trim()) {
      errors.push('Say why people are getting this email (Edit → "Why they\'re receiving this"). It goes in the footer, e.g. "You\'re receiving this because {{company}} sells online and we help retailers like you."');
    }

    const sample = await store.firstRecipient(campaign.id, orgId);
    const keys = Object.keys((sample && sample.fields) || {});
    const missing = missingTags(campaign, keys);
    if (missing.length) errors.push(`These merge tags have no value: ${missing.map(t => `{{${t}}}`).join(', ')}. Add matching CSV columns or remove them.`);
    const steps = await store.getSteps(campaign.id, orgId);
    for (const st of steps) {
      const m = missingTags({ subject: st.subject, html_body: st.html_body }, keys);
      if (m.length) errors.push(`Email ${st.step_no}: these merge tags have no value: ${m.map(t => `{{${t}}}`).join(', ')}.`);
    }

    if (!config.appSecretIsSet) (config.dryRun ? warnings : errors).push('APP_SECRET is not set on the server, so unsubscribe links would stop working after a restart.');
    if (config.dryRun) warnings.push('Test mode is on: nothing will actually be sent.');
    return { errors, planError, warnings, org, businessAddress, sample, rate, steps, remaining: acct.remaining };
  }

  // How long the first email takes to reach everyone at this campaign's limits.
  function estimate(campaign, willSend, rate) {
    const t = throttleOf(campaign, rate);
    const firstDay = Math.min(willSend, t.daily);
    return {
      dailyLimit: t.daily,
      estimatedDays: Math.max(1, Math.ceil(willSend / t.daily)),
      estimatedMinutes: Math.ceil((firstDay * averageGapMs(t)) / 60_000),
    };
  }

  async function testRun(orgId, campaign) {
    const pf = await preflight(orgId, campaign);
    const { pending, suppressed } = await store.countSuppressedPending(campaign.id, orgId);
    const willSend = pending - suppressed;
    const overQuota = quotaWarning(pf.remaining, campaign, willSend);
    if (overQuota) pf.warnings.push(overQuota);
    let preview = null;
    if (pf.sample) {
      // No recipient id = no tracking: looking at the preview must not count as this person opening the email.
      const email = renderEmail({ campaign, recipient: { ...pf.sample, id: undefined }, org: pf.org, businessAddress: pf.businessAddress, baseUrl: config.baseUrl, secret: config.appSecret });
      preview = { to: pf.sample.email, subject: email.subject, html: email.html, text: email.text };
    } else {
      pf.errors.push('This campaign has no recipients yet.');
    }
    return {
      ok: pf.errors.length === 0,
      errors: pf.errors,
      warnings: pf.warnings,
      dryRun: config.dryRun,
      provider: config.provider,
      recipients: { pending, suppressed, willSend },
      ratePerSec: pf.rate,
      ...estimate(campaign, willSend, pf.rate),
      preview,
    };
  }

  // campaign: the content to send (see contentFor). Test sends (no recipient id) get "[TEST]" in the subject.
  async function sendOne({ campaign, org, businessAddress, recipient }) {
    const email = renderEmail({ campaign, recipient, org, businessAddress, baseUrl: config.baseUrl, secret: config.appSecret });
    for (let attempt = 0; ; attempt++) {
      try {
        return await mailer.send({
          orgId: org.id,
          fromName: campaign.from_name, fromEmail: campaign.from_email, to: recipient.email,
          subject: recipient.id ? email.subject : `[TEST] ${email.subject}`,
          html: email.html, text: email.text, unsubscribeUrl: email.unsubscribeUrl,
        });
      } catch (err) {
        if (mailer.classifyError(err) === 'retry' && attempt < MAX_RETRIES) {
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        throw err;
      }
    }
  }

  // stepNo: which email of the sequence to test (1 = the campaign itself).
  async function sendTest(orgId, campaign, emails, stepNo = 1) {
    const pf = await preflight(orgId, campaign);
    const errors = pf.errors.filter(e => e !== pf.planError); // test emails are free: only campaigns need a plan
    if (!config.dryRun && errors.length) return { ok: false, errors };
    let content;
    try { content = contentFor(campaign, stepNo, new Map(pf.steps.map(st => [st.step_no, st]))); } catch (err) { return { ok: false, errors: [err.message] }; }
    const suppressed = await store.suppressedSet(orgId, emails);
    const results = [];
    for (const to of emails) {
      if (suppressed.has(to.toLowerCase())) { results.push({ to, status: 'suppressed' }); continue; }
      const base = pf.sample || { email: to, name: '', fields: {} };
      try {
        const out = await sendOne({ campaign: content, org: pf.org, businessAddress: pf.businessAddress, recipient: { email: to, name: base.name, fields: base.fields } });
        if (out.messageId) await store.insertEvent({ org_id: orgId, campaign_id: campaign.id, recipient_id: null, message_id: out.messageId, email: to.toLowerCase(), type: 'send', detail: { test: true, step: stepNo } });
        results.push({ to, status: out.dryRun ? 'dry-run' : 'sent', messageId: out.messageId });
      } catch (err) {
        results.push({ to, status: 'failed', error: err.message });
      }
      await sleep(1000 / pf.rate);
    }
    return { ok: true, dryRun: config.dryRun, warnings: pf.warnings, results };
  }

  // Pause from inside the loop: only if this loop still owns the campaign (a person may have paused or cancelled it).
  async function pause(campaign, orgId, token, message) {
    await store.refreshCounts(campaign.id, orgId).catch(() => {});
    const ok = await store.updateCampaignIf(campaign.id, token, { status: 'paused', last_error: message });
    if (ok) log.error(`[exo-mail] campaign ${campaign.id} paused: ${message}`);
    return { paused: true, error: message };
  }

  // Send loops running in this process, by campaign id (the server runs as one instance, SETUP.md).
  // inFlight is true from the last ownership check until the recipient row is updated: while it is, the recipient
  // still looks pending in the database, so Resume must wait or it could send a second copy.
  const running = new Map();

  // The paced loop. Runs in the background after the API has already answered.
  async function runCampaign(orgId, campaign, { org, businessAddress, rate = config.sendRatePerSec, token = campaign.run_token || null }) {
    const t = throttleOf(campaign, rate);
    const run = { inFlight: false };
    running.set(campaign.id, run);
    const finish = patch => store.updateCampaignIf(campaign.id, token, patch);
    const stopped = async () => {
      await store.refreshCounts(campaign.id, orgId).catch(() => {});
      return { stopped: true };
    };
    const owns = async () => {
      const st = await store.getCampaignState(campaign.id);
      return !!st && st.status === 'sending' && (st.run_token || null) === token;
    };
    const seen = new Set();
    try {
      const steps = await store.getSteps(campaign.id, orgId);
      const stepsByNo = new Map(steps.map(s => [s.step_no, s]));
      const approved = steps.filter(s => s.approved_at);
      let { count: sentToday, oldest } = await store.sendsSince(campaign.id, new Date(now() - DAY_MS).toISOString());

      for (;;) {
        if (!(await owns())) return await stopped();
        const batch = (await store.dueRecipients(campaign.id, orgId, approved, BATCH_SIZE, new Date(now())))
          .filter(r => !seen.has(`${r.id}:${r.sendStep}`));
        if (!batch.length) break;
        const suppressed = await store.suppressedSet(orgId, batch.map(r => r.email));
        for (const r of batch) {
          seen.add(`${r.id}:${r.sendStep}`);
          if (suppressed.has(r.email.toLowerCase())) {
            await store.updateRecipient(r.id, { status: 'suppressed', next_attempt_at: null });
            continue;
          }
          // Daily limit: at most t.daily real sends in any rolling 24 hours.
          while (sentToday >= t.daily) {
            const freeAt = (oldest ? Date.parse(oldest) : now()) + DAY_MS; // when the oldest send leaves the window
            if (freeAt - now() <= MAX_INLINE_WAIT_MS) {
              await sleep(Math.max(0, freeAt - now()) + 1000);
              ({ count: sentToday, oldest } = await store.sendsSince(campaign.id, new Date(now() - DAY_MS).toISOString()));
              continue;
            }
            await store.refreshCounts(campaign.id, orgId);
            const at = new Date(freeAt).toISOString();
            await finish({ status: 'waiting', next_send_at: at, last_error: null });
            log.error(`[exo-mail] campaign ${campaign.id} reached its daily limit (${t.daily}); continues at ${at}`);
            return { waiting: true, nextSendAt: at };
          }
          // Checked before every send, so Pause / Cancel take effect at once.
          run.inFlight = true;
          if (!(await owns())) { run.inFlight = false; return await stopped(); }

          const started = now();
          try {
            const content = contentFor(campaign, r.sendStep, stepsByNo);
            const out = await sendOne({ campaign: content, org, businessAddress, recipient: r });
            const sentAt = new Date(now()).toISOString();
            const patch = { status: 'sent', step: r.sendStep, message_id: out.messageId || null, sent_at: sentAt, error_msg: null, next_attempt_at: null };
            if (r.sendStep === 1) patch.sequence_started_at = sentAt;
            await store.updateRecipient(r.id, patch);
            if (out.messageId) await store.insertEvent({ org_id: orgId, campaign_id: campaign.id, recipient_id: r.id, message_id: out.messageId, email: r.email.toLowerCase(), type: 'send', detail: { step: r.sendStep } });
            sentToday++;
            if (!oldest) oldest = sentAt;
          } catch (err) {
            const kind = mailer.classifyError(err);
            if (kind !== 'recipient') return await pause(campaign, orgId, token, `${err.name || 'Error'}: ${err.message}`);
            await store.updateRecipient(r.id, { status: 'failed', error_msg: err.message, next_attempt_at: null });
          } finally {
            run.inFlight = false;
          }
          const wait = nextGap(t, random) - (now() - started);
          if (wait > 0) await sleep(wait);
        }
        await store.refreshCounts(campaign.id, orgId);
      }
      await store.refreshCounts(campaign.id, orgId);
      const next = await store.nextDueAt(campaign.id, orgId, approved, new Date(now()));
      if (next) {
        await finish({ status: 'waiting', next_send_at: next, last_error: null });
        return { waiting: true, nextSendAt: next };
      }
      await finish({ status: 'sent', sent_at: new Date(now()).toISOString(), next_send_at: null });
      return { done: true };
    } catch (err) {
      return pause(campaign, orgId, token, `Unexpected error: ${err.message}`);
    } finally {
      if (running.get(campaign.id) === run) running.delete(campaign.id);
    }
  }

  // A paused loop may still be finishing the email it is on; never start a second loop until it has.
  const stillStopping = campaignId => !!(running.get(campaignId) || {}).inFlight;

  // Called by POST /pause: a sending or waiting campaign stops before its next email.
  async function pauseCampaign(orgId, campaignId, message = PAUSED_BY_USER) {
    const paused = await store.pauseCampaign(orgId, campaignId, message);
    if (!paused) return { status: 409, error: 'This campaign is not sending.' };
    await store.refreshCounts(campaignId, orgId).catch(() => {});
    return { status: 200 };
  }

  // Claims the campaign (moving it from one of fromStatuses to "sending") and starts the loop in the background.
  // Returns null if someone else claimed it first, else the loop's promise.
  async function claimAndStart(orgId, campaign, pf, fromStatuses) {
    const token = crypto.randomUUID();
    const claimed = await store.claimCampaign(orgId, campaign.id, fromStatuses, token);
    if (!claimed) return null;
    return { done: runCampaign(orgId, claimed, { org: pf.org, businessAddress: pf.businessAddress, rate: pf.rate, token }) };
  }

  // Called by POST /send (a person clicked Send or Resume). Returns an error, or starts the loop and returns at once.
  async function startCampaign(orgId, campaign) {
    if (config.dryRun) return { status: 400, error: 'Test mode is on, so nothing would be sent. Use Test run to check the campaign, or ask your admin to switch sending to live.' };
    if (!['draft', 'paused'].includes(campaign.status)) return { status: 400, error: `Campaign is ${campaign.status}` };
    const pf = await preflight(orgId, campaign);
    if (pf.errors.length) return { status: 400, error: pf.errors.join(' '), errors: pf.errors };
    const pending = await store.countPending(campaign.id, orgId);
    const approved = pf.steps.filter(s => s.approved_at);
    if (!pending && !(await store.nextDueAt(campaign.id, orgId, approved, new Date(now())))) return { status: 400, error: 'Nothing left to send' };
    if (stillStopping(campaign.id)) return { status: 409, error: 'This campaign is still stopping. Try again in a few seconds.' };
    const started = await claimAndStart(orgId, campaign, pf, ['draft', 'paused']);
    if (!started) return { status: 409, error: 'Campaign is already sending' };
    return { status: 200, pending, warning: quotaWarning(pf.remaining, campaign, pending), done: started.done };
  }

  // Called by the scheduler for a "waiting" campaign whose next_send_at has come. Re-checks everything first.
  async function continueCampaign(orgId, campaign) {
    if (config.dryRun) return { skipped: 'dry run' };
    const pf = await preflight(orgId, campaign);
    if (pf.errors.length) {
      await store.pauseCampaign(orgId, campaign.id, `Paused before continuing: ${pf.errors.join(' ')}`);
      return { paused: true, errors: pf.errors };
    }
    if (stillStopping(campaign.id)) return { skipped: 'still stopping' };
    const started = await claimAndStart(orgId, campaign, pf, ['waiting']);
    return started || { skipped: 'already claimed' };
  }

  return { preflight, testRun, sendTest, runCampaign, startCampaign, continueCampaign, pauseCampaign };
}

module.exports = { createSender, domainOf, domainAllowed, contentFor, PAUSED_BY_USER, PAUSED_BY_RESTART };

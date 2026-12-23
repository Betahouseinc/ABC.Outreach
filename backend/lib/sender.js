// Campaign sending: pre-flight checks, Test run, Send test, and the paced send loop.
const { renderEmail, missingTags } = require('./render');

const BATCH_SIZE = 50;
const MAX_RETRIES = 3;

// campaigns.last_error for a pause that isn't an error. The frontend shows these as information, not a failure.
const PAUSED_BY_USER = 'Paused by a team member.';
const PAUSED_BY_RESTART = 'Paused because the server restarted while sending.';

function domainOf(email) {
  return String(email || '').split('@')[1]?.trim().toLowerCase() || '';
}

function domainAllowed(domain, verified) {
  for (const d of verified) if (domain === d || domain.endsWith(`.${d}`)) return true;
  return false;
}

// Bigger than what's left of the SES daily quota: it can still start, and pauses itself when SES says stop.
function quotaWarning(remaining, toSend) {
  if (remaining === undefined || remaining === 0 || toSend <= remaining) return null;
  return `Amazon SES will accept about ${remaining.toLocaleString('en-US')} more emails in the current 24 hours, and this campaign has ${toSend.toLocaleString('en-US')} to send. It will pause when the limit is reached. Click Resume sending the next day to send the rest.`;
}

// accounts (optional): lib/awsAccounts — per-company SES connection status. Without it, every company is "house".
function createSender({ store, mailer, config, accounts = null, sleep = ms => new Promise(r => setTimeout(r, ms)), log = console }) {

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
    const rate = Math.min(config.sendRatePerSec, acct.maxSendRate || Infinity);

    const domain = domainOf(campaign.from_email);
    if (!domain) errors.push('The From email address is not valid.');
    else if (config.provider === 'ses' && !domainAllowed(domain, await store.verifiedDomains(orgId))) {
      errors.push(`${domain} is not a verified sending domain. Add it in Settings → Sending domains and click Verify.`);
    }

    const sample = await store.firstRecipient(campaign.id, orgId);
    const missing = missingTags(campaign, Object.keys((sample && sample.fields) || {}));
    if (missing.length) errors.push(`These merge tags have no value: ${missing.map(t => `{{${t}}}`).join(', ')}. Add matching CSV columns or remove them.`);

    if (!config.appSecretIsSet) (config.dryRun ? warnings : errors).push('APP_SECRET is not set on the server, so unsubscribe links would stop working after a restart.');
    if (config.dryRun) warnings.push('Test mode is on: nothing will actually be sent.');
    return { errors, warnings, org, businessAddress, sample, rate, remaining: acct.remaining };
  }

  async function testRun(orgId, campaign) {
    const pf = await preflight(orgId, campaign);
    const { pending, suppressed } = await store.countSuppressedPending(campaign.id, orgId);
    const willSend = pending - suppressed;
    const overQuota = quotaWarning(pf.remaining, await store.countPending(campaign.id, orgId) - suppressed);
    if (overQuota) pf.warnings.push(overQuota);
    let preview = null;
    if (pf.sample) {
      const email = renderEmail({ campaign, recipient: pf.sample, org: pf.org, businessAddress: pf.businessAddress, baseUrl: config.baseUrl, secret: config.appSecret });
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
      estimatedMinutes: Math.ceil(willSend / pf.rate / 60),
      preview,
    };
  }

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

  async function sendTest(orgId, campaign, emails) {
    const pf = await preflight(orgId, campaign);
    if (!config.dryRun && pf.errors.length) return { ok: false, errors: pf.errors };
    const suppressed = await store.suppressedSet(orgId, emails);
    const results = [];
    for (const to of emails) {
      if (suppressed.has(to.toLowerCase())) { results.push({ to, status: 'suppressed' }); continue; }
      const base = pf.sample || { email: to, name: '', fields: {} };
      try {
        const out = await sendOne({ campaign, org: pf.org, businessAddress: pf.businessAddress, recipient: { email: to, name: base.name, fields: base.fields } });
        if (out.messageId) await store.insertEvent({ org_id: orgId, campaign_id: campaign.id, recipient_id: null, message_id: out.messageId, email: to.toLowerCase(), type: 'send', detail: { test: true } });
        results.push({ to, status: out.dryRun ? 'dry-run' : 'sent', messageId: out.messageId });
      } catch (err) {
        results.push({ to, status: 'failed', error: err.message });
      }
      await sleep(1000 / pf.rate);
    }
    return { ok: true, dryRun: config.dryRun, warnings: pf.warnings, results };
  }

  async function pause(campaign, orgId, message) {
    await store.refreshCounts(campaign.id, orgId).catch(() => {});
    await store.updateCampaign(campaign.id, { status: 'paused', last_error: message });
    log.error(`[exo-mail] campaign ${campaign.id} paused: ${message}`);
    return { paused: true, error: message };
  }

  // Send loops running in this process, by campaign id. The server runs as one instance (SETUP.md), so this is
  // every loop there is. Pause sets `stop`, which the loop checks before each email.
  const running = new Map();

  // The paced loop. Runs in the background after the API has already answered.
  async function runCampaign(orgId, campaign, { org, businessAddress, rate = config.sendRatePerSec }) {
    const interval = 1000 / rate;
    const run = { stop: false };
    running.set(campaign.id, run);
    let afterId = null;
    try {
      for (;;) {
        const batch = await store.pendingBatch(campaign.id, orgId, afterId, BATCH_SIZE);
        if (!batch.length) break;
        const suppressed = await store.suppressedSet(orgId, batch.map(r => r.email));
        for (const r of batch) {
          // Paused: stop before the next email. Everything sent so far is already recorded.
          if (run.stop) {
            await store.refreshCounts(campaign.id, orgId).catch(() => {});
            return { stopped: true };
          }
          afterId = r.id;
          if (suppressed.has(r.email.toLowerCase())) {
            await store.updateRecipient(r.id, { status: 'suppressed' });
            continue;
          }
          const started = Date.now();
          try {
            const out = await sendOne({ campaign, org, businessAddress, recipient: r });
            await store.updateRecipient(r.id, { status: 'sent', message_id: out.messageId || null, sent_at: new Date().toISOString(), error_msg: null });
            if (out.messageId) await store.insertEvent({ org_id: orgId, campaign_id: campaign.id, recipient_id: r.id, message_id: out.messageId, email: r.email.toLowerCase(), type: 'send', detail: null });
          } catch (err) {
            const kind = mailer.classifyError(err);
            if (kind !== 'recipient') return await pause(campaign, orgId, `${err.name || 'Error'}: ${err.message}`);
            await store.updateRecipient(r.id, { status: 'failed', error_msg: err.message });
          }
          const wait = interval - (Date.now() - started);
          if (wait > 0) await sleep(wait);
        }
        await store.refreshCounts(campaign.id, orgId);
      }
      await store.refreshCounts(campaign.id, orgId);
      // Every recipient has been handled, so the campaign is sent even if a pause arrived after the last email.
      await store.updateCampaign(campaign.id, { status: 'sent', sent_at: new Date().toISOString() });
      return { done: true };
    } catch (err) {
      return pause(campaign, orgId, `Unexpected error: ${err.message}`);
    } finally {
      if (running.get(campaign.id) === run) running.delete(campaign.id);
    }
  }

  // Called by POST /pause. Marks the campaign paused, then tells its loop to stop before the next email.
  async function pauseCampaign(orgId, campaignId) {
    const paused = await store.pauseCampaign(orgId, campaignId, PAUSED_BY_USER);
    if (!paused) return { status: 409, error: 'This campaign is not sending.' };
    const run = running.get(campaignId);
    if (run) run.stop = true;
    return { status: 200 };
  }

  // Called by POST /send. Returns an error, or starts the loop and returns immediately.
  async function startCampaign(orgId, campaign) {
    if (config.dryRun) return { status: 400, error: 'Test mode is on, so nothing would be sent. Use Test run to check the campaign, or ask your admin to switch sending to live.' };
    if (!['draft', 'paused'].includes(campaign.status)) return { status: 400, error: `Campaign is ${campaign.status}` };
    const pf = await preflight(orgId, campaign);
    if (pf.errors.length) return { status: 400, error: pf.errors.join(' '), errors: pf.errors };
    const pending = await store.countPending(campaign.id, orgId);
    if (!pending) return { status: 400, error: 'No pending recipients' };
    // A paused loop finishes the email it is on before it stops; never run two loops for one campaign.
    if (running.has(campaign.id)) return { status: 409, error: 'This campaign is still stopping. Try again in a few seconds.' };
    const claimed = await store.claimCampaign(orgId, campaign.id, ['draft', 'paused']);
    if (!claimed) return { status: 409, error: 'Campaign is already sending' };
    const done = runCampaign(orgId, claimed, { org: pf.org, businessAddress: pf.businessAddress, rate: pf.rate });
    return { status: 200, pending, warning: quotaWarning(pf.remaining, pending), done };
  }

  return { preflight, testRun, sendTest, runCampaign, startCampaign, pauseCampaign };
}

module.exports = { createSender, domainOf, domainAllowed, PAUSED_BY_USER, PAUSED_BY_RESTART };

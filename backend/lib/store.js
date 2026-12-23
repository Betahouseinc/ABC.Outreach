// Supabase data access used by the sender and the SES webhook.
// Kept in one place so tests can swap in an in-memory fake.
const db = require('../db');

// Statuses that mean SES accepted the message (at least once).
const ACCEPTED = ['sent', 'delivered', 'soft_bounced', 'bounced', 'complained', 'unsubscribed', 'replied'];
const RECIPIENT_STATUSES = ['pending', 'sent', 'delivered', 'soft_bounced', 'bounced', 'complained', 'unsubscribed', 'replied', 'suppressed', 'failed', 'cancelled'];

function check({ data, error }) {
  if (error) throw new Error(error.message);
  return data;
}

module.exports = {
  ACCEPTED,
  RECIPIENT_STATUSES,

  async getOrg(orgId) {
    return check(await db.from('organizations').select('id, name, business_address').eq('id', orgId).single());
  },

  async getCampaign(orgId, id) {
    const { data } = await db.from('campaigns').select('*').eq('id', id).eq('org_id', orgId).maybeSingle();
    return data;
  },

  // Atomically move a campaign into "sending" so a double click can't start two senders.
  // token identifies this send loop: a loop stops as soon as the campaign's run_token isn't its own.
  async claimCampaign(orgId, id, fromStatuses, token = null) {
    const rows = check(await db.from('campaigns').update({ status: 'sending', last_error: null, next_send_at: null, run_token: token })
      .eq('id', id).eq('org_id', orgId).in('status', fromStatuses).select());
    return rows && rows[0] ? rows[0] : null;
  },

  // At startup no send loop is running yet, so any campaign still marked "sending" lost its loop in a restart.
  // Pausing it lets the owner resume: only recipients still pending are sent.
  async pauseInterruptedSends(message) {
    return check(await db.from('campaigns').update({ status: 'paused', last_error: message })
      .eq('status', 'sending').select('id')) || [];
  },

  async updateCampaign(id, patch) {
    check(await db.from('campaigns').update(patch).eq('id', id));
  },

  // Read before every send: the loop carries on only while the campaign is still "sending" under its token.
  async getCampaignState(id) {
    const { data } = await db.from('campaigns').select('status, run_token').eq('id', id).maybeSingle();
    return data;
  },

  // Updates only if the campaign is still sending under this loop's token (never overwrites a pause or cancel).
  async updateCampaignIf(id, token, patch) {
    let q = db.from('campaigns').update(patch).eq('id', id).eq('status', 'sending');
    q = token ? q.eq('run_token', token) : q.is('run_token', null);
    const rows = check(await q.select('id'));
    return !!(rows && rows.length);
  },

  // A person pauses or cancels from the app. The send loop notices before its next send.
  async pauseCampaign(orgId, id, message) {
    const rows = check(await db.from('campaigns').update({ status: 'paused', last_error: message, next_send_at: null })
      .eq('id', id).eq('org_id', orgId).in('status', ['sending', 'waiting']).select());
    return rows && rows[0] ? rows[0] : null;
  },

  async cancelCampaign(orgId, id) {
    const rows = check(await db.from('campaigns').update({ status: 'cancelled', next_send_at: null })
      .eq('id', id).eq('org_id', orgId).in('status', ['sending', 'waiting', 'paused']).select());
    if (!rows || !rows[0]) return null;
    check(await db.from('recipients').update({ status: 'cancelled', next_attempt_at: null })
      .eq('campaign_id', id).eq('org_id', orgId).in('status', ['pending', 'soft_bounced']));
    return rows[0];
  },

  // Campaigns whose daily limit has reset, or whose retries / follow-ups are due.
  async campaignsDue(nowIso) {
    return check(await db.from('campaigns').select('*').eq('status', 'waiting').lte('next_send_at', nowIso).limit(50)) || [];
  },

  // Real (non-test) sends of this campaign strictly after sinceIso, and the time of the oldest one.
  async sendsSince(campaignId, sinceIso) {
    const { count, error } = await db.from('events').select('id', { count: 'exact', head: true })
      .eq('campaign_id', campaignId).eq('type', 'send').not('recipient_id', 'is', null).gt('created_at', sinceIso);
    if (error) throw new Error(error.message);
    const first = check(await db.from('events').select('created_at')
      .eq('campaign_id', campaignId).eq('type', 'send').not('recipient_id', 'is', null).gt('created_at', sinceIso)
      .order('created_at', { ascending: true }).limit(1)) || [];
    return { count: count || 0, oldest: first[0] ? first[0].created_at : null };
  },

  async getSteps(campaignId, orgId) {
    return check(await db.from('campaign_steps').select('*').eq('campaign_id', campaignId).eq('org_id', orgId)
      .order('step_no', { ascending: true })) || [];
  },

  // Up to `limit` recipients with something due now, each with sendStep = the step to send:
  // new recipients (step 1), soft-bounce retries (same step again), then approved follow-up steps.
  async dueRecipients(campaignId, orgId, approvedSteps, limit, now = new Date()) {
    const out = [];
    const base = () => db.from('recipients').select('*').eq('campaign_id', campaignId).eq('org_id', orgId)
      .order('id', { ascending: true }).limit(limit - out.length);
    out.push(...(check(await base().eq('status', 'pending')) || []).map(r => ({ ...r, sendStep: 1 })));
    if (out.length < limit) {
      const rows = check(await base().eq('status', 'soft_bounced').lte('next_attempt_at', now.toISOString())) || [];
      out.push(...rows.map(r => ({ ...r, sendStep: Math.max(1, r.step || 1) })));
    }
    for (const s of approvedSteps) {
      if (out.length >= limit) break;
      const cutoff = new Date(now.getTime() - s.delay_days * 86_400_000).toISOString();
      const rows = check(await base().in('status', ['sent', 'delivered']).eq('step', s.step_no - 1)
        .is('replied_at', null).lte('sequence_started_at', cutoff)) || [];
      out.push(...rows.map(r => ({ ...r, sendStep: s.step_no })));
    }
    return out;
  },

  // When this campaign next has something to send (ISO string), or null if it's finished.
  async nextDueAt(campaignId, orgId, approvedSteps, now = new Date()) {
    const times = [];
    const first = async (q, col) => {
      const rows = check(await q.order(col, { ascending: true }).limit(1)) || [];
      return rows[0] ? rows[0][col] : null;
    };
    const base = cols => db.from('recipients').select(cols).eq('campaign_id', campaignId).eq('org_id', orgId);
    if (await first(base('id').eq('status', 'pending'), 'id')) times.push(now.getTime());
    const retry = await first(base('next_attempt_at').eq('status', 'soft_bounced').not('next_attempt_at', 'is', null), 'next_attempt_at');
    if (retry) times.push(Date.parse(retry));
    for (const s of approvedSteps) {
      const start = await first(base('sequence_started_at').in('status', ['sent', 'delivered']).eq('step', s.step_no - 1)
        .is('replied_at', null).not('sequence_started_at', 'is', null), 'sequence_started_at');
      if (start) times.push(Date.parse(start) + s.delay_days * 86_400_000);
    }
    if (!times.length) return null;
    return new Date(Math.max(now.getTime(), Math.min(...times))).toISOString();
  },

  async refreshCounts(campaignId, orgId) {
    const count = async (statuses) => {
      const { count: n, error } = await db.from('recipients').select('id', { count: 'exact', head: true })
        .eq('campaign_id', campaignId).eq('org_id', orgId).in('status', statuses);
      if (error) throw new Error(error.message);
      return n || 0;
    };
    const sent_count = await count(ACCEPTED);
    const failed_count = await count(['failed']);
    await this.updateCampaign(campaignId, { sent_count, failed_count });
    return { sent_count, failed_count };
  },

  // Keyset pagination on id, so marking rows as sent never shifts the next page.
  async pendingBatch(campaignId, orgId, afterId, limit) {
    let q = db.from('recipients').select('*').eq('campaign_id', campaignId).eq('org_id', orgId)
      .eq('status', 'pending').order('id', { ascending: true }).limit(limit);
    if (afterId) q = q.gt('id', afterId);
    return check(await q) || [];
  },

  async getRecipient(id) {
    const { data } = await db.from('recipients').select('*').eq('id', id).maybeSingle();
    return data;
  },

  async updateRecipient(id, patch) {
    check(await db.from('recipients').update(patch).eq('id', id));
  },

  // Only moves forward from the given statuses (a late Delivery must not undo a Bounce).
  async updateRecipientIf(id, fromStatuses, patch) {
    check(await db.from('recipients').update(patch).eq('id', id).in('status', fromStatuses));
  },

  async statusCounts(campaignId, orgId) {
    const out = {};
    for (const s of RECIPIENT_STATUSES) {
      const { count } = await db.from('recipients').select('id', { count: 'exact', head: true })
        .eq('campaign_id', campaignId).eq('org_id', orgId).eq('status', s);
      out[s] = count || 0;
    }
    return out;
  },

  async firstRecipient(campaignId, orgId) {
    const { data } = await db.from('recipients').select('*').eq('campaign_id', campaignId).eq('org_id', orgId)
      .order('id', { ascending: true }).limit(1);
    return data && data[0] ? data[0] : null;
  },

  async suppressedSet(orgId, emails) {
    if (!emails.length) return new Set();
    const rows = check(await db.from('suppressions').select('email').eq('org_id', orgId).in('email', emails.map(e => e.toLowerCase())));
    return new Set((rows || []).map(r => r.email));
  },

  // Exact at any size (a count query, no rows fetched).
  async countPending(campaignId, orgId) {
    const { count, error } = await db.from('recipients').select('id', { count: 'exact', head: true })
      .eq('campaign_id', campaignId).eq('org_id', orgId).eq('status', 'pending');
    if (error) throw new Error(error.message);
    return count || 0;
  },

  async countSuppressedPending(campaignId, orgId) {
    // Used by Test run to report how many pending addresses will be skipped. Paged: Supabase returns at most 1000 rows.
    let pending = 0, suppressed = 0;
    for (let after = null; ;) {
      const rows = await this.pendingBatch(campaignId, orgId, after, 1000);
      if (!rows.length) return { pending, suppressed };
      after = rows[rows.length - 1].id;
      const chunks = [];
      for (let i = 0; i < rows.length; i += 200) chunks.push(rows.slice(i, i + 200).map(r => r.email));
      const sets = await Promise.all(chunks.map(emails => this.suppressedSet(orgId, emails)));
      pending += rows.length;
      chunks.forEach((emails, i) => { suppressed += emails.filter(e => sets[i].has(e.toLowerCase())).length; });
    }
  },

  async addSuppression(orgId, email, reason, detail = null) {
    check(await db.from('suppressions').upsert(
      { org_id: orgId, email: email.toLowerCase(), reason, detail },
      { onConflict: 'org_id,email', ignoreDuplicates: true }
    ));
  },

  // SNS delivers at least once: used to ignore a bounce we've already counted.
  async eventExists(messageId, type, email) {
    const { data } = await db.from('events').select('id').eq('message_id', messageId).eq('type', type).eq('email', email).limit(1);
    return !!(data && data.length);
  },

  // Make sure a finished or waiting campaign runs again by `at` (soft-bounce retry, newly approved step).
  // Paused, cancelled and draft campaigns are left alone: a person restarts those.
  async wakeCampaign(id, at) {
    check(await db.from('campaigns').update({ status: 'waiting', next_send_at: at }).eq('id', id).eq('status', 'sent'));
    check(await db.from('campaigns').update({ next_send_at: at }).eq('id', id).eq('status', 'waiting').gt('next_send_at', at));
    check(await db.from('campaigns').update({ next_send_at: at }).eq('id', id).eq('status', 'waiting').is('next_send_at', null));
  },

  async insertEvent(row) {
    check(await db.from('events').insert(row));
  },

  // The "send" event written at send time links an SES message id back to its org / campaign / recipient.
  async findSendEvent(messageId) {
    const { data } = await db.from('events').select('org_id, campaign_id, recipient_id, email')
      .eq('message_id', messageId).eq('type', 'send').limit(1);
    return data && data[0] ? data[0] : null;
  },

  // Replied people get nothing more from any of this company's campaigns. Returns the recipient rows changed.
  async markReplied(orgId, emails, campaignId) {
    const now = new Date().toISOString();
    const rows = [];
    for (let i = 0; i < emails.length; i += 200) {
      const chunk = emails.slice(i, i + 200);
      rows.push(...(check(await db.from('recipients').update({ status: 'replied', replied_at: now, next_attempt_at: null })
        .eq('org_id', orgId).in('email', chunk).in('status', ['pending', 'sent', 'delivered', 'soft_bounced']).select('id, email, campaign_id')) || []));
    }
    for (const r of rows) await this.insertEvent({ org_id: orgId, campaign_id: r.campaign_id, recipient_id: r.id, message_id: null, email: r.email.toLowerCase(), type: 'reply', detail: { markedFrom: campaignId } });
    return rows;
  },

  async verifiedDomains(orgId) {
    const rows = check(await db.from('sender_domains').select('domain').eq('org_id', orgId).eq('status', 'verified')) || [];
    return new Set(rows.map(r => r.domain));
  },
};

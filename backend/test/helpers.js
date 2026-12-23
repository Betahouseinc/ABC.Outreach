// In-memory stand-in for lib/store.js, plus a recording mailer.
function fakeStore({ org = { id: 'org1', name: 'Acme', business_address: '1 Main St, Sydney' }, recipients = [], suppressed = [], domains = ['example.com'] } = {}) {
  const s = {
    org,
    campaigns: {},
    recipients: recipients.map(r => ({ status: 'pending', fields: {}, ...r })),
    suppressions: suppressed.map(e => ({ org_id: org.id, email: e, reason: 'manual' })),
    events: [],
    steps: [],
    domains: new Set(domains),
    clock: () => Date.now(), // timestamps written by the fake (event created_at); tests can move it

    async getOrg() { return s.org; },
    async getCampaign(orgId, id) { return s.campaigns[id] || null; },
    async claimCampaign(orgId, id, from, token = null) {
      const c = s.campaigns[id];
      if (!c || !from.includes(c.status)) return null;
      Object.assign(c, { status: 'sending', run_token: token, last_error: null, next_send_at: null });
      return { ...c };
    },
    async getCampaignState(id) { const c = s.campaigns[id]; return c ? { status: c.status, run_token: c.run_token || null } : null; },
    async updateCampaignIf(id, token, patch) {
      const c = s.campaigns[id];
      if (!c || c.status !== 'sending' || (c.run_token || null) !== token) return false;
      Object.assign(c, patch);
      return true;
    },
    async pauseCampaign(orgId, id, message) {
      const c = s.campaigns[id];
      if (!c || !['sending', 'waiting'].includes(c.status)) return null;
      Object.assign(c, { status: 'paused', last_error: message, next_send_at: null });
      return { ...c };
    },
    async cancelCampaign(orgId, id) {
      const c = s.campaigns[id];
      if (!c || !['sending', 'waiting', 'paused'].includes(c.status)) return null;
      Object.assign(c, { status: 'cancelled', next_send_at: null });
      s.recipients.filter(r => r.campaign_id === id && ['pending', 'soft_bounced'].includes(r.status)).forEach(r => { r.status = 'cancelled'; });
      return { ...c };
    },
    async campaignsDue(nowIso) { return Object.values(s.campaigns).filter(c => c.status === 'waiting' && c.next_send_at && c.next_send_at <= nowIso).map(c => ({ org_id: org.id, ...c })); },
    async pauseInterruptedSends(message) {
      const hit = Object.values(s.campaigns).filter(c => c.status === 'sending');
      hit.forEach(c => Object.assign(c, { status: 'paused', last_error: message }));
      return hit.map(c => ({ id: c.id }));
    },
    async sendsSince(campaignId, sinceIso) {
      const sends = s.events.filter(e => e.campaign_id === campaignId && e.type === 'send' && e.recipient_id && e.created_at > sinceIso)
        .sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
      return { count: sends.length, oldest: sends[0] ? sends[0].created_at : null };
    },
    async getSteps(campaignId) { return s.steps.filter(x => x.campaign_id === campaignId).sort((a, b) => a.step_no - b.step_no).map(x => ({ ...x })); },
    async dueRecipients(campaignId, orgId, approved, limit, now = new Date()) {
      const mine = s.recipients.filter(r => r.campaign_id === campaignId).sort((a, b) => (a.id < b.id ? -1 : 1));
      const out = mine.filter(r => r.status === 'pending').map(r => ({ ...r, sendStep: 1 }));
      out.push(...mine.filter(r => r.status === 'soft_bounced' && r.next_attempt_at && r.next_attempt_at <= now.toISOString()).map(r => ({ ...r, sendStep: Math.max(1, r.step || 1) })));
      for (const st of approved) {
        const cutoff = new Date(now.getTime() - st.delay_days * 86_400_000).toISOString();
        out.push(...mine.filter(r => ['sent', 'delivered'].includes(r.status) && (r.step || 0) === st.step_no - 1 && !r.replied_at && r.sequence_started_at && r.sequence_started_at <= cutoff)
          .map(r => ({ ...r, sendStep: st.step_no })));
      }
      return out.slice(0, limit);
    },
    async nextDueAt(campaignId, orgId, approved, now = new Date()) {
      const mine = s.recipients.filter(r => r.campaign_id === campaignId);
      const times = [];
      if (mine.some(r => r.status === 'pending')) times.push(now.getTime());
      mine.filter(r => r.status === 'soft_bounced' && r.next_attempt_at).forEach(r => times.push(Date.parse(r.next_attempt_at)));
      for (const st of approved) {
        mine.filter(r => ['sent', 'delivered'].includes(r.status) && (r.step || 0) === st.step_no - 1 && !r.replied_at && r.sequence_started_at)
          .forEach(r => times.push(Date.parse(r.sequence_started_at) + st.delay_days * 86_400_000));
      }
      return times.length ? new Date(Math.max(now.getTime(), Math.min(...times))).toISOString() : null;
    },
    async updateCampaign(id, patch) { Object.assign(s.campaigns[id] || (s.campaigns[id] = { id }), patch); },
    async refreshCounts(campaignId) {
      const mine = s.recipients.filter(r => r.campaign_id === campaignId);
      const out = { sent_count: mine.filter(r => ['sent', 'delivered', 'bounced', 'complained'].includes(r.status)).length, failed_count: mine.filter(r => r.status === 'failed').length };
      await s.updateCampaign(campaignId, out);
      return out;
    },
    async pendingBatch(campaignId, orgId, afterId, limit) {
      return s.recipients.filter(r => r.campaign_id === campaignId && r.status === 'pending' && (!afterId || r.id > afterId))
        .sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, limit).map(r => ({ ...r }));
    },
    async getRecipient(id) { const r = s.recipients.find(x => x.id === id); return r ? { ...r } : null; },
    async updateRecipient(id, patch) { Object.assign(s.recipients.find(r => r.id === id), patch); },
    async updateRecipientIf(id, from, patch) {
      const r = s.recipients.find(x => x.id === id);
      if (r && from.includes(r.status)) Object.assign(r, patch);
    },
    async firstRecipient(campaignId) { return s.recipients.filter(r => r.campaign_id === campaignId).sort((a, b) => (a.id < b.id ? -1 : 1))[0] || null; },
    async suppressedSet(orgId, emails) {
      const all = new Set(s.suppressions.filter(x => x.org_id === orgId).map(x => x.email));
      return new Set(emails.map(e => e.toLowerCase()).filter(e => all.has(e)));
    },
    async countPending(campaignId) { return s.recipients.filter(r => r.campaign_id === campaignId && r.status === 'pending').length; },
    async countSuppressedPending(campaignId, orgId) {
      const pending = s.recipients.filter(r => r.campaign_id === campaignId && r.status === 'pending');
      const set = await s.suppressedSet(orgId, pending.map(r => r.email));
      return { pending: pending.length, suppressed: pending.filter(r => set.has(r.email)).length };
    },
    async addSuppression(orgId, email, reason, detail) {
      if (!s.suppressions.some(x => x.org_id === orgId && x.email === email)) s.suppressions.push({ org_id: orgId, email, reason, detail });
    },
    async insertEvent(row) { s.events.push({ created_at: new Date(s.clock()).toISOString(), ...row }); },
    async eventExists(messageId, type, email) { return s.events.some(e => e.message_id === messageId && e.type === type && e.email === email); },
    async wakeCampaign(id, at) {
      const c = s.campaigns[id];
      if (!c) return;
      if (c.status === 'sent') Object.assign(c, { status: 'waiting', next_send_at: at });
      else if (c.status === 'waiting' && (!c.next_send_at || c.next_send_at > at)) c.next_send_at = at;
    },
    async findSendEvent(messageId) { return s.events.find(e => e.message_id === messageId && e.type === 'send') || null; },
    async verifiedDomains() { return s.domains; },
  };
  return s;
}

function fakeMailer({ failFor = {}, dryRun = false } = {}) {
  const m = {
    sent: [],
    async send(msg) {
      const err = failFor[msg.to];
      if (err) {
        if (typeof err === 'function') { const e = err(); if (e) throw e; }
        else throw err;
      }
      m.sent.push(msg);
      return dryRun ? { messageId: null, dryRun: true } : { messageId: `msg-${m.sent.length}` };
    },
    classifyError: require('../lib/mailer').classifyError,
  };
  return m;
}

const baseConfig = {
  baseUrl: 'https://api.test',
  appSecret: 'test-secret',
  appSecretIsSet: true,
  dryRun: false,
  provider: 'ses',
  sendRatePerSec: 10,
  defaultBusinessAddress: '',
};

module.exports = { fakeStore, fakeMailer, baseConfig };

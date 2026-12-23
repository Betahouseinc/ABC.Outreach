// Follow-up steps (Email 2, Email 3, ...) and replies. A step only ever sends after a person approves it.
const express = require('express');
const router = express.Router();
const db = require('../db');
const store = require('../lib/store');
const { validateStep } = require('../lib/sequence');
const { missingTags } = require('../lib/render');
const { EMAIL_RE } = require('../lib/csv');

async function loadCampaign(req, res) {
  const { data } = await db.from('campaigns').select('*').eq('id', req.params.id).eq('org_id', req.orgId).maybeSingle();
  if (!data) res.status(404).json({ error: 'Campaign not found' });
  return data;
}

// How many recipients are lined up for step n (they have had step n-1, haven't replied, bounced or unsubscribed).
async function eligibleFor(campaignId, orgId, n) {
  const { count } = await db.from('recipients').select('id', { count: 'exact', head: true })
    .eq('campaign_id', campaignId).eq('org_id', orgId).in('status', ['sent', 'delivered']).eq('step', n - 1).is('replied_at', null);
  return count || 0;
}

router.get('/:id/steps', async (req, res) => {
  try {
    const campaign = await loadCampaign(req, res);
    if (!campaign) return;
    const steps = await store.getSteps(campaign.id, req.orgId);
    for (const s of steps) s.eligible = await eligibleFor(campaign.id, req.orgId, s.step_no);
    res.json({ steps });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create or edit step n (not while it's approved).
router.put('/:id/steps/:n', async (req, res) => {
  try {
    const campaign = await loadCampaign(req, res);
    if (!campaign) return;
    if (campaign.status === 'cancelled') return res.status(400).json({ error: 'This campaign is cancelled' });
    const steps = await store.getSteps(campaign.id, req.orgId);
    const v = validateStep(steps, Number(req.params.n), req.body);
    if (v.error) return res.status(400).json({ error: v.error });
    const { data, error } = await db.from('campaign_steps')
      .upsert({ ...v.fields, org_id: req.orgId, campaign_id: campaign.id }, { onConflict: 'campaign_id,step_no' }).select().single();
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Remove the last step, if it isn't approved and nobody has received it.
router.delete('/:id/steps/:n', async (req, res) => {
  try {
    const campaign = await loadCampaign(req, res);
    if (!campaign) return;
    const n = Number(req.params.n);
    const steps = await store.getSteps(campaign.id, req.orgId);
    const step = steps.find(s => s.step_no === n);
    if (!step) return res.status(404).json({ error: 'Step not found' });
    if (step.approved_at) return res.status(400).json({ error: `Withdraw the approval of Email ${n} first` });
    if (steps.some(s => s.step_no > n)) return res.status(400).json({ error: `Remove the later emails first` });
    const { count } = await db.from('recipients').select('id', { count: 'exact', head: true })
      .eq('campaign_id', campaign.id).eq('org_id', req.orgId).gte('step', n);
    if (count) return res.status(400).json({ error: `Email ${n} has already gone to ${count} people` });
    const { error } = await db.from('campaign_steps').delete().eq('id', step.id).eq('org_id', req.orgId);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// A person approves step n. Only then does the scheduler send it, to each recipient once their delay is up.
router.post('/:id/steps/:n/approve', async (req, res) => {
  try {
    const campaign = await loadCampaign(req, res);
    if (!campaign) return;
    if (campaign.status === 'cancelled') return res.status(400).json({ error: 'This campaign is cancelled' });
    const n = Number(req.params.n);
    const steps = await store.getSteps(campaign.id, req.orgId);
    const step = steps.find(s => s.step_no === n);
    if (!step) return res.status(404).json({ error: 'Step not found' });
    if (n > 2 && !steps.find(s => s.step_no === n - 1 && s.approved_at)) return res.status(400).json({ error: `Approve Email ${n - 1} first` });
    const sample = await store.firstRecipient(campaign.id, req.orgId);
    const missing = missingTags({ subject: step.subject, html_body: step.html_body }, Object.keys((sample && sample.fields) || {}));
    if (missing.length) return res.status(400).json({ error: `Email ${n}: these merge tags have no value: ${missing.map(t => `{{${t}}}`).join(', ')}` });

    const { data, error } = await db.from('campaign_steps').update({ approved_at: new Date().toISOString(), approved_by: req.user.id })
      .eq('id', step.id).eq('org_id', req.orgId).select().single();
    if (error) return res.status(500).json({ error: error.message });
    // A finished or waiting campaign re-checks soon and sends this step to anyone whose delay is already up.
    await store.wakeCampaign(campaign.id, new Date().toISOString());
    res.json({ ...data, eligible: await eligibleFor(campaign.id, req.orgId, n) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Withdraw approval: step n (and any later step) stops going out. People who already got it keep it.
router.post('/:id/steps/:n/unapprove', async (req, res) => {
  try {
    const campaign = await loadCampaign(req, res);
    if (!campaign) return;
    const n = Number(req.params.n);
    const { error } = await db.from('campaign_steps').update({ approved_at: null, approved_by: null })
      .eq('campaign_id', campaign.id).eq('org_id', req.orgId).gte('step_no', n);
    if (error) return res.status(500).json({ error: error.message });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Mark people as replied: no further emails in any of this company's campaigns.
router.post('/:id/replied', async (req, res) => {
  try {
    const campaign = await loadCampaign(req, res);
    if (!campaign) return;
    const emails = [...new Set((req.body.emails || []).map(e => String(e).trim().toLowerCase()).filter(Boolean))];
    if (!emails.length || emails.length > 1000) return res.status(400).json({ error: 'Enter between 1 and 1000 email addresses' });
    const bad = emails.filter(e => !EMAIL_RE.test(e));
    if (bad.length) return res.status(400).json({ error: `Not valid: ${bad.slice(0, 5).join(', ')}` });
    const rows = await store.markReplied(req.orgId, emails, campaign.id);
    res.json({ updated: rows.length, notFound: emails.filter(e => !rows.some(r => r.email.toLowerCase() === e)) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;

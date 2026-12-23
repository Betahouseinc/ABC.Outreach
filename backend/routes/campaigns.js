const express = require('express');
const router = express.Router();
const { randomUUID: uuidv4 } = require('crypto');
const multer = require('multer');
const db = require('../db');
const { parseRecipients, EMAIL_RE } = require('../lib/csv');
const { campaignSettings } = require('../lib/throttle');
const { slugify } = require('../lib/render');
const store = require('../lib/store');
const { mxStatus, planImport } = require('../lib/importer');

// Someone in a campaign with one of these statuses has been (or is being) emailed.
const CONTACTED_STATUSES = ['sending', 'waiting', 'paused', 'sent'];

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

router.get('/', async (req, res) => {
  const { data, error } = await db.from('campaigns').select('*').eq('org_id', req.orgId).order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.get('/:id', async (req, res) => {
  const { data, error } = await db.from('campaigns').select('*').eq('id', req.params.id).eq('org_id', req.orgId).single();
  if (error) return res.status(404).json({ error: 'Not found' });
  res.json(data);
});

router.get('/:id/recipients', async (req, res) => {
  const { page = 1, limit = 50, status } = req.query;
  const from = (Number(page) - 1) * Number(limit);
  const to = from + Number(limit) - 1;

  let query = db.from('recipients').select('*', { count: 'exact' }).eq('campaign_id', req.params.id).eq('org_id', req.orgId);
  if (status) query = query.eq('status', status);
  query = query.range(from, to);

  const { data, error, count } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json({ recipients: data, total: count, page: Number(page), limit: Number(limit) });
});

router.post('/', async (req, res) => {
  const { name, subject, from_name, from_email, template_id, html_body } = req.body;
  if (!name || !subject || !from_name || !from_email || !html_body)
    return res.status(400).json({ error: 'name, subject, from_name, from_email, html_body required' });

  const settings = campaignSettings(req.body);
  if (settings.error) return res.status(400).json({ error: settings.error });
  const extra = settings.fields;
  if ((extra.min_gap_seconds ?? 20) > (extra.max_gap_seconds ?? 60)) return res.status(400).json({ error: 'The maximum gap must be at least the minimum gap' });

  const id = uuidv4();
  const { data, error } = await db.from('campaigns').insert({ slug: slugify(name), ...extra, id, org_id: req.orgId, name, subject, from_name, from_email, template_id: template_id || null, status: 'draft', html_body }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Edit a campaign that hasn't gone out yet (draft or paused).
router.put('/:id', async (req, res) => {
  const { data: campaign } = await db.from('campaigns').select('status, min_gap_seconds, max_gap_seconds').eq('id', req.params.id).eq('org_id', req.orgId).maybeSingle();
  if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
  if (!['draft', 'paused'].includes(campaign.status)) return res.status(400).json({ error: `A ${campaign.status} campaign can't be edited. Pause it first.` });

  const settings = campaignSettings(req.body);
  if (settings.error) return res.status(400).json({ error: settings.error });
  const minGap = settings.fields.min_gap_seconds ?? campaign.min_gap_seconds ?? 20;
  const maxGap = settings.fields.max_gap_seconds ?? campaign.max_gap_seconds ?? 60;
  if (maxGap < minGap) return res.status(400).json({ error: 'The maximum gap must be at least the minimum gap' });

  const fields = { ...settings.fields };
  for (const k of ['name', 'subject', 'from_name', 'from_email', 'html_body']) {
    if (req.body[k] === undefined) continue;
    const v = String(req.body[k]).trim();
    if (!v) return res.status(400).json({ error: `${k.replace('_', ' ')} can't be empty` });
    fields[k] = v;
  }
  if (fields.from_email && !EMAIL_RE.test(fields.from_email.toLowerCase())) return res.status(400).json({ error: 'From email is not a valid address' });
  if (req.body.template_id !== undefined) fields.template_id = req.body.template_id || null;

  const { data, error } = await db.from('campaigns').update(fields).eq('id', req.params.id).eq('org_id', req.orgId).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.post('/:id/upload-recipients', upload.single('file'), async (req, res) => {
  try {
    const campaignId = req.params.id;
    const { data: campaign } = await db.from('campaigns').select('id, status').eq('id', campaignId).eq('org_id', req.orgId).single();
    if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
    if (!['draft', 'paused'].includes(campaign.status)) return res.status(400).json({ error: `Campaign is ${campaign.status}` });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const parsed = parseRecipients(req.file.buffer.toString('utf-8'));
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const emails = parsed.rows.map(r => r.email);

    // Already in this campaign (paged: Supabase caps a select at 1000 rows).
    const inCampaign = new Set();
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from('recipients').select('email').eq('campaign_id', campaignId).eq('org_id', req.orgId).range(from, from + 999);
      if (error) return res.status(500).json({ error: error.message });
      data.forEach(r => inCampaign.add(r.email.toLowerCase()));
      if (data.length < 1000) break;
    }

    // Suppressed (unsubscribed, bounced, complained, added by hand), and already in another campaign that has gone out.
    const suppressed = new Set();
    const contactedElsewhere = new Set();
    for (let i = 0; i < emails.length; i += 200) {
      const chunk = emails.slice(i, i + 200);
      (await store.suppressedSet(req.orgId, chunk)).forEach(e => suppressed.add(e));
      const { data, error } = await db.from('recipients').select('email, campaign_id').eq('org_id', req.orgId).in('email', chunk).neq('campaign_id', campaignId);
      if (error) return res.status(500).json({ error: error.message });
      const ids = [...new Set(data.map(r => r.campaign_id))];
      if (!ids.length) continue;
      const { data: live, error: e2 } = await db.from('campaigns').select('id').eq('org_id', req.orgId).in('id', ids).in('status', CONTACTED_STATUSES);
      if (e2) return res.status(500).json({ error: e2.message });
      const liveIds = new Set(live.map(c => c.id));
      data.filter(r => liveIds.has(r.campaign_id)).forEach(r => contactedElsewhere.add(r.email.toLowerCase()));
    }

    const checkMx = req.body.check_mx === 'true';
    const mx = checkMx ? await mxStatus(emails.map(e => e.split('@')[1])) : null;
    const plan = planImport(parsed.rows, { inCampaign, suppressed, contactedElsewhere, includeContacted: req.body.include_contacted === 'true', mx });

    const rows = plan.add.map(r => ({ id: uuidv4(), campaign_id: campaignId, org_id: req.orgId, email: r.email, name: r.name, fields: r.fields }));
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await db.from('recipients').insert(rows.slice(i, i + 500));
      // 23505: unique (campaign, email), from migration 010. Two uploads to one campaign at once.
      if (error && error.code === '23505') return res.status(409).json({ error: 'Some of these addresses were added by another upload at the same time. Upload the file again: addresses already in the campaign are skipped.' });
      if (error) return res.status(500).json({ error: error.message });
    }

    const { count } = await db.from('recipients').select('*', { count: 'exact', head: true }).eq('campaign_id', campaignId).eq('org_id', req.orgId);
    await db.from('campaigns').update({ total_recipients: count }).eq('id', campaignId).eq('org_id', req.orgId);

    const duplicates = parsed.duplicates + plan.counts.duplicates;
    res.json({
      added: rows.length,
      total: count,
      skipped: { invalid: parsed.invalid, duplicates, suppressed: plan.counts.suppressed }, // kept for older clients
      summary: {
        imported: rows.length,
        duplicates,
        invalid: parsed.invalid,
        suppressed: plan.counts.suppressed,
        already_contacted: plan.counts.already_contacted,
        no_mx: plan.counts.no_mx,
        mx_unknown: plan.counts.mx_unknown,
        mx_checked: checkMx,
      },
      no_mx_domains: plan.noMxDomains.slice(0, 50),
      notice: parsed.notice,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id', async (req, res) => {
  const { data: campaign } = await db.from('campaigns').select('status').eq('id', req.params.id).eq('org_id', req.orgId).maybeSingle();
  if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
  if (campaign.status === 'sending') return res.status(409).json({ error: 'This campaign is sending. Wait until it finishes or pauses.' });
  const { error } = await db.from('campaigns').delete().eq('id', req.params.id).eq('org_id', req.orgId);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

module.exports = router;

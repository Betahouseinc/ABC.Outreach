const express = require('express');
const router = express.Router();
const { randomUUID: uuidv4 } = require('crypto');
const multer = require('multer');
const db = require('../db');
const { parseRecipients, EMAIL_RE } = require('../lib/csv');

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

  const id = uuidv4();
  const { data, error } = await db.from('campaigns').insert({ id, org_id: req.orgId, name, subject, from_name, from_email, template_id: template_id || null, status: 'draft', html_body }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Edit a campaign that hasn't gone out yet (draft or paused).
router.put('/:id', async (req, res) => {
  const { data: campaign } = await db.from('campaigns').select('status').eq('id', req.params.id).eq('org_id', req.orgId).maybeSingle();
  if (!campaign) return res.status(404).json({ error: 'Campaign not found' });
  if (!['draft', 'paused'].includes(campaign.status)) return res.status(400).json({ error: `A ${campaign.status} campaign can't be edited` });

  const fields = {};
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

    // Skip addresses already in this campaign (paged: Supabase caps a select at 1000 rows).
    const existing = new Set();
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from('recipients').select('email').eq('campaign_id', campaignId).eq('org_id', req.orgId).range(from, from + 999);
      if (error) return res.status(500).json({ error: error.message });
      data.forEach(r => existing.add(r.email.toLowerCase()));
      if (data.length < 1000) break;
    }
    const fresh = parsed.rows.filter(r => !existing.has(r.email));

    // Skip addresses on this company's suppression list (unsubscribed, bounced, complained), so they never
    // count as recipients. The send loop checks the list again before every batch.
    const suppressed = new Set();
    for (let i = 0; i < fresh.length; i += 200) {
      const { data, error } = await db.from('suppressions').select('email').eq('org_id', req.orgId).in('email', fresh.slice(i, i + 200).map(r => r.email));
      if (error) return res.status(500).json({ error: error.message });
      data.forEach(r => suppressed.add(r.email.toLowerCase()));
    }
    const rows = fresh.filter(r => !suppressed.has(r.email))
      .map(r => ({ id: uuidv4(), campaign_id: campaignId, org_id: req.orgId, email: r.email, name: r.name, fields: r.fields }));

    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await db.from('recipients').insert(rows.slice(i, i + 500));
      // 23505: unique (campaign, email), from migration 010. Two uploads to one campaign at once.
      if (error && error.code === '23505') return res.status(409).json({ error: 'Some of these addresses were added by another upload at the same time. Upload the file again: addresses already in the campaign are skipped.' });
      if (error) return res.status(500).json({ error: error.message });
    }

    const { count } = await db.from('recipients').select('*', { count: 'exact', head: true }).eq('campaign_id', campaignId).eq('org_id', req.orgId);
    await db.from('campaigns').update({ total_recipients: count }).eq('id', campaignId).eq('org_id', req.orgId);

    res.json({
      added: rows.length,
      total: count,
      skipped: { invalid: parsed.invalid, duplicates: parsed.duplicates + (parsed.rows.length - fresh.length), suppressed: suppressed.size },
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

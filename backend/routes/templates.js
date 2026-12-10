const express = require('express');
const router = express.Router();
const { randomUUID: uuidv4 } = require('crypto');
const db = require('../db');
const { seedTemplates } = require('../templates');

// Every route here is scoped to req.orgId (set by orgMiddleware). The backend uses the service key, which
// bypasses RLS, so these org_id filters are what keep one company out of another's templates.

// Starter templates are seeded per org with "tpl_" ids (see templates.js). They are never changed: editing one saves a copy.
const isBuiltIn = id => String(id).startsWith('tpl_');

// Campaigns that haven't finished. Saving a template never changes them; POST /:id/apply does, on request.
const UNFINISHED = ['draft', 'paused', 'sending'];
// The campaign edit route allows only these. A sending campaign keeps the email it started with until it pauses.
const APPLICABLE = ['draft', 'paused'];

const LIMITS = { name: 200, category: 100, subject: 998 };

// Validates name / category / subject / html_body. Returns { fields } or { error }.
function readFields(body = {}) {
  const fields = {};
  for (const k of ['name', 'subject', 'html_body']) {
    const v = typeof body[k] === 'string' ? body[k].trim() : '';
    if (!v) return { error: `${k === 'html_body' ? 'HTML body' : k[0].toUpperCase() + k.slice(1)} is required` };
    fields[k] = k === 'html_body' ? body[k] : v;
  }
  fields.category = typeof body.category === 'string' ? body.category.trim() : '';
  for (const [k, max] of Object.entries(LIMITS)) {
    if (fields[k].length > max) return { error: `${k[0].toUpperCase() + k.slice(1)} is too long (max ${max} characters)` };
  }
  return { fields };
}

async function findTemplate(orgId, id) {
  const { data, error } = await db.from('templates').select('*').eq('id', id).eq('org_id', orgId).maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

router.get('/', async (req, res) => {
  try {
    await seedTemplates(db, req.orgId);
  } catch (err) {
    console.error(`[templates] seeding starters for org ${req.orgId} failed:`, err.message);
    return res.status(500).json({ error: err.message });
  }
  const { data, error } = await db.from('templates').select('*').eq('org_id', req.orgId).order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.get('/:id', async (req, res) => {
  const { data, error } = await db.from('templates').select('*').eq('id', req.params.id).eq('org_id', req.orgId).single();
  if (error) return res.status(404).json({ error: 'Not found' });
  res.json(data);
});

router.post('/', async (req, res) => {
  const { fields, error: invalid } = readFields(req.body);
  if (invalid) return res.status(400).json({ error: invalid });
  const { data, error } = await db.from('templates').insert({ id: uuidv4(), org_id: req.orgId, ...fields }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// Update a custom template in place. Starter templates are refused: the client saves a copy instead.
router.put('/:id', async (req, res) => {
  if (isBuiltIn(req.params.id)) {
    return res.status(409).json({ error: 'Starter templates can’t be changed. Save your edits as a copy instead.', builtin: true });
  }
  const { fields, error: invalid } = readFields(req.body);
  if (invalid) return res.status(400).json({ error: invalid });
  // org_id is never taken from the body, and the filter means another org's id matches no row.
  const { data, error } = await db.from('templates').update(fields).eq('id', req.params.id).eq('org_id', req.orgId).select();
  if (error) return res.status(500).json({ error: error.message });
  if (!data || !data.length) return res.status(404).json({ error: 'Template not found' });
  res.json(data[0]);
});

// Copy a template (starter or custom) into the caller's org as a new custom template, named "<name> (copy)".
// The body may carry edited fields, so "edit a starter template → Save" creates the copy in one call.
router.post('/:id/duplicate', async (req, res) => {
  try {
    const source = await findTemplate(req.orgId, req.params.id);
    if (!source) return res.status(404).json({ error: 'Template not found' });
    const body = req.body || {};
    const merged = {
      name: body.name !== undefined ? body.name : `${source.name} (copy)`,
      category: body.category !== undefined ? body.category : source.category,
      subject: body.subject !== undefined ? body.subject : source.subject,
      html_body: body.html_body !== undefined ? body.html_body : source.html_body,
    };
    const { fields, error: invalid } = readFields(merged);
    if (invalid) return res.status(400).json({ error: invalid });
    const { data, error } = await db.from('templates').insert({ id: uuidv4(), org_id: req.orgId, ...fields }).select().single();
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Unfinished campaigns that were built from this template.
router.get('/:id/usage', async (req, res) => {
  try {
    if (!(await findTemplate(req.orgId, req.params.id))) return res.status(404).json({ error: 'Template not found' });
    const { data, error } = await db.from('campaigns').select('id, name, status, subject')
      .eq('org_id', req.orgId).eq('template_id', req.params.id).in('status', UNFINISHED).order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    res.json({ campaigns: data || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Push the template's current HTML (and, if asked, its subject) to chosen campaigns.
// Only draft or paused campaigns of this org that were built from this template are changed. The status check
// is in the UPDATE itself, so a campaign that starts sending in the meantime is skipped, not changed mid-send.
router.post('/:id/apply', async (req, res) => {
  try {
    const ids = req.body && req.body.campaign_ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(x => typeof x === 'string' && x)) {
      return res.status(400).json({ error: 'campaign_ids must be a list of 1–100 campaign ids' });
    }
    const template = await findTemplate(req.orgId, req.params.id);
    if (!template) return res.status(404).json({ error: 'Template not found' });

    const patch = { html_body: template.html_body };
    if (req.body.include_subject) patch.subject = template.subject;
    const { data, error } = await db.from('campaigns').update(patch)
      .eq('org_id', req.orgId).eq('template_id', template.id).in('id', ids).in('status', APPLICABLE).select('id');
    if (error) return res.status(500).json({ error: error.message });
    const updated = (data || []).map(c => c.id);
    res.json({ updated, skipped: ids.filter(id => !updated.includes(id)) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id', async (req, res) => {
  if (isBuiltIn(req.params.id)) return res.status(409).json({ error: 'Starter templates can’t be deleted.' });
  const { data, error } = await db.from('templates').delete().eq('id', req.params.id).eq('org_id', req.orgId).select('id');
  if (error) return res.status(500).json({ error: error.message });
  if (!data || !data.length) return res.status(404).json({ error: 'Template not found' });
  res.json({ success: true });
});

module.exports = router;
module.exports.isBuiltIn = isBuiltIn;

// Template routes: edit, duplicate (starter → copy), usage, apply to campaigns, and tenant isolation.
// The Supabase client is swapped for an in-memory fake, so nothing reaches a database.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const { fakeDb } = require('./fakeSupabase');

const ORG_A = 'org-a', ORG_B = 'org-b';
let tables;
const db = fakeDb(tables = {});
require.cache[require.resolve('../db')] = { id: require.resolve('../db'), filename: require.resolve('../db'), loaded: true, exports: db };
const router = require('../routes/templates');

const app = express();
app.use(express.json());
app.use((req, res, next) => { req.orgId = req.headers['x-org']; next(); }); // stands in for auth + orgMiddleware
app.use('/api/templates', router);

let server, base;
test.before(() => new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); }); }));
test.after(() => server.close());

function reset() {
  const old = '2026-01-01T00:00:00.000Z';
  tables.templates = [
    { id: 'tpl_welcome', org_id: ORG_A, name: 'Welcome Email', category: 'Onboarding', subject: 'Hi {{first_name}}', html_body: '<p>Welcome</p>', created_at: old, updated_at: old },
    { id: 'custom-a', org_id: ORG_A, name: 'Mine', category: 'Custom', subject: 'Old subject', html_body: '<p>old</p>', created_at: old, updated_at: old },
    { id: 'custom-b', org_id: ORG_B, name: 'Theirs', category: 'Custom', subject: 'B subject', html_body: '<p>b</p>', created_at: old, updated_at: old },
  ];
  tables.campaigns = [
    { id: 'c-draft', org_id: ORG_A, template_id: 'custom-a', status: 'draft', name: 'Draft', subject: 'Old subject', html_body: '<p>old</p>', created_at: old },
    { id: 'c-paused', org_id: ORG_A, template_id: 'custom-a', status: 'paused', name: 'Paused', subject: 'Old subject', html_body: '<p>old</p>', created_at: old },
    { id: 'c-sending', org_id: ORG_A, template_id: 'custom-a', status: 'sending', name: 'Sending', subject: 'Old subject', html_body: '<p>old</p>', created_at: old },
    { id: 'c-sent', org_id: ORG_A, template_id: 'custom-a', status: 'sent', name: 'Sent', subject: 'Old subject', html_body: '<p>old</p>', created_at: old },
    { id: 'c-b', org_id: ORG_B, template_id: 'custom-b', status: 'draft', name: 'B draft', subject: 'B subject', html_body: '<p>b</p>', created_at: old },
  ];
}
test.beforeEach(reset);

const call = (method, path, org, body) => fetch(`${base}/api/templates${path}`, {
  method, headers: { 'Content-Type': 'application/json', 'x-org': org }, body: body ? JSON.stringify(body) : undefined,
}).then(async r => ({ status: r.status, body: await r.json() }));

const edited = { name: 'Mine v2', category: 'Marketing', subject: 'Hello {{first_name}}', html_body: '<p>new {{offer}}</p>' };
const tpl = id => tables.templates.find(t => t.id === id);
const camp = id => tables.campaigns.find(c => c.id === id);

test('editing a custom template updates the same row, touches updated_at, and leaves campaigns alone', async () => {
  const before = tables.templates.length;
  const r = await call('PUT', '/custom-a', ORG_A, edited);
  assert.equal(r.status, 200);
  assert.equal(r.body.id, 'custom-a');
  assert.equal(tables.templates.length, before, 'no new row');
  assert.deepEqual({ ...tpl('custom-a'), created_at: undefined, updated_at: undefined }, { id: 'custom-a', org_id: ORG_A, ...edited, created_at: undefined, updated_at: undefined });
  assert.ok(tpl('custom-a').updated_at > tpl('custom-a').created_at);
  for (const c of tables.campaigns.filter(c => c.org_id === ORG_A)) assert.equal(c.html_body, '<p>old</p>', `${c.id} unchanged`);
});

test('edit cannot move a template to another org', async () => {
  const r = await call('PUT', '/custom-a', ORG_A, { ...edited, org_id: ORG_B });
  assert.equal(r.status, 200);
  assert.equal(tpl('custom-a').org_id, ORG_A);
});

test('edit validates required fields', async () => {
  for (const k of ['name', 'subject', 'html_body']) {
    const r = await call('PUT', '/custom-a', ORG_A, { ...edited, [k]: '  ' });
    assert.equal(r.status, 400, k);
  }
  assert.equal(tpl('custom-a').name, 'Mine');
});

test('starter templates cannot be edited in place', async () => {
  const r = await call('PUT', '/tpl_welcome', ORG_A, edited);
  assert.equal(r.status, 409);
  assert.equal(r.body.builtin, true);
  assert.equal(tpl('tpl_welcome').name, 'Welcome Email');
});

test('editing a starter template saves a new custom copy in the caller’s org', async () => {
  const before = tables.templates.length;
  const r = await call('POST', '/tpl_welcome/duplicate', ORG_A, { ...edited, name: 'Welcome Email (copy)' });
  assert.equal(r.status, 200);
  assert.equal(tables.templates.length, before + 1);
  assert.ok(!r.body.id.startsWith('tpl_'));
  assert.equal(r.body.org_id, ORG_A);
  assert.equal(r.body.name, 'Welcome Email (copy)');
  assert.equal(r.body.html_body, edited.html_body);
  assert.equal(tpl('tpl_welcome').html_body, '<p>Welcome</p>', 'original untouched');
});

test('Duplicate with no body copies everything and names it "(copy)"', async () => {
  const r = await call('POST', '/custom-a/duplicate', ORG_A, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.name, 'Mine (copy)');
  assert.equal(r.body.subject, 'Old subject');
  assert.equal(r.body.org_id, ORG_A);
  assert.notEqual(r.body.id, 'custom-a');
});

test('another org’s template: edit, duplicate, usage, apply and delete are all blocked', async () => {
  assert.equal((await call('PUT', '/custom-b', ORG_A, edited)).status, 404);
  assert.equal(tpl('custom-b').name, 'Theirs');
  assert.equal((await call('POST', '/custom-b/duplicate', ORG_A, {})).status, 404);
  assert.equal(tables.templates.filter(t => t.org_id === ORG_A).length, 2);
  assert.equal((await call('GET', '/custom-b', ORG_A)).status, 404);
  assert.equal((await call('GET', '/custom-b/usage', ORG_A)).status, 404);
  assert.equal((await call('POST', '/custom-b/apply', ORG_A, { campaign_ids: ['c-b'] })).status, 404);
  assert.equal(camp('c-b').html_body, '<p>b</p>');
  assert.equal((await call('DELETE', '/custom-b', ORG_A)).status, 404);
  assert.ok(tpl('custom-b'));
});

test('usage lists unfinished campaigns only', async () => {
  const r = await call('GET', '/custom-a/usage', ORG_A);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.campaigns.map(c => c.id).sort(), ['c-draft', 'c-paused', 'c-sending']);
});

test('apply pushes HTML to draft/paused campaigns only; subject only when asked', async () => {
  await call('PUT', '/custom-a', ORG_A, edited);
  const r = await call('POST', '/custom-a/apply', ORG_A, { campaign_ids: ['c-draft', 'c-sending', 'c-sent', 'c-b'] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.updated, ['c-draft']);
  assert.deepEqual(r.body.skipped.sort(), ['c-b', 'c-sending', 'c-sent']);
  assert.equal(camp('c-draft').html_body, edited.html_body);
  assert.equal(camp('c-draft').subject, 'Old subject');
  assert.equal(camp('c-sending').html_body, '<p>old</p>');
  assert.equal(camp('c-sent').html_body, '<p>old</p>');
  assert.equal(camp('c-b').html_body, '<p>b</p>');

  const r2 = await call('POST', '/custom-a/apply', ORG_A, { campaign_ids: ['c-paused'], include_subject: true });
  assert.deepEqual(r2.body.updated, ['c-paused']);
  assert.equal(camp('c-paused').subject, edited.subject);
});

test('apply validates campaign_ids', async () => {
  for (const body of [{}, { campaign_ids: [] }, { campaign_ids: 'c-draft' }, { campaign_ids: [1] }]) {
    assert.equal((await call('POST', '/custom-a/apply', ORG_A, body)).status, 400);
  }
});

test('starter templates cannot be deleted; custom ones can', async () => {
  assert.equal((await call('DELETE', '/tpl_welcome', ORG_A)).status, 409);
  assert.ok(tpl('tpl_welcome'));
  assert.equal((await call('DELETE', '/custom-a', ORG_A)).status, 200);
  assert.equal(tpl('custom-a'), undefined);
});

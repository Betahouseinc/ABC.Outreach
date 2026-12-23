// Recipient upload: skips invalid, duplicate (in the file and already in the campaign) and suppressed addresses.
// The Supabase client is swapped for an in-memory fake, so nothing reaches a database.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { fakeDb } = require('./fakeSupabase');

const tables = {};
const db = fakeDb(tables);
const dbPath = require.resolve('../db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: db };
const router = require('../routes/campaigns');

const app = express();
app.use((req, res, next) => { req.orgId = req.headers['x-org']; next(); });
app.use('/api/campaigns', router);
app.use(require('../lib/apiErrors').apiErrors);

let server, base;
test.before(() => new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); }); }));
test.after(() => server.close());

test.beforeEach(() => {
  tables.campaigns = [{ id: 'c1', org_id: 'org-a', status: 'draft' }, { id: 'c2', org_id: 'org-a', status: 'sent' }];
  tables.recipients = [{ id: 'old', campaign_id: 'c1', org_id: 'org-a', email: 'already@test.com', name: '', fields: {} }];
  tables.suppressions = [
    { org_id: 'org-a', email: 'gone@test.com', reason: 'unsubscribe' },
    { org_id: 'org-b', email: 'fine@test.com', reason: 'bounce' }, // another company's list must not apply
  ];
});

function upload(campaignId, csv, org = 'org-a') {
  const fd = new FormData();
  fd.append('file', new Blob([csv], { type: 'text/csv' }), 'list.csv');
  return fetch(`${base}/api/campaigns/${campaignId}/upload-recipients`, { method: 'POST', body: fd, headers: { 'x-org': org } })
    .then(async r => ({ status: r.status, body: await r.json() }));
}

test('skips invalid, duplicate and suppressed addresses, and reports each', async () => {
  const csv = 'Email,Name\nnew@test.com,New\nNEW@test.com,Dup\nalready@test.com,Old\nGone@test.com,Gone\nnot-an-email,X\nfine@test.com,Fine\n';
  const r = await upload('c1', csv);
  assert.equal(r.status, 200);
  assert.equal(r.body.added, 2);
  assert.equal(r.body.total, 3);
  assert.deepEqual(r.body.skipped, { invalid: 1, duplicates: 2, suppressed: 1 });
  const emails = tables.recipients.filter(x => x.campaign_id === 'c1').map(x => x.email).sort();
  assert.deepEqual(emails, ['already@test.com', 'fine@test.com', 'new@test.com']);
});

test('a single "email" column is enough', async () => {
  const r = await upload('c1', 'email\na@test.com\nb@test.com\n');
  assert.equal(r.status, 200);
  assert.equal(r.body.added, 2);
});

test('a file without a header row is imported, with a notice', async () => {
  const r = await upload('c1', 'a@test.com,Ann\nb@test.com,Bob\n');
  assert.equal(r.status, 200);
  assert.equal(r.body.added, 2);
  assert.match(r.body.notice, /no header row/);
});

test('a file over 10 MB gets a 413 with a message, not a server error', async () => {
  const r = await upload('c1', `email\n${'x'.repeat(10 * 1024 * 1024)}\n`);
  assert.equal(r.status, 413);
  assert.match(r.body.error, /larger than 10 MB/);
  assert.equal(tables.recipients.length, 1);
});

test('a campaign that already went out cannot take more recipients', async () => {
  const r = await upload('c2', 'email\na@test.com\n');
  assert.equal(r.status, 400);
});

// Open / click tracking against an in-memory database.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { fakeDb } = require('./fakeSupabase');

const tables = {};
const dbPath = require.resolve('../db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb(tables) };
const config = require('../config');
const { signClick } = require('../lib/tokens');

const app = express();
app.use('/track', require('../routes/track'));
let server, base;
test.before(() => new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); }); }));
test.after(() => server.close());
test.beforeEach(() => {
  tables.campaigns = [{ id: 'c1', org_id: 'o1', open_count: 0, click_count: 0 }];
  tables.recipients = Array.from({ length: 20 }, (_, i) => ({ id: `r${i}`, campaign_id: 'c1', org_id: 'o1', opened: false, clicked: false }));
});

const open = (c, r) => fetch(`${base}/track/open/${c}/${r}`);
const click = (c, r, url) => fetch(`${base}/track/click/${c}/${r}?url=${encodeURIComponent(url)}&sig=${signClick(config.appSecret, c, r, url)}`, { redirect: 'manual' });

test('people opening or clicking at the same moment are all counted, each once', async () => {
  const ids = tables.recipients.map(r => r.id);
  await Promise.all([...ids, ...ids].map(id => open('c1', id)));
  assert.equal(tables.campaigns[0].open_count, 20);
  await Promise.all([...ids, ...ids].map(id => click('c1', id, 'https://x.com/a?b=1&c=2')));
  assert.equal(tables.campaigns[0].click_count, 20);
});

test('the pixel is always a GIF, and an unknown campaign or recipient counts nothing', async () => {
  for (const [c, r] of [['c1', 'r1'], ['gone', 'r2'], ['c1', 'nobody']]) {
    const res = await open(c, r);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/gif');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.equal(tables.campaigns[0].open_count, 1);
  assert.equal(tables.recipients[2].opened, false);
});

test('a signed link still redirects after its campaign was deleted', async () => {
  const res = await click('gone', 'r1', 'https://x.com/');
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), 'https://x.com/');
});

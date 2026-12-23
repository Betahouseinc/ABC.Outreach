// Real lib/store.js against an in-memory database that, like Supabase, returns at most 1000 rows per select.
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeDb } = require('./fakeSupabase');

const tables = {};
const dbPath = require.resolve('../db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb(tables) };
const store = require('../lib/store');

test('Test run counts every pending and suppressed recipient of a big campaign', async () => {
  tables.recipients = Array.from({ length: 2500 }, (_, i) => ({
    id: `r${String(i).padStart(5, '0')}`, campaign_id: 'c1', org_id: 'o1', email: `User${i}@x.com`, status: i < 2400 ? 'pending' : 'sent',
  }));
  // One on each page, one already sent, and one on another company's list.
  tables.suppressions = [['o1', 5], ['o1', 1500], ['o1', 2399], ['o1', 2450], ['o2', 7]].map(([org_id, i]) => ({ org_id, email: `user${i}@x.com` }));
  assert.deepEqual(await store.countSuppressedPending('c1', 'o1'), { pending: 2400, suppressed: 3 });
  assert.deepEqual(await store.countSuppressedPending('empty', 'o1'), { pending: 0, suppressed: 0 });
});

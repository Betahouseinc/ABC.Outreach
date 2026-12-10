// Starter-template seeding: every org gets its own copy of the 5 built-in templates.
// templates.id is the table's only primary key, so the copies need ids that differ between orgs.
// The in-memory fake rejects duplicate ids, as Postgres does.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { fakeDb } = require('./fakeSupabase');
const { seedTemplates, BUILT_IN_TEMPLATES, starterId } = require('../templates');

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const KEYS = ['tpl_newsletter', 'tpl_product_launch', 'tpl_welcome', 'tpl_promo', 'tpl_event'];

const startersOf = (tables, org) => (tables.templates || []).filter(t => t.org_id === org && t.id.startsWith('tpl_'));

test('two orgs both get the 5 starter templates', async () => {
  const tables = {};
  const db = fakeDb(tables);
  await seedTemplates(db, ORG_A);
  await seedTemplates(db, ORG_B);

  for (const org of [ORG_A, ORG_B]) {
    const rows = startersOf(tables, org);
    assert.equal(rows.length, 5, `org ${org} has 5 starters`);
    assert.deepEqual(rows.map(r => r.name).sort(), BUILT_IN_TEMPLATES.map(t => t.name).sort());
  }
  const ids = tables.templates.map(t => t.id);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique across orgs');
});

test('seeding is idempotent', async () => {
  const tables = {};
  const db = fakeDb(tables);
  await seedTemplates(db, ORG_A);
  await seedTemplates(db, ORG_A);
  assert.equal(startersOf(tables, ORG_A).length, 5);
});

test('an org that already has custom templates still gets the starters', async () => {
  const tables = { templates: [{ id: 'custom-1', org_id: ORG_B, name: 'Mine', subject: 's', html_body: '<p/>' }] };
  await seedTemplates(fakeDb(tables), ORG_B);
  assert.equal(startersOf(tables, ORG_B).length, 5);
});

test('the org seeded before the fix keeps its unsuffixed ids and is not seeded again', async () => {
  const tables = { templates: BUILT_IN_TEMPLATES.map(t => ({ ...t, id: t.key, org_id: ORG_A })) };
  const db = fakeDb(tables);
  await seedTemplates(db, ORG_A);
  assert.deepEqual(startersOf(tables, ORG_A).map(t => t.id).sort(), [...KEYS].sort());
  await seedTemplates(db, ORG_B);
  assert.equal(startersOf(tables, ORG_B).length, 5);
});

test('starter ids keep the tpl_ prefix and are per org', () => {
  for (const key of KEYS) {
    const a = starterId(key, ORG_A), b = starterId(key, ORG_B);
    assert.ok(a.startsWith(`${key}_`));
    assert.notEqual(a, b);
  }
});

test('an insert error is reported, not swallowed', async () => {
  // A row in another org already holds one of ORG_B's ids, so ORG_B's insert fails.
  const tables = { templates: [{ id: starterId('tpl_welcome', ORG_B), org_id: ORG_A, name: 'x', subject: 'x', html_body: 'x' }] };
  await assert.rejects(seedTemplates(fakeDb(tables), ORG_B), /starter templates/i);
});

test('migration 009 carries the same starter content as templates.js', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../../supabase/migrations/009_per_org_starter_templates.sql'), 'utf8');
  for (const t of BUILT_IN_TEMPLATES) {
    for (const v of [t.key, t.name, t.category, t.subject, t.html_body]) {
      assert.ok(sql.includes(`$tpl$${v}$tpl$`), `${t.key}: ${v.slice(0, 40)}… is in the migration`);
    }
  }
});

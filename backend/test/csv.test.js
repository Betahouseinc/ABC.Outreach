const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRecipients } = require('../lib/csv');

test('CSV: finds email/name columns, keeps other columns as fields, dedupes and drops invalid rows', () => {
  const csv = '﻿E-mail,Full Name,Company\nJo@X.com,Jo Smith,Acme\njo@x.com,Dup,Acme\nnot-an-email,Bad,\nsam@y.org,Sam,Beta\n';
  const out = parseRecipients(csv);
  assert.equal(out.invalid, 1);
  assert.equal(out.duplicates, 1);
  assert.deepEqual(out.rows, [
    { email: 'jo@x.com', name: 'Jo Smith', fields: { full_name: 'Jo Smith', company: 'Acme' } },
    { email: 'sam@y.org', name: 'Sam', fields: { full_name: 'Sam', company: 'Beta' } },
  ]);
});

test('CSV without a header row: every row is imported, and names are not guessed', () => {
  const out = parseRecipients('Acme,jo@x.com,Sydney\nBeta,sam@y.org\nGamma,bad\n');
  assert.deepEqual(out.rows, [
    { email: 'jo@x.com', name: '', fields: { column_1: 'Acme', column_3: 'Sydney' } },
    { email: 'sam@y.org', name: '', fields: { column_1: 'Beta', column_3: '' } },
  ]);
  assert.equal(out.invalid, 1);
  assert.match(out.notice, /no header row.*column 2 as the email address.*\{\{column_1\}\}, \{\{column_3\}\}/);

  const single = parseRecipients('jo@x.com\n');
  assert.equal(single.rows.length, 1);
  assert.doesNotMatch(single.notice, /other columns/);
  assert.equal(parseRecipients('email,name\njo@x.com,Jo\n').notice, undefined);
  assert.equal(parseRecipients('').error, 'CSV is empty');
  assert.equal(parseRecipients('email,name\n').error, 'CSV is empty');
});

test('CSV without an email column is rejected', () => {
  assert.equal(parseRecipients('name,phone\nJo,123\n').error, 'CSV must have an "email" column');
});

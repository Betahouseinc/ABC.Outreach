const test = require('node:test');
const assert = require('node:assert/strict');
const { validateStep } = require('../lib/sequence');
const { createSender } = require('../lib/sender');
const { fakeStore, fakeMailer, baseConfig } = require('./helpers');

test('Email 2 defaults to day 3 and Email 3 to day 7; order and content are enforced', () => {
  assert.deepEqual(validateStep([], 2, { html_body: '<p>Bump</p>' }).fields, { step_no: 2, delay_days: 3, subject: null, html_body: '<p>Bump</p>' });
  const two = { step_no: 2, delay_days: 3, html_body: 'x' };
  assert.equal(validateStep([two], 3, { html_body: 'y' }).fields.delay_days, 7);
  assert.match(validateStep([], 3, { html_body: 'y' }).error, /Add Email 2 first/);
  assert.match(validateStep([two], 3, { html_body: 'y', delay_days: 2 }).error, /later than Email 2/);
  assert.match(validateStep([], 2, { html_body: ' ' }).error, /content/);
  assert.match(validateStep([{ ...two, approved_at: 'x' }], 2, { html_body: 'z' }).error, /approved/);
  assert.match(validateStep([], 6, { html_body: 'z' }).error, /Email 2 to Email 5/);
});

const DAY = 86_400_000;
const T0 = Date.parse('2026-12-01T00:00:00Z');

function setup({ approved = [2, 3] } = {}) {
  const store = fakeStore({ recipients: ['a', 'b', 'c'].map((x, i) => ({ id: `r${i}`, campaign_id: 'c1', email: `${x}@test.com`, name: x.toUpperCase() })) });
  store.campaigns.c1 = {
    id: 'c1', name: 'Wave', status: 'draft', subject: 'Quick question', from_name: 'Acme', from_email: 'hi@example.com', html_body: '<p>Email one</p>',
    recipient_reason: 'You run a store.', daily_limit: 100, per_minute_limit: 600, min_gap_seconds: 0, max_gap_seconds: 0,
  };
  store.steps = [
    { step_no: 2, campaign_id: 'c1', delay_days: 3, subject: null, html_body: '<p>Email two</p>', approved_at: approved.includes(2) ? 'yes' : null },
    { step_no: 3, campaign_id: 'c1', delay_days: 7, subject: 'Last one', html_body: '<p>Email three</p>', approved_at: approved.includes(3) ? 'yes' : null },
  ];
  const clock = { t: T0 };
  store.clock = () => clock.t;
  const mailer = fakeMailer();
  const sender = createSender({ store, mailer, config: baseConfig, log: { error() {} }, now: () => clock.t, sleep: async () => {} });
  // A person clicks Send for a draft; afterwards, what the scheduler does for a waiting campaign.
  const run = async () => {
    const c = store.campaigns.c1;
    const out = c.status === 'waiting' ? await sender.continueCampaign('org1', c) : await sender.startCampaign('org1', c);
    return out.done;
  };
  return { store, mailer, clock, run };
}

test('Email 2 goes on day 3 and Email 3 on day 7, with "Re:" when Email 2 has no subject', async () => {
  const { store, mailer, clock, run } = setup();
  let out = await run();
  assert.equal(mailer.sent.length, 3);
  assert.equal(out.nextSendAt, new Date(T0 + 3 * DAY).toISOString());
  assert.equal(store.campaigns.c1.status, 'waiting');

  clock.t = T0 + 3 * DAY;
  out = await run();
  const second = mailer.sent.slice(3);
  assert.deepEqual(second.map(m => m.subject), ['Re: Quick question', 'Re: Quick question', 'Re: Quick question']);
  assert.ok(second.every(m => /Email two/.test(m.html) && /You run a store/.test(m.html)));
  assert.equal(out.nextSendAt, new Date(T0 + 7 * DAY).toISOString());

  clock.t = T0 + 7 * DAY;
  await run();
  assert.deepEqual(mailer.sent.slice(6).map(m => m.subject), ['Last one', 'Last one', 'Last one']);
  assert.ok(store.recipients.every(r => r.step === 3));
  assert.equal(store.campaigns.c1.status, 'sent');
  assert.deepEqual(store.events.filter(e => e.type === 'send').map(e => e.detail.step), [1, 1, 1, 2, 2, 2, 3, 3, 3]);
});

test('replies, unsubscribes and bounces stop the sequence', async () => {
  const { store, mailer, clock, run } = setup();
  await run();
  Object.assign(store.recipients[0], { status: 'replied', replied_at: 'x' });
  store.recipients[1].status = 'unsubscribed';
  clock.t = T0 + 3 * DAY;
  await run();
  assert.deepEqual(mailer.sent.slice(3).map(m => m.to), ['c@test.com']);
  store.recipients[2].status = 'bounced';
  clock.t = T0 + 7 * DAY;
  await run();
  assert.equal(mailer.sent.length, 4, 'no Email 3 for anyone');
  assert.equal(store.campaigns.c1.status, 'sent', 'nothing left to wait for');
});

test('an unapproved step never sends, and the campaign finishes after Email 1', async () => {
  const { store, mailer, clock, run } = setup({ approved: [] });
  await run();
  clock.t = T0 + 30 * DAY;
  assert.equal(store.campaigns.c1.status, 'sent');
  assert.equal(mailer.sent.length, 3);
});

test('an address suppressed after Email 1 (e.g. via another campaign) gets no follow-up', async () => {
  const { store, mailer, clock, run } = setup();
  await run();
  store.suppressions.push({ org_id: 'org1', email: 'b@test.com', reason: 'unsubscribe' });
  clock.t = T0 + 3 * DAY;
  await run();
  assert.deepEqual(mailer.sent.slice(3).map(m => m.to), ['a@test.com', 'c@test.com']);
  assert.equal(store.recipients[1].status, 'suppressed');
});

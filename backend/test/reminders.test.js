const test = require('node:test');
const assert = require('node:assert/strict');
const { createBilling } = require('../lib/billing');
const { createReminders, reminderEmail } = require('../lib/reminders');
const { fakeDb } = require('./fakeSupabase');
const { fakeRazorpay } = require('./fakeRazorpay');

const DAY = 86_400_000;
const HOUR = 3_600_000;

// Acme (o1) has paid for Starter until January 24, 10:00 UTC. It has two admins and one member.
function setup({ required = true, house = [], keyId = 'rzp_live_1', planIds = {}, config = {} } = {}) {
  const t = { now: Date.parse('2026-12-24T10:00:00Z') };
  const end = Date.parse('2027-01-24T10:00:00Z');
  const order = (id, org, from, to, extra) => ({ id, org_id: org, plan: 'starter', currency: 'INR', amount: 249900, status: 'paid', test_mode: false, period_start: from, period_end: to, created_at: from, ...extra });
  const tables = {
    organizations: [{ id: 'o1', name: 'Acme <Studio>', created_at: '2026-12-24T00:00:00Z' }],
    profiles: [{ id: 'u1', org_id: 'o1', role: 'admin' }, { id: 'u2', org_id: 'o1', role: 'admin' }, { id: 'u3', org_id: 'o1', role: 'member' }, { id: 'u4', org_id: 'o2', role: 'admin' }],
    org_billing: [{ org_id: 'o1', status: 'none', test_mode: false, comped: false }],
    billing_orders: [order('order_1', 'o1', '2026-12-24T10:00:00.000Z', '2027-01-24T10:00:00.000Z')],
  };
  const emails = { u1: 'ann@acme.test', u2: 'bo@acme.test', u3: 'cy@acme.test', u4: 'dee@other.test' };
  const db = { ...fakeDb(tables), auth: { admin: { getUserById: async id => ({ data: { user: { id, email: emails[id] } }, error: null }) } } };
  const lines = [], sent = [];
  const log = { error: (...a) => lines.push(a.join(' ')) };
  const rz = fakeRazorpay({ now: () => t.now });
  const cfg = { dryRun: false, signupFromEmail: 'hello@exomail.test', frontendUrls: ['https://app.test'], houseOrgIds: house, billingRequired: required, razorpay: { keyId, keySecret: 's', webhookSecret: 'h', planIds, oneTime: ['INR'] }, ...config };
  const billing = createBilling({ db, razorpay: rz, config: cfg, now: () => t.now, log });
  const mailer = { fail: () => false, async send(m) { if (this.fail(m.to)) throw new Error('SES said no'); sent.push(m); } };
  const reminders = createReminders({ db, billing, mailer, config: cfg, now: () => t.now, log });
  const at = before => { t.now = end - before; return reminders.run(); };
  return { t, tables, sent, lines, mailer, rz, reminders, at, order };
}

test('two reminders: one in the last 7 days, one in the last day, each sent once to the admins only', async () => {
  const s = setup();
  assert.equal(await s.at(7 * DAY + HOUR), 0, 'not before the last 7 days');
  assert.equal(await s.at(7 * DAY), 1);
  assert.deepEqual(s.sent.map(m => m.to), ['ann@acme.test', 'bo@acme.test']);
  assert.equal(s.sent[0].subject, 'Your eXoMail plan ends on January 24, 2027');
  assert.equal(s.sent[0].fromEmail, 'hello@exomail.test');
  for (const h of [167, 100, 48, 25]) assert.equal(await s.at(h * HOUR), 0, 'not repeated every hour');
  assert.equal(await s.at(DAY), 1);
  assert.equal(s.sent[2].subject, 'Your eXoMail plan ends in less than a day');
  assert.equal(await s.at(2 * HOUR), 0);
  assert.equal(await s.at(-HOUR), 0, 'nothing after it has ended');
  assert.equal(s.sent.length, 4);
});

test('a server that was off all week sends only the last-day reminder', async () => {
  const s = setup();
  assert.equal(await s.at(5 * HOUR), 1);
  assert.equal(s.sent.length, 2);
  assert.match(s.sent[0].subject, /less than a day/);
});

test('no reminder once the next month is paid, even if we were not told about the payment', async () => {
  const paid = setup();
  paid.tables.billing_orders.push(paid.order('order_2', 'o1', '2027-01-24T10:00:00.000Z', '2027-02-24T10:00:00.000Z'));
  assert.equal(await paid.at(3 * DAY), 0);

  const missed = setup();
  await missed.rz.createOrder({ amount: 249900, currency: 'INR' }); // order_1 in the pretend Razorpay
  missed.tables.billing_orders[0].id = 'order_0';
  missed.tables.billing_orders.push({ ...missed.order('order_1', 'o1', null, null), status: 'created', created_at: '2027-01-21T00:00:00Z' });
  missed.rz.payOrder('order_1', 'pay_1');
  assert.equal(await missed.at(3 * DAY), 0);
  assert.equal(missed.tables.billing_orders[1].status, 'paid');
});

test('no reminder for companies that do not pay by the month', async () => {
  assert.equal(await setup({ house: ['o1'] }).at(3 * DAY), 0, 'our own company');
  assert.equal(await setup({ required: false }).at(3 * DAY), 0, 'sending would not stop');
  assert.equal(await setup({ keyId: 'rzp_test_1' }).at(3 * DAY), 0, 'paid with the other kind of keys');
  const comped = setup(); comped.tables.org_billing[0].comped = true;
  assert.equal(await comped.at(3 * DAY), 0, 'free of charge');
  const sub = setup(); Object.assign(sub.tables.org_billing[0], { subscription_id: 'sub_1', status: 'authenticated' });
  assert.equal(await sub.at(3 * DAY), 0, 'a subscription takes over');
  assert.equal(await setup({ config: { dryRun: true } }).at(3 * DAY), 0);
  assert.equal(await setup({ config: { signupFromEmail: '' } }).at(3 * DAY), 0);
});

test('still reminds after a switch to subscriptions if the company has not started one', async () => {
  const s = setup({ planIds: { starter_inr: 'plan_si' } });
  assert.equal(await s.at(3 * DAY), 1);
});

test('a failed email is tried again later; one bad address does not repeat the others', async () => {
  const s = setup();
  s.mailer.fail = () => true;
  assert.equal(await s.at(6 * DAY), 0);
  assert.equal(s.tables.billing_orders[0].reminded_week_at, null);
  s.mailer.fail = to => to.startsWith('ann');
  assert.equal(await s.at(6 * DAY - HOUR), 1);
  assert.equal(await s.at(6 * DAY - 2 * HOUR), 0);
  assert.deepEqual(s.sent.map(m => m.to), ['bo@acme.test']);
  assert.ok(s.lines.every(l => !/@acme/.test(l)), 'addresses stay out of the log');
});

test('one company with a problem does not stop the next', async () => {
  const s = setup();
  s.tables.billing_orders.unshift(s.order('order_9', 'o9', '2026-12-24T10:00:00.000Z', '2027-01-24T10:00:00.000Z'));
  assert.equal(await s.at(3 * DAY), 1);
  assert.ok(s.lines.some(l => /could not remind company o9/.test(l)));
});

test('the email escapes the company name and says what happens', () => {
  const m = reminderEmail({ company: 'A <b>', plan: 'starter', paidUntil: '2027-01-23T20:00:00Z', lastDay: false, link: 'https://app.test/billing' });
  assert.match(m.html, /A &lt;b&gt;/);
  assert.doesNotMatch(m.html, /A <b>/);
  assert.match(m.text, /January 24, 2027/, 'the date in India');
  assert.match(m.text, /https:\/\/app\.test\/billing/);
  assert.match(m.text, /Nothing is deleted/);
});

test('the last founding month says the price has ended; earlier ones do not', async () => {
  const run = async payments => {
    const s = setup();
    const month = n => new Date(Date.UTC(2027, n, 24, 10)).toISOString(); // 0 = the month setup() ends in
    s.tables.billing_orders.splice(0, 1, ...Array.from({ length: payments }, (_, i) =>
      s.order(`order_${i}`, 'o1', month(i - payments), month(i + 1 - payments), { plan: 'founding', amount: 129900 })));
    assert.equal(await s.at(3 * DAY), 1);
    return s.sent[0];
  };
  const last = await run(12);
  for (const body of [last.text, last.html]) {
    assert.match(body, /last month at the founding price/);
    assert.match(body, /choose another plan/);
    assert.doesNotMatch(body, /pay for another month/i);
  }
  const earlier = await run(11);
  for (const body of [earlier.text, earlier.html]) {
    assert.match(body, /pay for another month/i);
    assert.doesNotMatch(body, /founding price/);
  }
});

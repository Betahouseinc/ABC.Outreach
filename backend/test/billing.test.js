const test = require('node:test');
const assert = require('node:assert/strict');
const { createBilling } = require('../lib/billing');
const { createRazorpay, hmacHex, verifyWebhook } = require('../lib/razorpay');
const { parsePlanIds, parseCurrencies } = require('../lib/plans');
const { signSignup, verifySignup } = require('../lib/tokens');
const { createSender } = require('../lib/sender');
const { fakeDb } = require('./fakeSupabase');
const { fakeRazorpay } = require('./fakeRazorpay');
const { fakeStore, fakeMailer, baseConfig } = require('./helpers');

const DAY = 86_400_000;
const PLAN_IDS = 'founding_usd:plan_fu,founding_inr:plan_fi,starter_usd:plan_su,starter_inr:plan_si,agency_usd:plan_au,agency_inr:plan_ai';
const quiet = () => { const lines = []; return { lines, error: m => lines.push(m) }; };

function setup({ required = true, keyId = 'rzp_test_1', house = [], created = '2026-12-24T00:00:00Z', at = '2026-12-24T10:00:00Z', plans = PLAN_IDS, oneTime = '' } = {}) {
  const t = { now: Date.parse(at) };
  const tables = { organizations: [{ id: 'o1', name: 'Acme', created_at: created }], org_billing: [], billing_orders: [], sender_domains: [] };
  const rz = fakeRazorpay({ now: () => t.now });
  const log = quiet();
  const make = (key, planText = plans) => createBilling({
    db: fakeDb(tables), razorpay: rz, now: () => t.now, log,
    config: { houseOrgIds: house, billingRequired: required, razorpay: { keyId: key, keySecret: 'secret', webhookSecret: 'hook', planIds: parsePlanIds(planText), oneTime: parseCurrencies(oneTime) } },
  });
  const billing = make(keyId);
  const row = () => tables.org_billing.find(r => r.org_id === 'o1');
  const hook = (id, b = billing, event = 'subscription.charged') => {
    const body = Buffer.from(JSON.stringify({ event, payload: { subscription: { entity: { id } } } }));
    return b.handleWebhook(body, hmacHex('hook', body));
  };
  const buy = async (plan, currency = 'USD') => {
    const { subscription_id } = await billing.startCheckout('o1', { plan, currency });
    rz.pay(subscription_id);
    await hook(subscription_id);
    return subscription_id;
  };
  const orderHook = (orderId, paymentId, b = billing) => {
    const body = Buffer.from(JSON.stringify({ event: 'order.paid', payload: { order: { entity: { id: orderId } }, payment: { entity: { id: paymentId, order_id: orderId } } } }));
    return b.handleWebhook(body, hmacHex('hook', body));
  };
  const verify = (orderId, paymentId, signature = hmacHex('secret', `${orderId}|${paymentId}`), org = 'o1') => billing.confirmOrder(org, { orderId, paymentId, signature });
  let n = 0;
  const payMonth = async (plan, currency = 'INR') => {
    const { order_id } = await billing.startOrder('o1', { plan, currency });
    const payment = `pay_${++n}`;
    rz.payOrder(order_id, payment);
    return { order_id, payment, view: await verify(order_id, payment) };
  };
  return { t, tables, rz, log, billing, make, row, hook, buy, orderHook, verify, payMonth };
}

test('nobody needs a plan until billing is required and set up', async () => {
  assert.equal(await setup({ required: false }).billing.sendError('o1'), null);
  assert.equal(await setup({ keyId: '' }).billing.sendError('o1'), null);
  assert.equal(await setup({ plans: '' }).billing.sendError('o1'), null);
  assert.deepEqual(await setup({ keyId: '' }).billing.view('o1'), { enabled: false });
});

test('a new company must choose a plan; our own and comped companies never do', async () => {
  const s = setup();
  assert.match(await s.billing.sendError('o1'), /Choose a plan in Billing/);
  assert.equal(await setup({ house: ['o1'] }).billing.sendError('o1'), null);
  s.tables.org_billing.push({ org_id: 'o1', comped: true, status: 'none', test_mode: false });
  assert.equal(await s.billing.sendError('o1'), null);
  assert.equal(await s.billing.domainLimit('o1'), null);
});

test('paying turns sending on: checkout, signature check, then the status read from Razorpay', async () => {
  const s = setup();
  const co = await s.billing.startCheckout('o1', { plan: 'starter', currency: 'INR' });
  assert.deepEqual(co, { key_id: 'rzp_test_1', subscription_id: 'sub_1' });
  const [, body] = s.rz.calls.find(c => c[0] === 'create');
  assert.equal(body.plan_id, 'plan_si');
  assert.deepEqual(body.notes, { org_id: 'o1', plan: 'starter' });
  assert.match(await s.billing.sendError('o1'), /Choose a plan/, 'opening checkout is not paying');

  await assert.rejects(s.billing.confirmCheckout('o1', { paymentId: 'pay_1', signature: 'forged' }), /couldn't confirm/);
  s.rz.pay('sub_1');
  const view = await s.billing.confirmCheckout('o1', { paymentId: 'pay_1', signature: hmacHex('secret', 'pay_1|sub_1') });
  assert.equal(view.paid, true);
  assert.equal(view.plan, 'starter');
  assert.equal(view.currency, 'INR');
  assert.equal(await s.billing.sendError('o1'), null);
});

test('a webhook needs a valid signature over the exact bytes', async () => {
  const s = setup();
  const body = Buffer.from('{"event":"subscription.charged", "payload":{}}');
  assert.equal(await s.billing.handleWebhook(body, 'nope'), false);
  assert.equal(await s.billing.handleWebhook(body, undefined), false);
  assert.equal(await s.billing.handleWebhook(body, hmacHex('hook', body)), true);
  assert.equal(verifyWebhook(body, hmacHex('hook', JSON.stringify(JSON.parse(body))), 'hook'), false);
  assert.equal(verifyWebhook(body, hmacHex('', body), ''), false, 'an unset secret never verifies');
});

test('late, repeated or out-of-order webhooks cannot turn a paid plan off', async () => {
  const s = setup();
  const id = await s.buy('starter');
  await s.hook(id, s.billing, 'subscription.pending');
  await s.hook(id, s.billing, 'subscription.halted');
  assert.equal(s.row().status, 'active');
  assert.equal(await s.billing.sendError('o1'), null);
});

test('a failed renewal: sending continues while Razorpay retries, stops when it gives up, and can be restarted', async () => {
  const s = setup();
  const id = await s.buy('starter');
  s.t.now += 31 * DAY;
  s.rz.set(id, { status: 'pending', current_end: s.t.now / 1000 + 30 * 86_400 });
  await s.hook(id);
  assert.equal(await s.billing.sendError('o1'), null);
  s.rz.set(id, { status: 'halted' });
  await s.hook(id);
  assert.match(await s.billing.sendError('o1'), /last payment failed/);

  const again = await s.billing.startCheckout('o1', { plan: 'starter', currency: 'USD' });
  assert.notEqual(again.subscription_id, id);
  assert.equal(s.rz.subs[id].status, 'cancelled', 'the failed one is closed first');
  assert.equal(s.rz.subs[again.subscription_id].start_at, null, 'nothing paid is left, so it starts now');
});

test('a missed webhook is made up for: an overdue renewal is read from Razorpay before a send is refused', async () => {
  const s = setup();
  const id = await s.buy('starter');
  s.t.now += 40 * DAY;
  s.rz.set(id, { status: 'halted' });
  assert.match(await s.billing.sendError('o1'), /last payment failed/);
  s.rz.pay(id);
  assert.equal(await s.billing.sendError('o1'), null);
});

test('if Razorpay is unreachable, a paying company can still send', async () => {
  const s = setup();
  await s.buy('starter');
  s.t.now += 40 * DAY;
  s.rz.down = true;
  assert.equal(await s.billing.sendError('o1'), null);
  assert.equal((await s.billing.view('o1')).paid, true);
});

test('cancelling keeps the plan until the end of the paid month', async () => {
  const s = setup();
  const id = await s.buy('starter');
  const view = await s.billing.cancel('o1');
  assert.deepEqual(s.rz.calls.filter(c => c[0] === 'cancel'), [['cancel', id, true]]);
  assert.equal(view.cancel_at_period_end, true);
  assert.equal(view.paid, true);
  s.t.now += 29 * DAY;
  s.rz.set(id, { status: 'cancelled' });
  await s.hook(id);
  assert.equal(await s.billing.sendError('o1'), null);
  s.t.now += 2 * DAY;
  assert.match(await s.billing.sendError('o1'), /Choose a plan/);
  await assert.rejects(s.billing.cancel('o1'), /no plan to cancel/);
});

test('cancelling after a failed payment stops at once and never grants the unpaid month', async () => {
  const s = setup();
  const id = await s.buy('starter');
  s.t.now += 31 * DAY;
  s.rz.set(id, { status: 'pending', current_end: s.t.now / 1000 + 30 * 86_400 });
  await s.billing.cancel('o1');
  assert.match(await s.billing.sendError('o1'), /Choose a plan/);
});

test('no double payment: a running plan blocks checkout, and an unpaid checkout is reused or closed', async () => {
  const s = setup();
  const a = await s.billing.startCheckout('o1', { plan: 'starter', currency: 'USD' });
  const b = await s.billing.startCheckout('o1', { plan: 'starter', currency: 'USD' });
  assert.equal(a.subscription_id, b.subscription_id);
  const c = await s.billing.startCheckout('o1', { plan: 'agency', currency: 'USD' });
  assert.notEqual(c.subscription_id, a.subscription_id);
  assert.equal(s.rz.subs[a.subscription_id].status, 'cancelled');
  s.rz.pay(c.subscription_id); // paid, but the webhook hasn't arrived
  await assert.rejects(s.billing.startCheckout('o1', { plan: 'starter', currency: 'USD' }), /already have a plan/);
});

test('a replaced subscription that got paid anyway is used, and a true double payment is reported', async () => {
  const s = setup();
  const a = await s.billing.startCheckout('o1', { plan: 'starter', currency: 'USD' });
  await s.billing.startCheckout('o1', { plan: 'agency', currency: 'USD' });
  s.rz.pay(a.subscription_id);
  await s.hook(a.subscription_id);
  assert.equal(s.row().subscription_id, a.subscription_id);
  assert.equal(await s.billing.sendError('o1'), null);
  s.rz.pay('sub_2');
  await s.hook('sub_2');
  assert.equal(s.row().subscription_id, a.subscription_id);
  assert.ok(s.log.lines.some(l => /second subscription/.test(l)));
});

test('domain limits follow the plan, and buying a smaller plan than your domains need blocks sending', async () => {
  const s = setup();
  assert.equal(await s.billing.domainLimit('o1'), 1);
  await s.billing.rememberChoice('o1', 'agency');
  assert.equal(await s.billing.domainLimit('o1'), 10, 'set up before paying');
  for (let i = 0; i < 3; i++) s.tables.sender_domains.push({ id: `d${i}`, org_id: 'o1' });
  await s.buy('starter');
  assert.equal(await s.billing.domainLimit('o1'), 2);
  assert.match(await s.billing.sendError('o1'), /covers 2 sending domains and you have 3/);
  s.tables.sender_domains.pop();
  assert.equal(await s.billing.sendError('o1'), null);
});

test('founding price: only for companies that signed up in time, and for 12 payments', async () => {
  const late = setup({ created: '2027-01-16T12:00:01Z', at: '2027-01-17T00:00:00Z' });
  assert.ok(!(await late.billing.view('o1')).plans.some(p => p.key === 'founding'));
  await assert.rejects(late.billing.startCheckout('o1', { plan: 'founding', currency: 'USD' }), /founding price has ended/);

  // Signed up in time, pays later (Amazon's approval can take days).
  const s = setup({ created: '2027-01-15T20:00:00Z', at: '2027-01-25T00:00:00Z' });
  const id = await s.buy('founding');
  assert.equal(s.rz.subs[id].total_count, 12);
  assert.equal(await s.billing.domainLimit('o1'), 1);
});

test('last founding month: still paid up, no second founding year, and the next plan starts when it ends', async () => {
  const s = setup();
  const id = await s.buy('founding');
  s.t.now += 335 * DAY;
  s.rz.pay(id, 30);
  s.rz.set(id, { status: 'completed' });
  await s.hook(id);
  assert.equal(await s.billing.sendError('o1'), null);

  const next = await s.billing.startCheckout('o1', { plan: 'starter', currency: 'USD' });
  assert.equal(s.rz.subs[next.subscription_id].start_at * 1000, Date.parse(s.row().paid_until));
  s.rz.set(next.subscription_id, { status: 'authenticated' });
  const view = await s.billing.view('o1');
  assert.equal(view.plan, 'founding');
  assert.equal(view.chosen_plan, 'starter');
  assert.equal(view.running, true);

  s.t.now += 31 * DAY;
  assert.ok(!(await s.billing.view('o1')).plans.some(p => p.key === 'founding'));
});

test('plans bought with test keys do not count once live keys are in', async () => {
  const s = setup();
  await s.buy('founding');
  const live = s.make('rzp_live_1');
  assert.match(await live.sendError('o1'), /Choose a plan/);
  const view = await live.view('o1');
  assert.equal(view.paid, false);
  assert.equal(view.status, 'none');
  const { subscription_id } = await live.startCheckout('o1', { plan: 'starter', currency: 'USD' });
  assert.equal(s.rz.subs[subscription_id].start_at, null);
  assert.match(await live.sendError('o1'), /Choose a plan/, 'the unpaid live checkout does not revive the test payment');
});

test('only currencies with a Razorpay plan are offered', async () => {
  const s = setup({ plans: 'founding_inr:plan_fi,starter_inr:plan_si,agency_inr:plan_ai,bogus_usd:plan_x,starter_usd:not-a-plan' });
  const view = await s.billing.view('o1');
  assert.deepEqual(view.currencies, ['INR']);
  assert.deepEqual(view.plans.map(p => p.price), [{ INR: 129900 }, { INR: 249900 }, { INR: 849900 }]);
  await assert.rejects(s.billing.startCheckout('o1', { plan: 'starter', currency: 'USD' }), /Choose one of the plans/);
  await assert.rejects(s.billing.startCheckout('o1', { plan: 'constructor', currency: 'INR' }), /Choose one of the plans/);
});

test('sign-up carries the chosen plan, and unknown plans are ignored', async () => {
  const t = signSignup('x', { email: 'a@b.co', company: 'X', plan: 'agency', exp: Date.now() + 60_000 });
  assert.equal(verifySignup('x', t).plan, 'agency');
  const s = setup();
  await s.billing.rememberChoice('o1', 'agency');
  assert.equal((await s.billing.view('o1')).chosen_plan, 'agency');
  await s.billing.rememberChoice('o1', 'free-forever');
  assert.equal(s.row().chosen_plan, 'agency');
});

// ---- One month at a time (Razorpay Orders) ----

const monthly = opts => setup({ plans: '', oneTime: 'INR,USD', ...opts });

test('one-time: off unless switched on, and only in the currencies listed', async () => {
  await assert.rejects(setup().billing.startOrder('o1', { plan: 'starter', currency: 'INR' }), /not switched on/);
  const s = monthly({ oneTime: 'inr, eur' });
  const view = await s.billing.view('o1');
  assert.deepEqual([view.one_time, view.can_pay, view.currencies], [true, true, ['INR']]);
  await assert.rejects(s.billing.startOrder('o1', { plan: 'starter', currency: 'USD' }), /Choose one of the plans/);
  await assert.rejects(s.billing.startOrder('o1', { plan: 'constructor', currency: 'INR' }), /Choose one of the plans/);
  await assert.rejects(s.billing.startCheckout('o1', { plan: 'starter', currency: 'INR' }), /not switched on/);
});

test('one-time: our price is charged, and paying turns sending on for one month', async () => {
  const s = monthly();
  assert.match(await s.billing.sendError('o1'), /Choose a plan/);
  const co = await s.billing.startOrder('o1', { plan: 'starter', currency: 'INR', amount: 100 });
  assert.deepEqual(co, { key_id: 'rzp_test_1', order_id: 'order_1', amount: 249900, currency: 'INR' });
  const [, body] = s.rz.calls.find(c => c[0] === 'order');
  assert.equal(body.amount, 249900);
  assert.ok(body.receipt.length <= 40);
  assert.match(await s.billing.sendError('o1'), /Choose a plan/, 'opening the window is not paying');

  s.rz.payOrder('order_1', 'pay_1');
  const view = await s.verify('order_1', 'pay_1');
  assert.deepEqual([view.paid, view.plan, view.paid_until, view.can_pay, view.running], [true, 'starter', '2027-01-24T10:00:00.000Z', false, false]);
  assert.equal(await s.billing.sendError('o1'), null);
  assert.equal(await s.billing.domainLimit('o1'), 2);
  s.t.now = Date.parse('2027-01-24T10:00:01Z');
  assert.match(await s.billing.sendError('o1'), /paid month has ended/);
});

test('one-time: a wrong signature, missing details, an unpaid order or another company\'s order gives nothing', async () => {
  const s = monthly();
  await s.billing.startOrder('o1', { plan: 'starter', currency: 'INR' });
  await assert.rejects(s.verify('order_1', 'pay_1', 'forged'), /couldn't confirm/);
  await assert.rejects(s.verify('order_1', 'pay_1', hmacHex('secret', 'pay_1|order_1')), /couldn't confirm/, 'the subscription order of fields is not valid here');
  await assert.rejects(s.verify('order_1', ''), /details are missing/);
  await assert.rejects(s.verify('order_1', { x: 1 }), /details are missing/);
  s.rz.payments.pay_1 = { id: 'pay_1', order_id: 'order_1', status: 'failed' };
  assert.equal((await s.verify('order_1', 'pay_1')).paid, false, 'Razorpay does not say it is paid');
  s.rz.payOrder('order_1', 'pay_1');
  s.tables.organizations.push({ id: 'o2', name: 'Other', created_at: '2026-12-24T00:00:00Z' });
  await assert.rejects(s.verify('order_1', 'pay_1', undefined, 'o2'), /couldn't confirm/);
});

test('one-time: the page, the webhook and repeats of both give one month, not several', async () => {
  const s = monthly();
  const { order_id, payment } = await s.payMonth('starter');
  await s.orderHook(order_id, payment);
  await s.verify(order_id, payment);
  await s.orderHook(order_id, payment);
  assert.equal((await s.billing.view('o1')).paid_until, '2027-01-24T10:00:00.000Z');
  assert.equal(await s.orderHook('order_someone_elses', 'pay_x'), true, 'orders from another product on the account are ignored');
});

test('one-time: a payment nobody told us about is found, by webhook or by asking Razorpay', async () => {
  const s = monthly();
  await s.billing.startOrder('o1', { plan: 'starter', currency: 'INR' });
  s.rz.payOrder('order_1', 'pay_1');
  assert.equal(await s.billing.sendError('o1'), null);
  const h = monthly();
  await h.billing.startOrder('o1', { plan: 'starter', currency: 'INR' });
  h.rz.payOrder('order_1', 'pay_1');
  await h.orderHook('order_1', 'pay_1');
  assert.equal(h.tables.billing_orders[0].status, 'paid');
  h.rz.down = true;
  assert.equal(await h.billing.sendError('o1'), null, 'and Razorpay being down does not stop a paid company');
});

test('one-time: an authorised payment is captured, so Razorpay does not hand it back', async () => {
  const s = monthly();
  await s.billing.startOrder('o1', { plan: 'starter', currency: 'INR' });
  s.rz.payOrder('order_1', 'pay_1', 'authorized');
  assert.equal((await s.verify('order_1', 'pay_1')).paid, true);
  assert.deepEqual(s.rz.calls.filter(c => c[0] === 'capture'), [['capture', 'pay_1']]);
});

test('one-time: an open order is reused; the next month can only be paid in the last 7 days and follows on', async () => {
  const s = monthly();
  const a = await s.billing.startOrder('o1', { plan: 'starter', currency: 'INR' });
  const b = await s.billing.startOrder('o1', { plan: 'starter', currency: 'INR' });
  assert.equal(a.order_id, b.order_id);
  await s.payMonth('starter');
  await assert.rejects(s.billing.startOrder('o1', { plan: 'starter', currency: 'INR' }), /already paid for this month/);
  s.t.now = Date.parse('2027-01-20T00:00:00Z');
  assert.equal((await s.billing.view('o1')).can_pay, true);
  const { view } = await s.payMonth('agency');
  assert.deepEqual([view.plan, view.paid_until], ['starter', '2027-02-24T10:00:00.000Z'], 'the bigger plan starts when this month ends');
  s.t.now = Date.parse('2027-01-25T00:00:00Z');
  assert.equal((await s.billing.view('o1')).plan, 'agency');
});

test('one-time: month ends are kept, and founding stops after 12 payments', async () => {
  const s = monthly({ at: '2027-01-31T10:00:00Z' });
  assert.equal((await s.payMonth('founding')).view.paid_until, '2027-02-28T10:00:00.000Z');
  for (let i = 1; i < 12; i++) {
    s.t.now = Date.parse((await s.billing.view('o1')).paid_until) - 3 * DAY;
    await s.payMonth('founding');
  }
  s.t.now = Date.parse((await s.billing.view('o1')).paid_until) - 3 * DAY;
  assert.ok(!(await s.billing.view('o1')).plans.some(p => p.key === 'founding'));
  await assert.rejects(s.billing.startOrder('o1', { plan: 'founding', currency: 'INR' }), /founding price has ended/);
});

test('one-time: test payments do not count with live keys, and a later subscription starts after the paid month', async () => {
  const s = monthly();
  await s.payMonth('starter');
  assert.match(await s.make('rzp_live_1').sendError('o1'), /Choose a plan/);
  const subs = s.make('rzp_test_1', PLAN_IDS);
  assert.equal((await subs.view('o1')).one_time, false);
  assert.equal(await subs.sendError('o1'), null);
  const { subscription_id } = await subs.startCheckout('o1', { plan: 'agency', currency: 'INR' });
  assert.equal(s.rz.subs[subscription_id].start_at * 1000, Date.parse('2027-01-24T10:00:00Z'));
  s.rz.set(subscription_id, { status: 'authenticated' });
  const view = await subs.view('o1');
  assert.deepEqual([view.plan, view.running], ['starter', true]);
});

test('Razorpay client: basic auth, JSON body, and errors that never include the key', async () => {
  const seen = [];
  const rz = createRazorpay({ keyId: 'rzp_test_1', keySecret: 'topsecret', fetchFn: async (url, o) => {
    seen.push([url, o]);
    return seen.length === 1 ? { ok: true, json: async () => ({ id: 'sub_1' }) } : { ok: false, status: 400, json: async () => ({ error: { description: 'Bad plan' } }) };
  } });
  await rz.cancelSubscription('sub_1', true);
  assert.equal(seen[0][0], 'https://api.razorpay.com/v1/subscriptions/sub_1/cancel');
  assert.equal(seen[0][1].headers.Authorization, `Basic ${Buffer.from('rzp_test_1:topsecret').toString('base64')}`);
  assert.deepEqual(JSON.parse(seen[0][1].body), { cancel_at_cycle_end: true });
  await assert.rejects(rz.createSubscription({}), e => /Bad plan/.test(e.message) && !/topsecret/.test(e.message));
});

test('without a plan a campaign is refused but a test email still goes out', async () => {
  const store = fakeStore({ recipients: [{ id: 'r1', campaign_id: 'c1', email: 'u@test.com', name: 'U' }] });
  store.campaigns.c1 = { id: 'c1', status: 'draft', subject: 'Hi', from_name: 'A', from_email: 'news@example.com', html_body: '<p>Hi</p>', recipient_reason: 'You signed up.', per_minute_limit: 600, min_gap_seconds: 0, max_gap_seconds: 0 };
  const mailer = fakeMailer();
  let planError = 'Choose a plan in Billing to start sending.';
  const s = createSender({ store, mailer, config: baseConfig, billing: { sendError: async () => planError }, sleep: async () => {}, log: { error() {} } });

  assert.equal((await s.startCampaign('org1', store.campaigns.c1)).status, 400);
  assert.equal((await s.testRun('org1', store.campaigns.c1)).ok, false);
  assert.equal(mailer.sent.length, 0);
  assert.equal((await s.sendTest('org1', store.campaigns.c1, ['me@test.com'])).ok, true);

  // A plan that lapses between days pauses the campaign instead of sending on.
  store.campaigns.c1.status = 'waiting';
  assert.equal((await s.continueCampaign('org1', store.campaigns.c1)).paused, true);
  assert.match(store.campaigns.c1.last_error, /Choose a plan/);

  planError = null;
  store.campaigns.c1.status = 'draft';
  await (await s.startCampaign('org1', store.campaigns.c1)).done;
  assert.equal(mailer.sent.filter(m => m.to === 'u@test.com').length, 1);
});

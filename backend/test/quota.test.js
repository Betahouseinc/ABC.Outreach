// Live SES limits: reading them, blocking or warning before a send, and who may use our own SES account.
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeDb } = require('./fakeSupabase');
const { fakeStore, fakeMailer, baseConfig } = require('./helpers');

const tables = { org_aws_connections: [
  { org_id: 'customer', status: 'connected', role_arn: 'arn:aws:iam::222222222222:role/x', external_id: 'e', region: 'ap-south-1', max_send_rate: '14', production_access: false },
] };
require.cache[require.resolve('../db')] = { id: require.resolve('../db'), filename: require.resolve('../db'), loaded: true, exports: fakeDb(tables) };

const config = require('../config');
const { SESv2Client } = require('@aws-sdk/client-sesv2');
const { readLimits } = require('../lib/sesLimits');
const accounts = require('../lib/awsAccounts');
const { createSender } = require('../lib/sender');

const account = (quota, rest = {}) => ({ ProductionAccessEnabled: true, SendingEnabled: true, EnforcementStatus: 'HEALTHY', SendQuota: quota, ...rest });
const client = out => ({ send: async () => out });

test('limits: what is left of the day, never below zero, and -1 means no limit', async () => {
  const some = await readLimits(client(account({ Max24HourSend: 200, SentLast24Hours: 150, MaxSendRate: 14 })));
  assert.equal(some.remaining, 50);
  assert.equal(some.maxSendRate, 14);
  assert.equal(some.sandbox, false);
  assert.equal(some.sendingPaused, false);
  assert.equal((await readLimits(client(account({ Max24HourSend: 200, SentLast24Hours: 230 })))).remaining, 0);
  assert.equal('remaining' in await readLimits(client(account({ Max24HourSend: -1, SentLast24Hours: 9 }))), false);
  assert.equal((await readLimits(client(account({}, { EnforcementStatus: 'SHUTDOWN' })))).sendingPaused, true);
  assert.equal((await readLimits(client(account({}, { SendingEnabled: false })))).sendingPaused, true);
});

test('no company is house when HOUSE_ORG_IDS is empty, and our topic then touches nobody', async t => {
  t.mock.property(config, 'houseOrgIds', []);
  t.mock.property(config, 'snsTopicArn', 'arn:ours');
  assert.equal(accounts.isHouse('org1'), false);
  assert.match((await accounts.sendingStatus('org1')).error, /Connect your own Amazon SES/);
  await assert.rejects(accounts.sesFor('org1'), { name: 'NotConnectedException' });
  assert.deepEqual(await accounts.orgsForTopic('arn:ours'), []);
});

test('only listed companies are house', t => {
  t.mock.property(config, 'houseOrgIds', ['ours']);
  assert.equal(accounts.isHouse('ours'), true);
  assert.equal(accounts.isHouse('customer'), false);
});

test('sendingStatus uses live limits; a customer keeps its saved ones if they cannot be read', async t => {
  t.mock.property(config, 'houseOrgIds', ['ours']);
  t.mock.property(config, 'dryRun', false);
  t.mock.method(console, 'warn', () => {});
  const send = t.mock.method(SESv2Client.prototype, 'send', async () => account({ Max24HourSend: 50000, SentLast24Hours: 100, MaxSendRate: 5 }));
  const house = await accounts.sendingStatus('ours');
  assert.deepEqual([house.house, house.remaining, house.maxSendRate], [true, 49900, 5]);
  // Production access was granted after the account was connected: the live answer wins.
  assert.equal((await accounts.sendingStatus('customer')).sandbox, false);

  send.mock.mockImplementation(async () => { throw Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' }); });
  const unread = await accounts.sendingStatus('customer');
  assert.deepEqual([unread.limitsUnknown, unread.maxSendRate, unread.sandbox, unread.error], [true, 14, true, undefined]);
});

function setup(status, n = 5) {
  const store = fakeStore({ recipients: Array.from({ length: n }, (_, i) => ({ id: `r${i}`, campaign_id: 'c1', email: `u${i}@test.com` })), suppressed: ['u0@test.com'] });
  store.campaigns.c1 = { id: 'c1', status: 'draft', subject: 'Hi', from_name: 'A', from_email: 'news@example.com', html_body: '<p>Hi</p>', recipient_reason: 'You signed up.' };
  const mailer = fakeMailer();
  const s = createSender({ store, mailer, config: baseConfig, accounts: { sendingStatus: async () => status }, sleep: async () => {}, log: { error() {} } });
  return { store, mailer, s, c: store.campaigns.c1 };
}

test('a send is blocked when the daily limit is used up or SES has paused the account', async () => {
  for (const [status, message] of [[{ house: true, dailyLimit: 200, remaining: 0 }, /limit of 200 emails/], [{ house: true, sendingPaused: true }, /paused sending/]]) {
    const { s, c, mailer } = setup(status);
    const out = await s.startCampaign('org1', c);
    assert.equal(out.status, 400);
    assert.match(out.error, message);
    assert.equal(mailer.sent.length, 0);
    assert.equal(c.status, 'draft');
  }
});

test('a campaign bigger than what is left starts with a warning; one that fits has none', async () => {
  const big = setup({ house: true, dailyLimit: 200, remaining: 3 });
  const report = await big.s.testRun('org1', big.c);
  assert.equal(report.ok, true);
  assert.ok(report.warnings.some(w => /about 3 more emails.*try to send 4 in that time/.test(w)));
  const out = await big.s.startCampaign('org1', big.c);
  assert.equal(out.status, 200);
  assert.match(out.warning, /about 3 more emails/);
  await out.done;

  const fits = setup({ house: true, dailyLimit: 200, remaining: 4 });
  assert.deepEqual((await fits.s.testRun('org1', fits.c)).warnings, []); // 5 pending, 1 of them suppressed

  // Its own daily limit keeps a long list within what SES has left, so there's nothing to warn about.
  const drip = setup({ house: true, dailyLimit: 200, remaining: 3 }, 20);
  drip.c.daily_limit = 2;
  assert.deepEqual((await drip.s.testRun('org1', drip.c)).warnings, []);
});

test('a waiting campaign does not continue once SES has no quota left: it pauses and says why', async () => {
  const { s, c, mailer } = setup({ house: true, dailyLimit: 200, remaining: 0 });
  c.status = 'waiting';
  assert.equal((await s.continueCampaign('org1', c)).paused, true);
  assert.equal(c.status, 'paused');
  assert.match(c.last_error, /limit of 200 emails/);
  assert.equal(mailer.sent.length, 0);
});

test('unreadable limits warn but do not block, and our own rate is capped at what SES allows', async () => {
  const unknown = setup({ house: true, limitsUnknown: true });
  const report = await unknown.s.testRun('org1', unknown.c);
  assert.equal(report.ok, true);
  assert.ok(report.warnings.some(w => /Couldn't read the Amazon SES limits/.test(w)));
  const capped = setup({ house: true, maxSendRate: 1 });
  assert.equal((await capped.s.preflight('org1', capped.c)).rate, 1);
});

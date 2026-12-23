// Pause / resume, and the business-address rule for customer companies.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSender, PAUSED_BY_USER } = require('../lib/sender');
const { fakeStore, fakeMailer, baseConfig } = require('./helpers');

const campaign = { id: 'c1', status: 'draft', subject: 'Hi', from_name: 'Acme', from_email: 'news@example.com', html_body: '<body>Hello {{name}}</body>', recipient_reason: 'You asked us to keep in touch.' };
const recipients = n => Array.from({ length: n }, (_, i) => ({ id: `r${String(i).padStart(4, '0')}`, campaign_id: 'c1', email: `user${i}@test.com`, name: `User ${i}` }));

function setup({ n = 5, config = {}, accounts = null, org } = {}) {
  const store = fakeStore({ recipients: recipients(n), ...(org ? { org } : {}) });
  store.campaigns.c1 = { ...campaign };
  const mailer = fakeMailer();
  const sender = createSender({ store, mailer, config: { ...baseConfig, ...config }, accounts, sleep: async () => {}, log: { error() {} } });
  return { store, mailer, sender };
}

// A mailer that waits at the given address until released, so a test can act mid-send.
function gateAt(mailer, address) {
  let release, reached;
  const gate = new Promise(r => { release = r; });
  const atGate = new Promise(r => { reached = r; });
  const send = mailer.send;
  mailer.send = async msg => { if (msg.to === address) { reached(); await gate; } return send(msg); };
  return { release, atGate };
}

test('pause stops before the next email; resume sends only the rest, each address once', async () => {
  const { store, mailer, sender } = setup({ n: 5 });
  const g = gateAt(mailer, 'user1@test.com');
  const first = await sender.startCampaign('org1', store.campaigns.c1);
  await g.atGate; // user0 sent, user1 in flight

  assert.equal((await sender.pauseCampaign('org1', 'c1')).status, 200);
  assert.equal(store.campaigns.c1.status, 'paused');
  assert.equal(store.campaigns.c1.last_error, PAUSED_BY_USER);

  // While the in-flight email finishes, Resume is refused rather than starting a second loop.
  const early = await sender.startCampaign('org1', store.campaigns.c1);
  assert.equal(early.status, 409);
  assert.equal(store.campaigns.c1.status, 'paused');

  g.release();
  assert.deepEqual(await first.done, { stopped: true });
  assert.deepEqual(mailer.sent.map(m => m.to), ['user0@test.com', 'user1@test.com']);
  assert.equal(store.campaigns.c1.status, 'paused');
  assert.equal(store.campaigns.c1.sent_count, 2);
  assert.equal(store.recipients.filter(r => r.status === 'pending').length, 3);

  const resumed = await sender.startCampaign('org1', store.campaigns.c1);
  assert.equal(resumed.status, 200);
  await resumed.done;
  assert.deepEqual(mailer.sent.map(m => m.to), ['user0@test.com', 'user1@test.com', 'user2@test.com', 'user3@test.com', 'user4@test.com']);
  assert.equal(store.campaigns.c1.status, 'sent');
});

test('only a sending campaign can be paused', async () => {
  const { sender } = setup();
  assert.equal((await sender.pauseCampaign('org1', 'c1')).status, 409);
});

test('a campaign left on "sending" by a restart is marked paused, and can be resumed', async () => {
  const { store, mailer, sender } = setup({ n: 3 });
  store.campaigns.c1.status = 'sending';
  store.recipients[0].status = 'sent';
  const rows = await store.pauseInterruptedSends('Paused because the server restarted while sending.');
  assert.deepEqual(rows, [{ id: 'c1' }]);
  assert.equal(store.campaigns.c1.status, 'paused');
  await (await sender.startCampaign('org1', store.campaigns.c1)).done;
  assert.deepEqual(mailer.sent.map(m => m.to), ['user1@test.com', 'user2@test.com']);
});

test('a customer company must set its own address; only house companies use the server default', async () => {
  const noAddress = { id: 'org1', name: 'Customer Co', business_address: '' };
  const config = { defaultBusinessAddress: 'eXommerce, Bengaluru' };

  const customer = setup({ org: noAddress, config, accounts: { sendingStatus: async () => ({ maxSendRate: 14 }) } });
  const r = await customer.sender.startCampaign('org1', customer.store.campaigns.c1);
  assert.equal(r.status, 400);
  assert.match(r.error, /business postal address/);
  assert.equal(customer.mailer.sent.length, 0);

  const house = setup({ n: 1, org: noAddress, config, accounts: { sendingStatus: async () => ({ house: true }) } });
  await (await house.sender.startCampaign('org1', house.store.campaigns.c1)).done;
  assert.match(house.mailer.sent[0].html, /eXommerce, Bengaluru/);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { handleSesEvent } = require('../lib/sesEvents');
const { fakeStore } = require('./helpers');

function setup(status = 'sent') {
  const store = fakeStore({ recipients: [{ id: 'r1', campaign_id: 'c1', email: 'jo@x.com', status }] });
  store.events.push({ org_id: 'org1', campaign_id: 'c1', recipient_id: 'r1', message_id: 'M1', email: 'jo@x.com', type: 'send' });
  return store;
}
const mail = { messageId: 'M1', destination: ['jo@x.com'] };

test('permanent bounce suppresses the address and marks the recipient bounced', async () => {
  const store = setup();
  await handleSesEvent(store, { eventType: 'Bounce', mail, bounce: { bounceType: 'Permanent', bounceSubType: 'General', bouncedRecipients: [{ emailAddress: 'Jo@X.com' }] } });
  assert.equal(store.recipients[0].status, 'bounced');
  assert.deepEqual(store.suppressions.map(s => [s.email, s.reason]), [['jo@x.com', 'bounce']]);
  assert.ok(store.events.some(e => e.type === 'bounce'));
});

const softBounce = (messageId = 'M1') => ({ eventType: 'Bounce', mail: { ...mail, messageId }, bounce: { bounceType: 'Transient', bounceSubType: 'MailboxFull', bouncedRecipients: [{ emailAddress: 'jo@x.com' }] } });

test('a soft bounce schedules a retry and wakes a finished campaign', async () => {
  const store = setup();
  store.campaigns.c1 = { id: 'c1', status: 'sent' };
  const now = Date.parse('2026-12-01T00:00:00Z');
  await handleSesEvent(store, softBounce(), { now: () => now });
  const r = store.recipients[0];
  assert.equal(store.suppressions.length, 0);
  assert.equal(r.status, 'soft_bounced');
  assert.equal(r.soft_bounce_count, 1);
  assert.equal(r.next_attempt_at, '2026-12-01T06:00:00.000Z');
  assert.match(r.error_msg, /MailboxFull/);
  assert.deepEqual([store.campaigns.c1.status, store.campaigns.c1.next_send_at], ['waiting', '2026-12-01T06:00:00.000Z']);
});

test('soft bounces are retried twice, then the address is suppressed', async () => {
  const store = setup();
  for (const [i, id] of ['M1', 'M2', 'M3'].entries()) {
    if (i) {
      store.events.push({ org_id: 'org1', campaign_id: 'c1', recipient_id: 'r1', message_id: id, email: 'jo@x.com', type: 'send' });
      store.recipients[0].status = 'sent'; // the retry went out
    }
    await handleSesEvent(store, softBounce(id));
  }
  assert.equal(store.recipients[0].status, 'bounced');
  assert.equal(store.recipients[0].soft_bounce_count, 3);
  assert.equal(store.recipients[0].next_attempt_at, null);
  assert.deepEqual(store.suppressions.map(s => [s.email, s.reason]), [['jo@x.com', 'bounce']]);
});

test('a duplicate SNS delivery of the same bounce is counted once', async () => {
  const store = setup();
  await handleSesEvent(store, softBounce());
  await handleSesEvent(store, softBounce());
  assert.equal(store.recipients[0].soft_bounce_count, 1);
  assert.equal(store.events.filter(e => e.type === 'bounce').length, 1);
});

test('complaint suppresses and marks the recipient complained', async () => {
  const store = setup();
  await handleSesEvent(store, { eventType: 'Complaint', mail, complaint: { complaintFeedbackType: 'abuse', complainedRecipients: [{ emailAddress: 'jo@x.com' }] } });
  assert.equal(store.recipients[0].status, 'complained');
  assert.equal(store.suppressions[0].reason, 'complaint');
});

test('delivery moves sent → delivered but never overwrites a bounce', async () => {
  const store = setup();
  await handleSesEvent(store, { eventType: 'Delivery', mail, delivery: { smtpResponse: '250 OK' } });
  assert.equal(store.recipients[0].status, 'delivered');
  const bounced = setup('bounced');
  await handleSesEvent(bounced, { eventType: 'Delivery', mail, delivery: {} });
  assert.equal(bounced.recipients[0].status, 'bounced');
});

test('reject and rendering failure mark the recipient failed', async () => {
  const store = setup();
  await handleSesEvent(store, { eventType: 'Rendering Failure', mail, failure: { errorMessage: 'bad template' } });
  assert.equal(store.recipients[0].status, 'failed');
  assert.match(store.recipients[0].error_msg, /bad template/);
});

test("a customer's topic cannot touch another company's messages", async () => {
  const store = setup();
  const out = await handleSesEvent(store,
    { eventType: 'Complaint', mail, complaint: { complainedRecipients: [{ emailAddress: 'jo@x.com' }] } },
    { orgIds: ['attacker-org'] });
  assert.match(out.ignored, /another company/);
  assert.equal(store.suppressions.length, 0);
  assert.equal(store.recipients[0].status, 'sent');
});

test("a customer's topic does update its own company's messages", async () => {
  const store = setup();
  await handleSesEvent(store, { eventType: 'Complaint', mail, complaint: { complainedRecipients: [{ emailAddress: 'jo@x.com' }] } }, { orgIds: ['org1'] });
  assert.equal(store.recipients[0].status, 'complained');
});

test('events for unknown message ids are ignored; test-send bounces still suppress', async () => {
  const store = setup();
  const out = await handleSesEvent(store, { eventType: 'Bounce', mail: { messageId: 'nope' }, bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'x@y.com' }] } });
  assert.match(out.ignored, /unknown message/);
  store.events.push({ org_id: 'org1', campaign_id: 'c1', recipient_id: null, message_id: 'T1', email: 'bounce@simulator.amazonses.com', type: 'send' });
  await handleSesEvent(store, { eventType: 'Bounce', mail: { messageId: 'T1' }, bounce: { bounceType: 'Permanent', bounceSubType: 'General', bouncedRecipients: [{ emailAddress: 'bounce@simulator.amazonses.com' }] } });
  assert.ok(store.suppressions.some(s => s.email === 'bounce@simulator.amazonses.com'));
});

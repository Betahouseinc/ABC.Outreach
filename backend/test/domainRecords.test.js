const test = require('node:test');
const assert = require('node:assert/strict');
const { SESv2Client } = require('@aws-sdk/client-sesv2');
const { recordsFor, checkRecords } = require('../lib/domainRecords');
const mailer = require('../lib/mailer');

const ses = { dkimTokens: ['aaa', 'bbb', 'ccc'], dkimZone: 'dkim.amazonses.com', mailFromDomain: 'bounce.acme.com', region: 'ap-south-1' };

// zone: { 'CNAME name': [...], 'MX name': [...], 'TXT name': [...] }; an Error value is thrown.
function resolver(zone) {
  const get = async key => {
    const v = zone[key];
    if (v instanceof Error) throw v;
    if (!v) throw Object.assign(new Error('none'), { code: 'ENOTFOUND' });
    return v;
  };
  return { resolveCname: n => get(`CNAME ${n}`), resolveMx: n => get(`MX ${n}`), resolveTxt: n => get(`TXT ${n}`) };
}
const check = async (domain, s, zone) => checkRecords(domain, recordsFor(domain, s), resolver(zone));

test('lists three DKIM records, MAIL FROM for the right region, and DMARC', () => {
  const r = recordsFor('acme.com', ses);
  assert.deepEqual(r.map(x => `${x.type} ${x.name} ${x.value}`), [
    'CNAME aaa._domainkey.acme.com aaa.dkim.amazonses.com',
    'CNAME bbb._domainkey.acme.com bbb.dkim.amazonses.com',
    'CNAME ccc._domainkey.acme.com ccc.dkim.amazonses.com',
    'MX bounce.acme.com feedback-smtp.ap-south-1.amazonses.com',
    'TXT bounce.acme.com v=spf1 include:amazonses.com ~all',
    'TXT _dmarc.acme.com v=DMARC1; p=none;',
  ]);
});

test('without a MAIL FROM domain, or outside SES, only what applies is listed', () => {
  assert.deepEqual(recordsFor('acme.com', { ...ses, mailFromDomain: null }).map(r => r.purpose), ['DKIM', 'DKIM', 'DKIM', 'DMARC']);
  assert.deepEqual(recordsFor('acme.com', { exists: false }).map(r => r.purpose), ['DMARC']);
});

test('each record is found, missing, different or unknown', async () => {
  const r = await check('acme.com', ses, {
    'CNAME aaa._domainkey.acme.com': ['AAA.dkim.amazonses.com.'],
    'CNAME bbb._domainkey.acme.com': ['typo.dkim.amazonses.com'],
    'CNAME ccc._domainkey.acme.com': Object.assign(new Error('timeout'), { code: 'ETIMEOUT' }),
    'MX bounce.acme.com': [{ exchange: 'feedback-smtp.ap-south-1.amazonses.com', priority: 10 }, { exchange: 'mx.other.com', priority: 5 }],
    'TXT bounce.acme.com': [['google-site-verification=1'], ['v=spf1 include:', 'amazonses.com ~all']],
  });
  assert.deepEqual(r.map(x => x.status), ['found', 'different', 'unknown', 'different', 'found', 'missing']);
});

test("an existing DMARC policy is kept, including the parent domain's", async () => {
  const r = await check('mail.acme.com', { exists: false }, { 'TXT _dmarc.acme.com': [['v=DMARC1; p=reject']] });
  assert.deepEqual([r[0].name, r[0].value, r[0].status], ['_dmarc.acme.com', 'v=DMARC1; p=reject', 'found']);
});

test('getDomainStatus passes on DKIM tokens and MAIL FROM, and no tokens for bring-your-own DKIM', async t => {
  const identity = { VerifiedForSendingStatus: false, DkimAttributes: { Status: 'PENDING', Tokens: ['aaa'], SigningAttributesOrigin: 'AWS_SES' }, MailFromAttributes: { MailFromDomain: 'bounce.acme.com', MailFromDomainStatus: 'PENDING' } };
  const send = t.mock.method(SESv2Client.prototype, 'send', async () => identity);
  const s = await mailer.getDomainStatus('acme.com');
  assert.deepEqual([s.dkim, s.dkimTokens, s.dkimZone, s.mailFromDomain, s.region], ['PENDING', ['aaa'], 'dkim.amazonses.com', 'bounce.acme.com', 'ap-southeast-2']);
  send.mock.mockImplementation(async () => ({ ...identity, DkimAttributes: { Tokens: ['mine'], SigningAttributesOrigin: 'EXTERNAL' } }));
  assert.deepEqual((await mailer.getDomainStatus('acme.com')).dkimTokens, []);
});

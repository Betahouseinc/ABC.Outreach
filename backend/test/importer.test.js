const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRecipients } = require('../lib/csv');
const { mxStatus, planImport } = require('../lib/importer');
const { renderEmail } = require('../lib/render');

const CSV = `email,company,industry,city,leadgenai_score,fit,inbox_type,batch
  Jo@Shop.com ,Shop Co,Retail,Sydney,87,high,personal,A1
jo@shop.com,Shop Co,Retail,Sydney,87,high,personal,A1
not-an-email,X,Retail,Perth,10,low,role,A1
gone@unsub.com,Unsub Pty,Retail,Perth,50,mid,personal,A1
old@other.com,Other,Retail,Perth,50,mid,personal,A1
x@nomx.example,NoMX,Retail,Perth,50,mid,personal,A1
ok@fine.com,Fine Ltd,Fashion,Brisbane,92,high,role,A2
`;

test('the leadgen CSV: emails cleaned, every extra column becomes a merge tag', () => {
  const p = parseRecipients(CSV);
  assert.equal(p.invalid, 1);
  assert.equal(p.duplicates, 1);
  const jo = p.rows[0];
  assert.equal(jo.email, 'jo@shop.com');
  assert.deepEqual(jo.fields, { company: 'Shop Co', industry: 'Retail', city: 'Sydney', leadgenai_score: '87', fit: 'high', inbox_type: 'personal', batch: 'A1' });
  const out = renderEmail({
    campaign: { id: 'c', subject: 'Idea for {{company}}', html_body: '<p>{{company}} in {{city}} ({{industry}})</p>' },
    recipient: jo, org: { id: 'o' }, businessAddress: 'x', baseUrl: 'https://api.test', secret: 's',
  });
  assert.equal(out.subject, 'Idea for Shop Co');
  assert.match(out.html, /Shop Co in Sydney \(Retail\)/);
});

test('planImport skips suppressed, already-contacted and no-MX addresses and says why', () => {
  const p = parseRecipients(CSV);
  const mx = new Map([['shop.com', 'ok'], ['unsub.com', 'ok'], ['other.com', 'ok'], ['nomx.example', 'none'], ['fine.com', 'unknown']]);
  const plan = planImport(p.rows, { suppressed: new Set(['gone@unsub.com']), contactedElsewhere: new Set(['old@other.com']), inCampaign: new Set(), mx });
  assert.deepEqual(plan.add.map(r => r.email), ['jo@shop.com', 'ok@fine.com']);
  assert.deepEqual(plan.counts, { duplicates: 0, suppressed: 1, already_contacted: 1, no_mx: 1, mx_unknown: 1 });
  assert.deepEqual(plan.noMxDomains, ['nomx.example']);

  const again = planImport(p.rows, { inCampaign: new Set(['jo@shop.com']), contactedElsewhere: new Set(['old@other.com']), includeContacted: true });
  assert.equal(again.counts.duplicates, 1);
  assert.ok(again.add.some(r => r.email === 'old@other.com'), 'override includes previously contacted');
});

test('mxStatus: MX found, missing, null MX, unknown domain and DNS failure', async () => {
  const answers = {
    'good.com': async () => [{ exchange: 'mx.good.com', priority: 10 }],
    'nullmx.com': async () => [{ exchange: '.', priority: 0 }],
    'nodata.com': async () => { throw Object.assign(new Error('x'), { code: 'ENODATA' }); },
    'gone.com': async () => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); },
    'flaky.com': async () => { throw Object.assign(new Error('x'), { code: 'ESERVFAIL' }); },
    'slow.com': () => new Promise(() => {}),
  };
  const out = await mxStatus(Object.keys(answers).concat('good.com'), { resolveMx: d => answers[d](), timeoutMs: 20 });
  assert.deepEqual(Object.fromEntries(out), { 'good.com': 'ok', 'nullmx.com': 'none', 'nodata.com': 'none', 'gone.com': 'none', 'flaky.com': 'unknown', 'slow.com': 'unknown' });
});

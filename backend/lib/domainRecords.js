// The DNS records a sending domain needs, and whether each one is live in public DNS.
const dns = require('node:dns');

const clean = v => String(v || '').trim().toLowerCase().replace(/\.$/, '');

// ses: what mailer.getDomainStatus returned for this domain.
function recordsFor(domain, ses) {
  const records = (ses.dkimTokens || []).map(t => ({
    purpose: 'DKIM', type: 'CNAME', name: `${t}._domainkey.${domain}`, value: `${t}.${ses.dkimZone}`,
  }));
  if (ses.mailFromDomain) {
    records.push(
      { purpose: 'MAIL FROM', type: 'MX', name: ses.mailFromDomain, value: `feedback-smtp.${ses.region}.amazonses.com`, priority: 10 },
      { purpose: 'MAIL FROM', type: 'TXT', name: ses.mailFromDomain, value: 'v=spf1 include:amazonses.com ~all' },
    );
  }
  records.push({ purpose: 'DMARC', type: 'TXT', name: `_dmarc.${domain}`, value: 'v=DMARC1; p=none;' });
  return records;
}

// "No such record" is an answer; anything else (timeout, server failure) means we couldn't check.
async function lookup(fn) {
  try { return await fn(); } catch (err) {
    if (err.code === 'ENOTFOUND' || err.code === 'ENODATA') return [];
    throw err;
  }
}

const txtValues = async (resolver, name) => (await lookup(() => resolver.resolveTxt(name))).map(chunks => chunks.join(''));

// A subdomain is covered by its parent's DMARC record, so look there too. An existing policy is never replaced.
async function findDmarc(resolver, domain) {
  for (let labels = domain.split('.'); labels.length >= 2; labels = labels.slice(1)) {
    const name = `_dmarc.${labels.join('.')}`;
    const value = (await txtValues(resolver, name)).find(v => /^v=DMARC1\b/i.test(v.trim()));
    if (value) return { name, value };
  }
  return null;
}

async function checkOne(resolver, domain, r) {
  if (r.purpose === 'DMARC') {
    const found = await findDmarc(resolver, domain);
    return found ? { ...r, ...found, status: 'found' } : { ...r, status: 'missing' };
  }
  if (r.type === 'CNAME') {
    const got = await lookup(() => resolver.resolveCname(r.name));
    return { ...r, status: !got.length ? 'missing' : got.some(v => clean(v) === clean(r.value)) ? 'found' : 'different' };
  }
  if (r.type === 'MX') {
    // SES needs its own MX to be the only one on the MAIL FROM domain.
    const got = await lookup(() => resolver.resolveMx(r.name));
    return { ...r, status: !got.length ? 'missing' : got.every(m => clean(m.exchange) === clean(r.value)) ? 'found' : 'different' };
  }
  const spf = (await txtValues(resolver, r.name)).filter(v => /^v=spf1\b/i.test(v.trim()));
  return { ...r, status: !spf.length ? 'missing' : spf.length === 1 && /\binclude:amazonses\.com\b/i.test(spf[0]) ? 'found' : 'different' };
}

// Adds status to each record: found | missing | different | unknown (the lookup itself failed).
async function checkRecords(domain, records, resolver = new dns.promises.Resolver({ timeout: 3000, tries: 2 })) {
  return Promise.all(records.map(r => checkOne(resolver, domain, r).catch(() => ({ ...r, status: 'unknown' }))));
}

module.exports = { recordsFor, checkRecords };

// List hygiene for CSV imports: what to add, what to skip and why, and an optional MX check per domain.
const dnsPromises = require('dns').promises;

// For each domain: 'ok' (has MX), 'none' (domain doesn't exist, no MX or a null MX: mail would hard-bounce)
// or 'unknown' (DNS timed out or failed; not skipped).
async function mxStatus(domains, { resolveMx = d => dnsPromises.resolveMx(d), timeoutMs = 5000, concurrency = 10 } = {}) {
  const out = new Map();
  const queue = [...new Set(domains)];
  const one = async domain => {
    let timer;
    try {
      const records = await Promise.race([
        resolveMx(domain),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), timeoutMs); }),
      ]);
      // RFC 7505 null MX ("0 .") means the domain accepts no mail.
      const usable = (records || []).filter(r => r && r.exchange && r.exchange !== '.');
      out.set(domain, usable.length ? 'ok' : 'none');
    } catch (err) {
      out.set(domain, ['ENOTFOUND', 'ENODATA', 'NXDOMAIN'].includes(err.code) ? 'none' : 'unknown');
    } finally {
      clearTimeout(timer);
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) await one(queue.shift());
  });
  await Promise.all(workers);
  return out;
}

// rows: parsed CSV rows ({ email, name, fields }), already lowercased, trimmed, syntax-checked and deduped in the file.
// Each Set holds lowercased emails. mx: result of mxStatus, or null when the check is off.
function planImport(rows, { inCampaign = new Set(), suppressed = new Set(), contactedElsewhere = new Set(), includeContacted = false, mx = null } = {}) {
  const add = [];
  const counts = { duplicates: 0, suppressed: 0, already_contacted: 0, no_mx: 0, mx_unknown: 0 };
  const noMxDomains = new Set();
  for (const r of rows) {
    const domain = r.email.split('@')[1];
    if (inCampaign.has(r.email)) { counts.duplicates++; continue; }
    if (suppressed.has(r.email)) { counts.suppressed++; continue; }
    if (!includeContacted && contactedElsewhere.has(r.email)) { counts.already_contacted++; continue; }
    if (mx) {
      const st = mx.get(domain);
      if (st === 'none') { counts.no_mx++; noMxDomains.add(domain); continue; }
      if (st === 'unknown') counts.mx_unknown++;
    }
    add.push(r);
  }
  return { add, counts, noMxDomains: [...noMxDomains].sort() };
}

module.exports = { mxStatus, planImport };

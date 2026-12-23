// Parses an uploaded recipient CSV. Every column is kept in `fields` so it can be used as a merge tag.
const { parse } = require('csv-parse/sync');
const { normalizeKey } = require('./render');

// Starts with a letter or digit, no double dots, and a real-looking domain (rejects things like "'-name@x.com").
const EMAIL_RE = /^(?!.*\.\.)[a-z0-9][a-z0-9._%+'-]*@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/i;
const EMAIL_COLS = ['email', 'email_address', 'e_mail'];
const NAME_COLS = ['name', 'full_name', 'first_name'];

const OPTIONS = { skip_empty_lines: true, trim: true, bom: true, relax_column_count: true };

// If the first row holds an email address and no "email" heading, the file has no header row. Every row is then a
// person, with columns named column_1, column_2, … We don't guess which one is the name: a wrong guess would greet
// people by their company or city.
function withoutHeader(text) {
  const [first] = parse(text, { ...OPTIONS, to: 1 });
  if (!first || first.some(h => EMAIL_COLS.includes(normalizeKey(h)))) return null;
  const at = first.findIndex(v => EMAIL_RE.test(v));
  if (at < 0) return null;
  const grid = parse(text, OPTIONS);
  const width = grid.reduce((n, row) => Math.max(n, row.length), 0);
  const headers = Array.from({ length: width }, (_, i) => `column_${i + 1}`);
  const others = headers.filter((_, i) => i !== at).map(h => `{{${h}}}`);
  return {
    records: grid.map(row => Object.fromEntries(headers.map((h, i) => [h, row[i]]))),
    headers,
    emailCol: headers[at],
    notice: `This file has no header row, so its first row was read as a person and column ${at + 1} as the email address.`
      + (others.length ? ` Names were not imported. Use the other columns as ${others.slice(0, 3).join(', ')}${others.length > 3 ? ', …' : ''}, or add a header row (email, name, company, …) to the file.` : ''),
  };
}

function parseRecipients(text) {
  const bare = withoutHeader(text);
  const records = bare ? bare.records : parse(text, { ...OPTIONS, columns: true });
  if (!records.length) return { error: 'CSV is empty' };

  const headers = bare ? bare.headers : Object.keys(records[0]);
  const emailCol = bare ? bare.emailCol : headers.find(h => EMAIL_COLS.includes(normalizeKey(h)));
  if (!emailCol) return { error: 'CSV must have an "email" column' };
  const nameCol = headers.find(h => NAME_COLS.includes(normalizeKey(h)));

  const seen = new Set();
  const rows = [];
  let invalid = 0, duplicates = 0;
  for (const rec of records) {
    const email = String(rec[emailCol] || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) { invalid++; continue; }
    if (seen.has(email)) { duplicates++; continue; }
    seen.add(email);
    const fields = {};
    for (const h of headers) if (h !== emailCol) fields[normalizeKey(h)] = String(rec[h] ?? '').trim();
    rows.push({ email, name: nameCol ? String(rec[nameCol] || '').trim() : '', fields });
  }
  return { rows, invalid, duplicates, ...(bare ? { notice: bare.notice } : {}) };
}

module.exports = { parseRecipients, EMAIL_RE };

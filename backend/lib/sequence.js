// Rules for follow-up steps (Email 2, Email 3, ...). Email 1 is the campaign itself, sent on day 0.
const MAX_STEP = 5;
const DEFAULT_DELAYS = { 2: 3, 3: 7, 4: 14, 5: 21 };

// steps: the campaign's existing steps. Returns { fields } to save for step n, or { error }.
function validateStep(steps, n, body = {}) {
  if (!Number.isInteger(n) || n < 2 || n > MAX_STEP) return { error: `Follow-ups are Email 2 to Email ${MAX_STEP}` };
  const byNo = new Map(steps.map(s => [s.step_no, s]));
  const current = byNo.get(n);
  if (current && current.approved_at) return { error: `Email ${n} is approved. Withdraw the approval before editing it.` };
  if (n > 2 && !byNo.has(n - 1)) return { error: `Add Email ${n - 1} first` };

  const delay = body.delay_days === undefined || body.delay_days === '' ? (current ? current.delay_days : DEFAULT_DELAYS[n]) : Number(body.delay_days);
  if (!Number.isInteger(delay) || delay < 1 || delay > 90) return { error: 'Send it 1 to 90 days after Email 1' };
  const prev = byNo.get(n - 1), next = byNo.get(n + 1);
  if (prev && delay <= prev.delay_days) return { error: `Email ${n} must go out later than Email ${n - 1} (day ${prev.delay_days})` };
  if (next && delay >= next.delay_days) return { error: `Email ${n} must go out before Email ${n + 1} (day ${next.delay_days})` };

  const html = body.html_body === undefined ? (current && current.html_body) : String(body.html_body);
  if (!html || !html.trim()) return { error: `Write the content of Email ${n}` };
  const subject = body.subject === undefined ? (current && current.subject) || null : (String(body.subject).replace(/[\r\n]+/g, ' ').trim() || null);
  return { fields: { step_no: n, delay_days: delay, subject, html_body: html } };
}

module.exports = { MAX_STEP, DEFAULT_DELAYS, validateStep };

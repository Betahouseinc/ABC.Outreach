import { useState, useEffect } from 'react';
import { api } from '../api';

const DEFAULT_DELAYS = { 2: 3, 3: 7, 4: 14, 5: 21 };
const json = (method, body) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// Follow-up emails. Each one needs a person to approve it before anything is sent.
export default function Sequence({ campaign, confirm, onTest, testing }) {
  const [steps, setSteps] = useState([]);
  const [editing, setEditing] = useState(null); // { step_no, delay_days, subject, html_body }
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const cancelled = campaign.status === 'cancelled';

  const load = () => api(`/api/campaigns/${campaign.id}/steps`).then(r => r.json()).then(d => d.steps && setSteps(d.steps)).catch(() => {});
  useEffect(() => { load(); }, [campaign.id, campaign.status]);

  const call = async (path, opts, ok) => {
    setBusy(true); setMsg('');
    const r = await api(`/api/campaigns/${campaign.id}${path}`, opts);
    const d = await r.json().catch(() => ({}));
    setBusy(false);
    if (!r.ok) { setMsg(d.error || 'Something went wrong'); return null; }
    if (ok) setMsg(ok(d));
    await load();
    return d;
  };

  const save = async () => {
    const d = await call(`/steps/${editing.step_no}`, json('PUT', editing), () => `✓ Email ${editing.step_no} saved. Approve it when you're ready for it to go out.`);
    if (d) setEditing(null);
  };

  const approve = async s => {
    const ok = await confirm({
      title: `Approve Email ${s.step_no}?`,
      body: `It goes to everyone who got Email ${s.step_no - 1}, ${s.delay_days} days after Email 1, unless they replied, bounced or unsubscribed. ${s.eligible} ${s.eligible === 1 ? 'person is' : 'people are'} lined up now. Daily limits still apply. You can withdraw the approval at any time.`,
      confirmLabel: `Approve Email ${s.step_no}`,
    });
    if (ok) call(`/steps/${s.step_no}/approve`, { method: 'POST' }, d => `✓ Email ${s.step_no} approved for ${d.eligible} people so far.`);
  };

  const next = (steps.length ? steps[steps.length - 1].step_no : 1) + 1;

  return (
    <section className="card" style={{ flex: '1 1 100%' }} aria-label="Follow-up emails">
      <h3>Follow-up emails</h3>
      <p className="card-sub" style={{ marginBottom: 14 }}>
        Each follow-up goes only after you approve it, and never to anyone who replied, bounced or unsubscribed.
        Use “Mark as replied” below when someone answers.
      </p>
      {msg && <div className={`alert ${msg.startsWith('✓') ? 'alert-success' : 'alert-danger'}`} role="status">{msg}</div>}
      <div className="table-wrap">
        <table>
          <thead><tr><th scope="col">Email</th><th scope="col">Sends on</th><th scope="col">Subject</th><th scope="col">Status</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            <tr><td>Email 1</td><td>Day 0</td><td>{campaign.subject}</td><td><span className={`badge badge-${campaign.status}`}>{campaign.status}</span></td><td /></tr>
            {steps.map(s => (
              <tr key={s.step_no}>
                <td>Email {s.step_no}</td>
                <td>Day {s.delay_days}</td>
                <td>{s.subject || <span style={{ color: 'var(--text2)' }}>Re: {campaign.subject}</span>}</td>
                <td>
                  {s.approved_at ? <span className="badge badge-sent">approved</span> : <span className="badge badge-draft">not approved</span>}
                  <div className="cell-sub">{s.eligible} lined up</div>
                </td>
                <td style={{ whiteSpace: 'nowrap', textAlign: 'right' }}>
                  <button className="btn btn-ghost btn-sm" disabled={testing} onClick={() => onTest(s.step_no)}>Test to me</button>
                  {!s.approved_at && !cancelled && <>
                    <button className="btn btn-ghost btn-sm" onClick={() => setEditing({ step_no: s.step_no, delay_days: s.delay_days, subject: s.subject || '', html_body: s.html_body })}>Edit</button>
                    <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => approve(s)}>Approve</button>
                  </>}
                  {s.approved_at && <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => call(`/steps/${s.step_no}/unapprove`, { method: 'POST' }, () => `Email ${s.step_no} and any later emails won't be sent until approved again.`)}>Withdraw approval</button>}
                  {!s.approved_at && s.step_no === next - 1 && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => call(`/steps/${s.step_no}`, { method: 'DELETE' }, () => `Email ${s.step_no} removed.`)}>Remove</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {editing ? (
        <div style={{ marginTop: 16 }}>
          <h3 style={{ fontSize: 15, marginBottom: 12 }}>Email {editing.step_no}</h3>
          <div className="form-row">
            <div className="form-group"><label htmlFor="st-delay">Days after Email 1</label>
              <input id="st-delay" type="number" min="1" max="90" value={editing.delay_days} onChange={e => setEditing({ ...editing, delay_days: Number(e.target.value) })} /></div>
            <div className="form-group"><label htmlFor="st-subject">Subject</label>
              <input id="st-subject" value={editing.subject} onChange={e => setEditing({ ...editing, subject: e.target.value })} placeholder={`Re: ${campaign.subject}`} />
              <p className="form-hint">Leave empty to reply in the same thread (“Re: …”).</p></div>
          </div>
          <div className="form-group"><label htmlFor="st-html">Email HTML</label>
            <textarea id="st-html" value={editing.html_body} onChange={e => setEditing({ ...editing, html_body: e.target.value })}
              style={{ minHeight: 180, fontFamily: 'ui-monospace, Menlo, Consolas, monospace', fontSize: 12.5 }}
              placeholder="<p>Hi {{first_name}}, just bumping this in case it got buried…</p>" /></div>
          <div style={{ display: 'flex', gap: 10 }}>
            <button className="btn btn-primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</button>
            <button className="btn btn-secondary" onClick={() => setEditing(null)}>Cancel</button>
          </div>
        </div>
      ) : (!cancelled && next <= 5 && (
        <button className="btn btn-secondary" style={{ marginTop: 14 }} onClick={() => setEditing({ step_no: next, delay_days: DEFAULT_DELAYS[next], subject: '', html_body: '' })}>
          + Add Email {next} (day {DEFAULT_DELAYS[next]})
        </button>
      ))}
    </section>
  );
}

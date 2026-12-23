import { useState, useEffect } from 'react';
import { api } from '../api';

const STATUS = {
  found: ['Live', 'badge-sent'],
  missing: ['Not found', 'badge-draft'],
  different: ['Different value', 'badge-failed'],
  unknown: ["Couldn't check", 'badge-draft'],
};

function Copyable({ text }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* the text can still be selected */ }
  };
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <span style={{ fontFamily: 'ui-monospace, Menlo, Consolas, monospace', fontSize: 12, wordBreak: 'break-all', whiteSpace: 'normal', userSelect: 'all' }}>{text}</span>
      <button type="button" className="btn btn-ghost btn-sm" onClick={copy} aria-label={`Copy ${text}`}>{copied ? 'Copied' : 'Copy'}</button>
    </div>
  );
}

// The exact DNS records one sending domain needs, and whether each is live.
export default function DomainRecords({ domain, house }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setLoading(true); setError('');
    try {
      const r = await api(`/api/settings/domains/${domain.id}/records`);
      const out = await r.json();
      if (r.ok) setD(out); else setError(out.error);
    } catch { setError("Couldn't load the DNS records. Try again."); }
    setLoading(false);
  };
  useEffect(() => { load(); }, [domain.id]);

  if (error) return <div className="alert alert-danger" role="alert" style={{ margin: '6px 0' }}>{error}</div>;
  if (!d) return <p style={{ fontSize: 13, color: 'var(--text2)', padding: '6px 0' }}>Loading DNS records…</p>;

  const ses = house ? 'Amazon SES' : 'your Amazon SES account';
  return (
    <div style={{ padding: '6px 0', whiteSpace: 'normal' }}>
      {!d.in_ses ? (
        <div className="alert alert-info">
          <strong>{d.domain} isn't in {ses} yet.</strong> In the SES console, in the region you send from, choose Identities → Create identity → Domain,
          enter {d.domain} and keep Easy DKIM on. Then click Check again here: three DKIM records will appear.
        </div>
      ) : (
        <p style={{ fontSize: 13, color: 'var(--text2)', marginBottom: 10 }}>
          Add these at the company that manages DNS for {d.domain}. Many providers add the domain for you: if yours does, leave the domain
          off the end of the name.
        </p>
      )}
      <table>
        <thead><tr><th>For</th><th>Type</th><th>Name</th><th>Value</th><th>Status</th></tr></thead>
        <tbody>
          {d.records.map(r => {
            const [label, cls] = STATUS[r.status];
            return (
              <tr key={`${r.type}-${r.name}`}>
                <td style={{ whiteSpace: 'nowrap' }}>{r.purpose}</td>
                <td>{r.type}</td>
                <td><Copyable text={r.name} /></td>
                <td><Copyable text={r.value} />{r.priority && <span className="form-hint">Priority {r.priority}</span>}</td>
                <td><span className={`badge ${cls}`} style={{ whiteSpace: 'nowrap' }}>{label}</span></td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <ul style={{ fontSize: 12.5, color: 'var(--text2)', margin: '12px 0', paddingLeft: 18 }}>
        <li><strong>DKIM</strong> is required: all three records must be live before the domain can send.</li>
        {d.in_ses && !d.mail_from_domain && (
          <li><strong>MAIL FROM</strong> is optional but recommended. In SES, open {d.domain} → Custom MAIL FROM domain, enter bounce.{d.domain}, and its two records will appear here.</li>
        )}
        <li><strong>DMARC</strong> is one record per domain. If you already have one, keep it: don't add a second.</li>
      </ul>
      <button type="button" className="btn btn-secondary btn-sm" onClick={load} disabled={loading}>{loading ? 'Checking…' : 'Check again'}</button>
      <span style={{ fontSize: 12, color: 'var(--text3)', marginLeft: 10 }}>New records usually show within an hour, but can take up to 72.</span>
    </div>
  );
}

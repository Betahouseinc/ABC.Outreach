// Result of a CSV upload: what was imported and what was skipped, and why.
export function ImportSummary({ result, onClose }) {
  const s = result.summary || { imported: result.added, duplicates: result.skipped?.duplicates || 0, invalid: result.skipped?.invalid || 0 };
  const rows = [
    ['Imported', s.imported],
    ['Duplicates', s.duplicates, 'Twice in the file, or already in this campaign'],
    ['Invalid', s.invalid, 'Not a valid email address'],
    ['Suppressed', s.suppressed, 'Unsubscribed, bounced or complained before'],
    ['Already contacted', s.already_contacted, 'In another campaign that has gone out'],
    ['No mail server', s.no_mx, 'The domain has no MX record, so mail would bounce'],
  ].filter(([, n], i) => i === 0 || n);
  return (
    <div className="alert alert-success" role="status" style={{ display: 'block' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'baseline' }}>
        <strong>✓ {s.imported.toLocaleString()} imported, {result.total.toLocaleString()} in this campaign</strong>
        {onClose && <button className="btn btn-ghost btn-sm" onClick={onClose}>Close</button>}
      </div>
      <dl style={{ display: 'grid', gridTemplateColumns: 'max-content max-content 1fr', gap: '4px 14px', marginTop: 10, fontSize: 13 }}>
        {rows.map(([label, n, why]) => (
          <div key={label} style={{ display: 'contents' }}>
            <dt style={{ fontWeight: 600 }}>{label}</dt><dd>{(n || 0).toLocaleString()}</dd><dd style={{ color: 'var(--text2)' }}>{why || ''}</dd>
          </div>
        ))}
      </dl>
      {result.notice && <p style={{ fontSize: 13, marginTop: 10, color: 'var(--text)' }}><strong>Check this:</strong> {result.notice}</p>}
      {s.mx_checked && s.mx_unknown > 0 && <p style={{ fontSize: 12.5, marginTop: 8 }}>{s.mx_unknown} address{s.mx_unknown === 1 ? '' : 'es'} imported although the MX check didn't get an answer.</p>}
      {result.no_mx_domains?.length > 0 && <p style={{ fontSize: 12.5, marginTop: 8 }}>Domains with no mail server: {result.no_mx_domains.join(', ')}</p>}
    </div>
  );
}

// Upload options shared by the New campaign wizard and the campaign page.
export function ImportOptions({ value, onChange }) {
  return (
    <div style={{ marginTop: 12 }}>
      <label className="check-row">
        <input type="checkbox" checked={value.checkMx} onChange={e => onChange({ ...value, checkMx: e.target.checked })} />
        <span>Check each domain has a mail server (MX) and skip those that don't. Slower for big files.</span>
      </label>
      <label className="check-row">
        <input type="checkbox" checked={value.includeContacted} onChange={e => onChange({ ...value, includeContacted: e.target.checked })} />
        <span>Include people already emailed in another campaign (normally skipped).</span>
      </label>
    </div>
  );
}

export function importForm(file, opts) {
  const fd = new FormData();
  fd.append('file', file);
  if (opts.checkMx) fd.append('check_mx', 'true');
  if (opts.includeContacted) fd.append('include_contacted', 'true');
  return fd;
}

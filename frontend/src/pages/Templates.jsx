import { useState, useEffect, useRef } from 'react';
import { api } from '../api';
import { Icon, useConfirm } from '../ui';

const CATS = ['Newsletter', 'Marketing', 'Onboarding', 'Events', 'Transactional', 'Custom'];
const EMPTY = { name: '', category: '', subject: '', html_body: '' };

// Starter templates are seeded per org with "tpl_" ids. They are never changed: editing one saves a copy.
const isBuiltIn = t => String(t.id).startsWith('tpl_');

// Same tag syntax and normalisation as the backend's renderer (backend/lib/render.js).
const TAG_RE = /\{\{\s*([a-zA-Z0-9_ -]+?)\s*\}\}/g;
const normalizeKey = k => String(k).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
export function detectVariables(...texts) {
  const out = new Set();
  for (const s of texts) for (const m of String(s || '').matchAll(TAG_RE)) out.add(normalizeKey(m[1]));
  return [...out];
}

const fmtDate = iso => {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
};

const readJson = async r => { try { return await r.json(); } catch { return {}; } };

export default function Templates() {
  const [dialog, confirm] = useConfirm();
  const [templates, setTemplates] = useState([]);
  const [selected, setSelected] = useState(null);
  // editor: null, or { mode: 'new' | 'edit' | 'copy', template }
  const [editor, setEditor] = useState(null);
  // apply: null, or { template, campaigns } — offered after an edit when unfinished campaigns use the template
  const [apply, setApply] = useState(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const load = async () => {
    try {
      const r = await api('/api/templates');
      const d = await readJson(r);
      if (!r.ok) throw new Error(d.error || 'Could not load templates');
      setTemplates(d);
      setSelected(s => (s ? d.find(t => t.id === s.id) || null : null));
    } catch (e) { setErr(e.message); }
  };
  useEffect(() => { load(); }, []);

  const notify = text => { setErr(''); setMsg(text); };
  const fail = text => { setMsg(''); setErr(text); };

  const openEditor = t => setEditor(t ? { mode: isBuiltIn(t) ? 'copy' : 'edit', template: t } : { mode: 'new', template: null });

  const onSaved = async ({ template, mode, campaigns }) => {
    setEditor(null);
    notify(mode === 'edit' ? `“${template.name}” updated.` : mode === 'copy' ? `Saved as a new template: “${template.name}”.` : 'Template saved!');
    await load();
    if (mode === 'edit' && campaigns?.length) setApply({ template, campaigns });
  };

  const duplicate = async t => {
    const r = await api(`/api/templates/${t.id}/duplicate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const d = await readJson(r);
    if (!r.ok) { fail(d.error || 'Could not duplicate the template'); return; }
    notify(`Duplicated as “${d.name}”.`);
    load();
  };

  const del = async (id, name) => {
    if (!(await confirm({ title: `Delete “${name}”?`, body: 'Campaigns already created from it are not affected.', confirmLabel: 'Delete template', danger: true }))) return;
    const r = await api(`/api/templates/${id}`, { method: 'DELETE' });
    if (!r.ok) { fail((await readJson(r)).error || 'Could not delete the template'); return; }
    if (selected?.id === id) setSelected(null);
    load();
  };

  return (
    <div>
      {dialog}
      <div className="page-header">
        <div>
          <h2>Templates</h2>
          <p>{templates.length} template{templates.length !== 1 ? 's' : ''}</p>
        </div>
        <button className="btn btn-primary" onClick={() => openEditor(null)}>
          <Icon name="plus" size={16} strokeWidth={2.4} /> New template
        </button>
      </div>

      {msg && <div className="alert alert-success" role="status" style={{ marginBottom: 20 }}>{msg}</div>}
      {err && <div className="alert alert-danger" role="alert" style={{ marginBottom: 20 }}>{err}</div>}

      <div style={{ display: 'grid', gridTemplateColumns: selected ? '280px 1fr' : '1fr', gap: 20 }}>
        <div>
          <div className="template-grid" style={{ gridTemplateColumns: selected ? '1fr' : 'repeat(auto-fill, minmax(200px,1fr))' }}>
            {templates.map(t => (
              <div key={t.id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }} data-template={t.id}>
                <button type="button" aria-pressed={selected?.id === t.id} className={`template-card${selected?.id === t.id ? ' selected' : ''}`} onClick={() => setSelected(selected?.id === t.id ? null : t)}>
                  <div className="cat">{t.category || 'Custom'}{isBuiltIn(t) && <span style={{ color: 'var(--text3)', marginLeft: 6 }}>· Starter</span>}</div>
                  <div className="name">{t.name}</div>
                  <div className="subj">{t.subject}</div>
                  {t.updated_at && <div style={{ fontSize: 11.5, color: 'var(--text3)', marginTop: 6 }}>Last edited {fmtDate(t.updated_at)}</div>}
                </button>
                <div style={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>
                  <button className="btn btn-ghost btn-sm" onClick={() => openEditor(t)} aria-label={`Edit ${t.name}`}
                    title={isBuiltIn(t) ? 'Starter templates are saved as a copy' : undefined}>Edit</button>
                  <button className="btn btn-ghost btn-sm" onClick={() => duplicate(t)} aria-label={`Duplicate ${t.name}`}>Duplicate</button>
                  {!isBuiltIn(t) && (
                    <button className="btn btn-ghost btn-sm" style={{ color: 'var(--danger)' }} onClick={() => del(t.id, t.name)} aria-label={`Delete ${t.name}`}>Delete</button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>

        {selected && (
          <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
            <div style={{ padding: '16px 20px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div style={{ minWidth: 0 }}>
                <span style={{ fontWeight: 600 }}>{selected.name}</span>
                <span style={{ color: 'var(--text2)', fontSize: 12, marginLeft: 10 }}>{selected.subject}</span>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexShrink: 0 }}>
                <button className="btn btn-secondary btn-sm" onClick={() => openEditor(selected)}>Edit</button>
                <button className="modal-close" aria-label="Close preview" onClick={() => setSelected(null)}>×</button>
              </div>
            </div>
            <iframe srcDoc={selected.html_body} sandbox="" style={{ width: '100%', height: 600, border: 'none', display: 'block', background: '#fff' }} title="Template preview" />
            <div style={{ padding: '12px 20px', borderTop: '1px solid var(--border)', background: 'var(--bg3)' }}>
              <p style={{ fontSize: 12, color: 'var(--text3)' }}>Variables use <span className="tag">{`{{variable_name}}`}</span> syntax — replace with your content when building campaigns.</p>
            </div>
          </div>
        )}
      </div>

      {editor && <TemplateForm key={editor.template?.id || 'new'} {...editor} onClose={() => setEditor(null)} onSaved={onSaved} />}
      {apply && <ApplyToCampaigns {...apply} onClose={() => setApply(null)} onDone={text => { setApply(null); notify(text); }} />}
    </div>
  );
}

// One form for New, Edit and "edit a starter template" (copy).
//   new:  POST /api/templates
//   edit: PUT  /api/templates/:id         (updates the same row)
//   copy: POST /api/templates/:id/duplicate with the edited fields (the starter is never changed)
function TemplateForm({ mode, template, onClose, onSaved }) {
  const [form, setForm] = useState(() => template ? {
    name: mode === 'copy' ? `${template.name} (copy)` : template.name,
    category: template.category || '', subject: template.subject, html_body: template.html_body,
  } : EMPTY);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [usage, setUsage] = useState([]); // unfinished campaigns built from this template (edit mode only)
  const [confirming, setConfirming] = useState(false);
  const firstRef = useRef();

  useEffect(() => {
    firstRef.current?.focus();
    if (mode === 'edit') {
      api(`/api/templates/${template.id}/usage`).then(r => (r.ok ? r.json() : { campaigns: [] }))
        .then(d => setUsage(d.campaigns || [])).catch(() => {});
    }
    const esc = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, []);

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const vars = detectVariables(form.subject, form.html_body);

  const save = async () => {
    setError('');
    if (!form.name.trim() || !form.subject.trim() || !form.html_body.trim()) { setError('Name, subject and HTML body are required.'); return; }
    if (mode === 'edit' && usage.length && !confirming) { setConfirming(true); return; }
    setBusy(true);
    try {
      const [path, method] = mode === 'edit' ? [`/api/templates/${template.id}`, 'PUT']
        : mode === 'copy' ? [`/api/templates/${template.id}/duplicate`, 'POST']
        : ['/api/templates', 'POST'];
      const r = await api(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form) });
      const d = await readJson(r);
      if (!r.ok) throw new Error(d.error || `Could not save (error ${r.status})`);
      onSaved({ template: d, mode, campaigns: usage });
    } catch (e) {
      setError(e.message === 'Failed to fetch' ? 'Could not reach the server. Your changes are still here; try again.' : e.message);
      setConfirming(false);
      setBusy(false);
    }
  };

  const title = mode === 'edit' ? 'Edit template' : mode === 'copy' ? 'Edit starter template' : 'New Template';
  const saveLabel = mode === 'edit' ? 'Save changes' : mode === 'copy' ? 'Save as new template' : 'Save Template';
  const active = usage.filter(c => c.status !== 'draft');

  return (
    <div className="modal-overlay" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="tpl-form-title" style={{ maxWidth: 1080 }}>
        <div className="modal-header">
          <h3 id="tpl-form-title">{title}</h3>
          <button className="modal-close" aria-label="Close" onClick={onClose}>×</button>
        </div>

        {mode === 'copy' && (
          <div className="alert alert-info">“{template.name}” is a starter template, so it isn’t changed. Saving creates a new template of your own.</div>
        )}
        {mode === 'edit' && usage.length > 0 && (
          <div className="alert alert-info" data-testid="usage-warning">
            {active.length > 0
              ? <>This template is used by {active.length} active campaign{active.length !== 1 ? 's' : ''}{usage.length > active.length ? ` and ${usage.length - active.length} draft${usage.length - active.length !== 1 ? 's' : ''}` : ''}. </>
              : <>This template is used by {usage.length} draft campaign{usage.length !== 1 ? 's' : ''}. </>}
            Saving won’t change them: each campaign keeps its own copy of the email. After saving you can choose which ones to update.
          </div>
        )}
        {error && <div className="alert alert-danger" role="alert">{error}</div>}

        <div className="form-row">
          <div className="form-group">
            <label htmlFor="tpl-name">Template Name</label>
            <input id="tpl-name" ref={firstRef} value={form.name} onChange={e => set('name', e.target.value)} placeholder="My Template" />
          </div>
          <div className="form-group">
            <label htmlFor="tpl-category">Category</label>
            <select id="tpl-category" value={form.category} onChange={e => set('category', e.target.value)}>
              <option value="">Select...</option>
              {[...new Set([...CATS, form.category].filter(Boolean))].map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
        </div>
        <div className="form-group">
          <label htmlFor="tpl-subject">Default Subject</label>
          <input id="tpl-subject" value={form.subject} onChange={e => set('subject', e.target.value)} placeholder="Subject line..." />
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16 }}>
          <div className="form-group" style={{ flex: '1 1 420px', marginBottom: 0 }}>
            <label htmlFor="tpl-html">HTML Body</label>
            <textarea id="tpl-html" value={form.html_body} onChange={e => set('html_body', e.target.value)} placeholder="Paste your HTML email here..."
              style={{ minHeight: 360, fontFamily: 'ui-monospace, Menlo, Consolas, monospace', fontSize: 12 }} />
            <div className="form-hint" data-testid="detected-variables">
              {vars.length
                ? <>Detected variables: {vars.map(v => <span key={v} className="tag">{`{{${v}}}`}</span>)}</>
                : <>No variables yet. Add placeholders like <span className="tag">{'{{first_name}}'}</span> to the subject or body.</>}
            </div>
          </div>
          <div style={{ flex: '1 1 420px', display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span style={{ fontSize: 13, fontWeight: 600 }}>Preview</span>
            <div style={{ border: '1px solid var(--border)', borderRadius: 10, overflow: 'hidden', background: '#fff' }}>
              <iframe srcDoc={form.html_body} sandbox="" title="Live preview" style={{ width: '100%', height: 400, border: 'none', display: 'block' }} />
            </div>
          </div>
        </div>

        {confirming && (
          <div className="alert alert-info" role="alert" style={{ marginTop: 18, marginBottom: 0 }}>
            Save changes to this template? The {usage.length} campaign{usage.length !== 1 ? 's' : ''} using it keep{usage.length === 1 ? 's' : ''} {usage.length === 1 ? 'its' : 'their'} current email unless you apply the changes next.
          </div>
        )}
        <div className="modal-footer">
          <button className="btn btn-secondary" onClick={confirming ? () => setConfirming(false) : onClose}>{confirming ? 'Back' : 'Cancel'}</button>
          <button className="btn btn-primary" onClick={save} disabled={busy}>{busy ? 'Saving…' : confirming ? 'Yes, save template' : saveLabel}</button>
        </div>
      </div>
    </div>
  );
}

// Offered after an edit: push the saved template to chosen unfinished campaigns. Nothing is pre-selected.
// Sending campaigns can't be changed mid-send (the send loop keeps the email it started with), so they're listed but disabled.
function ApplyToCampaigns({ template, campaigns, onClose, onDone }) {
  const [picked, setPicked] = useState([]);
  const [withSubject, setWithSubject] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const toggle = id => setPicked(p => (p.includes(id) ? p.filter(x => x !== id) : [...p, id]));

  const run = async () => {
    setBusy(true); setError('');
    try {
      const r = await api(`/api/templates/${template.id}/apply`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ campaign_ids: picked, include_subject: withSubject }),
      });
      const d = await readJson(r);
      if (!r.ok) throw new Error(d.error || 'Could not update the campaigns');
      const n = d.updated.length, s = d.skipped.length;
      onDone(`“${template.name}” updated and applied to ${n} campaign${n !== 1 ? 's' : ''}.${s ? ` ${s} skipped because ${s === 1 ? 'it' : 'they'} started sending or changed.` : ''}`);
    } catch (e) {
      setError(e.message === 'Failed to fetch' ? 'Could not reach the server. Try again.' : e.message);
      setBusy(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="apply-title" style={{ maxWidth: 560 }}>
        <div className="modal-header">
          <h3 id="apply-title">Apply changes to campaigns?</h3>
          <button className="modal-close" aria-label="Close" onClick={onClose}>×</button>
        </div>
        <p className="modal-body" style={{ marginBottom: 14 }}>
          “{template.name}” is saved. These campaigns were built from it and still have the old email. Choose any you want to update; emails already sent are never changed.
        </p>
        {error && <div className="alert alert-danger" role="alert">{error}</div>}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}>
          {campaigns.map(c => {
            const sending = c.status === 'sending';
            return (
              <label key={c.id} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', opacity: sending ? 0.6 : 1, cursor: sending ? 'not-allowed' : 'pointer' }}>
                <input type="checkbox" disabled={sending} checked={picked.includes(c.id)} onChange={() => toggle(c.id)} style={{ marginTop: 3 }} />
                <span>
                  <span style={{ fontWeight: 600 }}>{c.name}</span> <span className="tag">{c.status}</span>
                  {sending && <span style={{ display: 'block', fontSize: 12, color: 'var(--text3)' }}>Sending now. Pause it first to change its email.</span>}
                  {c.status === 'paused' && <span style={{ display: 'block', fontSize: 12, color: 'var(--text3)' }}>Recipients not yet emailed will get the new version when you resume.</span>}
                </span>
              </label>
            );
          })}
        </div>
        <label style={{ display: 'flex', gap: 10, alignItems: 'center', fontSize: 13.5 }}>
          <input type="checkbox" checked={withSubject} onChange={e => setWithSubject(e.target.checked)} />
          Also replace the subject line with the template’s
        </label>
        <div className="modal-footer">
          <button className="btn btn-secondary" onClick={onClose}>Not now</button>
          <button className="btn btn-primary" onClick={run} disabled={busy || !picked.length}>{busy ? 'Applying…' : `Apply to ${picked.length || ''} selected`.replace('  ', ' ')}</button>
        </div>
      </div>
    </div>
  );
}

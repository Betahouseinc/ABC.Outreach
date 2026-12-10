// Minimal in-memory stand-in for the Supabase query builder: only what routes/templates.js and the
// recipient upload in routes/campaigns.js use.
function fakeDb(tables) {
  const from = name => {
    const rows = tables[name] || (tables[name] = []);
    let op = 'select', payload = null, filters = [], wantRows = false, single = null, head = false, slice = null;
    const match = r => filters.every(f => f(r));
    const q = {
      select(cols, opts = {}) { if (op === 'select') head = !!opts.head; else wantRows = true; return q; },
      insert(v) { op = 'insert'; payload = Array.isArray(v) ? v : [v]; return q; },
      update(v) { op = 'update'; payload = v; return q; },
      delete() { op = 'delete'; return q; },
      eq(k, v) { filters.push(r => r[k] === v); return q; },
      in(k, vs) { filters.push(r => vs.includes(r[k])); return q; },
      neq(k, v) { filters.push(r => r[k] !== v); return q; },
      order() { return q; },
      range(a, b) { slice = [a, b + 1]; return q; },
      single() { single = 'single'; return q; },
      maybeSingle() { single = 'maybe'; return q; },
      then(resolve, reject) {
        try {
          let out;
          if (op === 'select') out = rows.filter(match).map(r => ({ ...r }));
          if (op === 'select' && slice) out = out.slice(...slice);
          if (op === 'insert') {
            if (payload.some(p => rows.some(r => r.id === p.id))) return resolve({ data: null, error: { message: 'duplicate key' } });
            const now = new Date().toISOString();
            out = payload.map(p => ({ created_at: now, updated_at: now, ...p }));
            rows.push(...out);
          }
          if (op === 'update') {
            out = rows.filter(match);
            out.forEach(r => Object.assign(r, payload, name === 'templates' ? { updated_at: new Date(Date.now() + 1000).toISOString() } : {}));
            out = out.map(r => ({ ...r }));
          }
          if (op === 'delete') {
            out = rows.filter(match);
            tables[name] = rows.filter(r => !match(r));
            rows.length = 0; rows.push(...tables[name]); tables[name] = rows;
          }
          if (head) return resolve({ count: out.length, data: null, error: null });
          if (single === 'single') return resolve(out.length === 1 ? { data: out[0], error: null } : { data: null, error: { message: 'not found' } });
          if (single === 'maybe') return resolve({ data: out[0] || null, error: null });
          resolve({ data: op === 'select' || wantRows || op === 'insert' ? out : null, error: null });
        } catch (e) { reject(e); }
      },
    };
    return q;
  };
  return { from };
}

module.exports = { fakeDb };

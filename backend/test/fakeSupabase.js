// Minimal in-memory stand-in for the Supabase query builder: only what the tested routes and lib/store.js use.
// Like Supabase, a select returns at most 1000 rows.
function fakeDb(tables) {
  const from = name => {
    const rows = tables[name] || (tables[name] = []);
    let op = 'select', payload = null, filters = [], wantRows = false, single = null, head = false, slice = null, sort = null, max = 1000;
    const match = r => filters.every(f => f(r));
    const q = {
      select(cols, opts = {}) { if (op === 'select') head = !!opts.head; else wantRows = true; return q; },
      insert(v) { op = 'insert'; payload = Array.isArray(v) ? v : [v]; return q; },
      update(v) { op = 'update'; payload = v; return q; },
      upsert(v, { onConflict }) { op = 'upsert'; payload = v; single = 'maybe'; filters = [r => r[onConflict] === v[onConflict]]; return q; },
      delete() { op = 'delete'; return q; },
      eq(k, v) { filters.push(r => r[k] === v); return q; },
      in(k, vs) { filters.push(r => vs.includes(r[k])); return q; },
      neq(k, v) { filters.push(r => r[k] !== v); return q; },
      not(k, op, v) { if (op !== 'is') throw new Error(`fakeDb: not(${op}) isn't supported`); filters.push(r => (r[k] ?? null) !== v); return q; },
      gt(k, v) { filters.push(r => r[k] > v); return q; },
      lte(k, v) { filters.push(r => r[k] <= v); return q; },
      is(k, v) { filters.push(r => (r[k] ?? null) === v); return q; },
      order(k) { sort = k; return q; },
      limit(n) { max = Math.min(n, 1000); return q; },
      range(a, b) { slice = [a, b + 1]; return q; },
      single() { single = 'single'; return q; },
      maybeSingle() { single = 'maybe'; return q; },
      then(resolve, reject) {
        try {
          let out;
          if (op === 'select') out = rows.filter(match).map(r => ({ ...r }));
          if (op === 'select' && sort === 'id') out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          if (op === 'select' && slice) out = out.slice(...slice);
          if (op === 'select' && !head) out = out.slice(0, max);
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
          if (op === 'upsert') {
            const hit = rows.find(match);
            if (hit) Object.assign(hit, payload); else rows.push({ ...payload });
            out = [{ ...rows.find(match) }];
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

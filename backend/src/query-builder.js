// Translates a subset of PostgREST URL syntax into parameterised SQL.
// Supports the surface the Lovable frontend uses.

const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

function assertIdent(name) {
  if (!IDENT_RE.test(name)) {
    const err = new Error(`Invalid identifier: ${name}`);
    err.code = 'PGRST100';
    err.status = 400;
    throw err;
  }
  return name;
}

function qi(name) {
  assertIdent(name);
  return `"${name}"`;
}

function parseFilterExpr(raw) {
  let s = String(raw);
  let negate = false;
  if (s.startsWith('not.')) { negate = true; s = s.slice(4); }
  const dot = s.indexOf('.');
  if (dot === -1) {
    const err = new Error(`Malformed filter: ${raw}`);
    err.code = 'PGRST100';
    err.status = 400;
    throw err;
  }
  return { op: s.slice(0, dot), value: s.slice(dot + 1), negate };
}

function coerce(v) {
  if (v === 'null') return null;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (/^-?\d+$/.test(v)) return Number(v);
  if (/^-?\d+\.\d+$/.test(v)) return Number(v);
  return v;
}

function parseInList(raw) {
  const inner = raw.replace(/^\(/, '').replace(/\)$/, '');
  if (!inner) return [];
  return inner.split(',').map((s) => coerce(s.trim()));
}

function renderFilter(col, op, value, params) {
  assertIdent(col);
  const colSql = `"${col}"`;
  let sql;
  switch (op) {
    case 'eq': params.push(coerce(value)); sql = `${colSql} = $${params.length}`; break;
    case 'neq': params.push(coerce(value)); sql = `${colSql} <> $${params.length}`; break;
    case 'gt': params.push(coerce(value)); sql = `${colSql} > $${params.length}`; break;
    case 'gte': params.push(coerce(value)); sql = `${colSql} >= $${params.length}`; break;
    case 'lt': params.push(coerce(value)); sql = `${colSql} < $${params.length}`; break;
    case 'lte': params.push(coerce(value)); sql = `${colSql} <= $${params.length}`; break;
    case 'like': params.push(String(value).replace(/\*/g, '%')); sql = `${colSql} LIKE $${params.length}`; break;
    case 'ilike': params.push(String(value).replace(/\*/g, '%')); sql = `${colSql} ILIKE $${params.length}`; break;
    case 'is': {
      const v = value.toLowerCase();
      if (v === 'null') sql = `${colSql} IS NULL`;
      else if (v === 'true') sql = `${colSql} IS TRUE`;
      else if (v === 'false') sql = `${colSql} IS FALSE`;
      else throw Object.assign(new Error(`is.${value} not supported`), { status: 400, code: 'PGRST100' });
      break;
    }
    case 'in': {
      const list = parseInList(value);
      if (list.length === 0) { sql = 'FALSE'; }
      else {
        const placeholders = list.map((v) => { params.push(v); return `$${params.length}`; });
        sql = `${colSql} IN (${placeholders.join(',')})`;
      }
      break;
    }
    case 'contains':
      params.push(JSON.parse(value));
      sql = `${colSql} @> $${params.length}`;
      break;
    default: {
      const err = new Error(`Unsupported operator: ${op}`);
      err.code = 'PGRST100'; err.status = 400;
      throw err;
    }
  }
  return sql;
}

function splitTopLevel(s, delim) {
  const out = [];
  let depth = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === delim && depth === 0) { out.push(s.slice(start, i)); start = i + 1; }
  }
  out.push(s.slice(start));
  return out;
}

function parseOrExpr(raw, params) {
  let s = String(raw);
  if (s.startsWith('(') && s.endsWith(')')) s = s.slice(1, -1);
  const parts = splitTopLevel(s, ',');
  const clauses = parts.map((part) => {
    const firstDot = part.indexOf('.');
    const secondDot = part.indexOf('.', firstDot + 1);
    if (firstDot === -1 || secondDot === -1) {
      throw Object.assign(new Error(`Malformed or() entry: ${part}`), { status: 400, code: 'PGRST100' });
    }
    return renderFilter(part.slice(0, firstDot), part.slice(firstDot + 1, secondDot), part.slice(secondDot + 1), params);
  });
  return `(${clauses.join(' OR ')})`;
}

function parseSelect(raw) {
  if (!raw || raw === '*') return '*';
  const parts = splitTopLevel(raw, ',').map((p) => p.trim()).filter(Boolean);
  const cols = [];
  for (const p of parts) {
    const noEmbed = p.replace(/\(.*\)$/, '');
    const colName = noEmbed.includes(':') ? noEmbed.split(':')[1] : noEmbed;
    const clean = colName.trim();
    if (clean === '*') return '*';
    if (clean.includes('(') || clean.includes(')')) continue;
    if (clean) cols.push(`"${assertIdent(clean)}"`);
  }
  return cols.length ? cols.join(', ') : '*';
}

function parseOrder(raw) {
  if (!raw) return '';
  const parts = String(raw).split(',').map((p) => p.trim()).filter(Boolean);
  const fragments = parts.map((p) => {
    const tokens = p.split('.');
    const col = tokens[0];
    assertIdent(col);
    let dir = 'ASC', nulls = '';
    for (let i = 1; i < tokens.length; i++) {
      const t = tokens[i].toLowerCase();
      if (t === 'asc') dir = 'ASC';
      else if (t === 'desc') dir = 'DESC';
      else if (t === 'nullsfirst') nulls = ' NULLS FIRST';
      else if (t === 'nullslast') nulls = ' NULLS LAST';
    }
    return `"${col}" ${dir}${nulls}`;
  });
  return fragments.length ? ` ORDER BY ${fragments.join(', ')}` : '';
}

function buildSelectQuery(query, headers) {
  const params = [];
  const whereParts = [];
  let selectSql = '*', orderSql = '', limit = null, offset = null, onConflict = null;

  for (const [key, rawVal] of Object.entries(query)) {
    // PostgREST repeats the same query-string key when ANDing two filters on
    // one column (e.g. `?date=gte.X&date=lte.Y`). Express parses that into an
    // array. The earlier `rawVal[0]` form silently dropped every filter past
    // the first one — for a date range that meant only the `gte` boundary
    // applied, so the dashboard included rows past the user-selected `to`
    // (e.g. the "Ontem" filter pulled today's row in too). We now iterate
    // every value and AND them together, matching PostgREST behaviour.
    const valsRaw = Array.isArray(rawVal) ? rawVal : [rawVal];
    if (key === 'select') { selectSql = parseSelect(valsRaw[0]); continue; }
    if (key === 'order') { orderSql = parseOrder(valsRaw[0]); continue; }
    if (key === 'limit') { limit = Number(valsRaw[0]); continue; }
    if (key === 'offset') { offset = Number(valsRaw[0]); continue; }
    if (key === 'on_conflict') { onConflict = String(valsRaw[0]); continue; }
    if (key === 'or') { whereParts.push(parseOrExpr(valsRaw[0], params)); continue; }
    if (key === 'and') {
      const v = valsRaw[0];
      const stripped = String(v).startsWith('(') ? v.slice(1, -1) : v;
      const inner = splitTopLevel(stripped, ',').map((part) => {
        const firstDot = part.indexOf('.');
        const secondDot = part.indexOf('.', firstDot + 1);
        if (firstDot === -1 || secondDot === -1) return null;
        return renderFilter(part.slice(0, firstDot), part.slice(firstDot + 1, secondDot), part.slice(secondDot + 1), params);
      }).filter(Boolean);
      if (inner.length) whereParts.push(`(${inner.join(' AND ')})`);
      continue;
    }
    for (const val of valsRaw) {
      const expr = parseFilterExpr(val);
      const sql = renderFilter(key, expr.op, expr.value, params);
      whereParts.push(expr.negate ? `NOT (${sql})` : sql);
    }
  }

  const range = headers && headers.range;
  if (range) {
    const m = String(range).match(/^(\d+)-(\d+)$/);
    if (m) { offset = Number(m[1]); limit = Number(m[2]) - Number(m[1]) + 1; }
  }

  const whereSql = whereParts.length ? ` WHERE ${whereParts.join(' AND ')}` : '';
  return { selectSql, whereSql, params, orderSql, limit, offset, onConflict };
}

module.exports = { qi, assertIdent, buildSelectQuery, parseOrder, parseSelect };

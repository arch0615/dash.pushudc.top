// PostgREST-compatible /rest/v1/:table endpoints.

const express = require('express');
const { pool } = require('./db');
const { qi, assertIdent, buildSelectQuery } = require('./query-builder');
const { requireAuth } = require('./auth');

const router = express.Router();
const tableColumns = new Map();

async function getTableColumns(table) {
  if (tableColumns.has(table)) return tableColumns.get(table);
  const r = await pool.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`,
    [table],
  );
  if (r.rowCount === 0) {
    const err = new Error(`Table not found: ${table}`);
    err.status = 404; err.code = 'PGRST205';
    throw err;
  }
  const cols = new Set(r.rows.map((row) => row.column_name));
  tableColumns.set(table, cols);
  return cols;
}

async function injectUserScope(table, qb, auth) {
  // Backwards-compat: callers used to pass userId directly. Accept either.
  const userId = typeof auth === 'string' ? auth : auth?.sub;
  const allowedSiteIds = typeof auth === 'object' ? auth?.allowed_site_ids : null;
  const cols = await getTableColumns(table);
  if (cols.has('user_id') && userId) {
    qb.params.push(userId);
    const idx = qb.params.length;
    qb.whereSql = qb.whereSql ? `${qb.whereSql} AND "user_id" = $${idx}` : ` WHERE "user_id" = $${idx}`;
  }
  // Employees (allowed_site_ids = string[]): restrict by site_id, or by
  // google_account_id derived from account_site_links for tables that
  // don't carry site_id directly. Admin users (allowed_site_ids = null)
  // get no extra filter — they see everything in their tenant.
  if (Array.isArray(allowedSiteIds) && allowedSiteIds.length >= 0) {
    if (allowedSiteIds.length === 0) {
      // Employee with zero permissions: short-circuit to empty result.
      qb.whereSql = qb.whereSql ? `${qb.whereSql} AND false` : ` WHERE false`;
    } else if (cols.has('site_id')) {
      qb.params.push(allowedSiteIds);
      const idx = qb.params.length;
      qb.whereSql = `${qb.whereSql} AND "site_id" = ANY($${idx}::uuid[])`;
    } else if (cols.has('google_account_id')) {
      qb.params.push(allowedSiteIds);
      const idx = qb.params.length;
      qb.whereSql = `${qb.whereSql} AND "google_account_id" IN (` +
        `SELECT google_account_id FROM public.account_site_links ` +
        `WHERE site_id = ANY($${idx}::uuid[]))`;
    } else if (table === 'sites') {
      qb.params.push(allowedSiteIds);
      const idx = qb.params.length;
      qb.whereSql = `${qb.whereSql} AND "id" = ANY($${idx}::uuid[])`;
    }
    // Tables that have neither site_id, google_account_id, nor are `sites`
    // (e.g. exchange_rates, rules_config) intentionally fall through —
    // they're either global or tenant-scoped via user_id which is already
    // enforced above.
  }
  return cols;
}

function preferFlags(req) {
  const prefer = String(req.headers.prefer || '').toLowerCase();
  return {
    representation: prefer.includes('return=representation'),
    minimal: prefer.includes('return=minimal'),
    merge: prefer.includes('resolution=merge-duplicates'),
    missingDefaults: prefer.includes('missing=default'),
  };
}

function wantsSingle(req) {
  const accept = String(req.headers.accept || '').toLowerCase();
  return accept.includes('application/vnd.pgrst.object+json');
}

function singleOr406(rows, res) {
  if (rows.length === 1) return res.json(rows[0]);
  if (rows.length === 0) {
    return res.status(406).json({
      code: 'PGRST116', details: 'The result contains 0 rows', hint: null,
      message: 'JSON object requested, multiple (or no) rows returned',
    });
  }
  return res.status(406).json({
    code: 'PGRST116', details: `The result contains ${rows.length} rows`, hint: null,
    message: 'JSON object requested, multiple (or no) rows returned',
  });
}

// Hard ceiling on rows returned per GET. We *used* to cap at 1000 (Supabase's
// PostgREST `db-max-rows` default) so our Dashboard summed the same row set
// Lovable's UI summed — but Julio reported on 2026-06-11 that the values
// were "errado nas duas dash". Investigation showed the daily_metrics fetch
// for Diario Vagas was 1,399 rows in the 60-day fetch window; with the cap
// at 1000, the React engine silently dropped ~30% of rows and reported
// engine.totals.revenue ≈ $5k where ~$9k was correct. So we raise the cap.
//
// Trade-off accepted: Dashboard cards on dash.pushudc.top will no longer
// byte-match ad-genius-tracker.lovable.app. Both used to be wrong-and-equal;
// we're now right-and-different. Julio's explicit ask was to make the values
// correct, even at the cost of parity (msg "esta errado nas duas dash").
//
// 50_000 is generous: largest single-table query we've seen is ads_placements
// at ~25k rows for a 30-day window. If a future fetch genuinely exceeds this,
// the right answer is server-side aggregation, not raising the cap further.
const SUPABASE_DEFAULT_MAX_ROWS = 50_000;

router.get('/:table', requireAuth, async (req, res, next) => {
  try {
    const table = assertIdent(req.params.table);
    const qb = buildSelectQuery(req.query, req.headers);
    await injectUserScope(table, qb, req.auth);
    const effLimit = qb.limit != null
      ? Math.min(Number(qb.limit), SUPABASE_DEFAULT_MAX_ROWS)
      : SUPABASE_DEFAULT_MAX_ROWS;
    const limitSql = ` LIMIT ${effLimit}`;
    const offsetSql = qb.offset != null ? ` OFFSET ${Number(qb.offset)}` : '';
    const sql = `SELECT ${qb.selectSql} FROM ${qi(table)}${qb.whereSql}${qb.orderSql}${limitSql}${offsetSql}`;
    const r = await pool.query(sql, qb.params);
    // PostgREST mirrors `Prefer: count=exact` (and planned/estimated) by
    // returning the total matched row count in Content-Range. supabase-js
    // reads that header for `.select("…", { count: "exact" })` — without it
    // the count comes back null and dashboards think the table is empty.
    const prefer = String(req.headers.prefer || '').toLowerCase();
    if (prefer.includes('count=')) {
      const countRes = await pool.query(
        `SELECT count(*) AS n FROM ${qi(table)}${qb.whereSql}`,
        qb.params,
      );
      const total = countRes.rows[0].n;
      const from = qb.offset != null ? Number(qb.offset) : 0;
      const to = r.rows.length > 0 ? from + r.rows.length - 1 : 0;
      res.set('Content-Range', `${from}-${to}/${total}`);
    }
    if (wantsSingle(req)) return singleOr406(r.rows, res);
    res.json(r.rows);
  } catch (e) { next(e); }
});

router.head('/:table', requireAuth, async (req, res, next) => {
  try {
    const table = assertIdent(req.params.table);
    const qb = buildSelectQuery(req.query, req.headers);
    await injectUserScope(table, qb, req.auth);
    const sql = `SELECT count(*) AS n FROM ${qi(table)}${qb.whereSql}`;
    const r = await pool.query(sql, qb.params);
    res.set('Content-Range', `0-0/${r.rows[0].n}`);
    res.end();
  } catch (e) { next(e); }
});

router.post('/:table', requireAuth, async (req, res, next) => {
  try {
    const table = assertIdent(req.params.table);
    const rows = Array.isArray(req.body) ? req.body : [req.body];
    if (rows.length === 0) return res.status(400).json({ message: 'empty body' });
    const cols = await getTableColumns(table);
    const flags = preferFlags(req);

    if (cols.has('user_id') && req.auth.sub) {
      for (const row of rows) {
        if (row && row.user_id === undefined) row.user_id = req.auth.sub;
      }
    }

    const allCols = new Set();
    for (const row of rows) for (const k of Object.keys(row)) if (cols.has(k)) allCols.add(k);
    const colList = [...allCols];
    if (colList.length === 0) return res.status(400).json({ message: 'no recognised columns in body' });

    const params = [];
    const valuesSql = rows.map((row) => {
      const placeholders = colList.map((c) => {
        if (row[c] === undefined) return 'DEFAULT';
        params.push(row[c]);
        return `$${params.length}`;
      });
      return `(${placeholders.join(', ')})`;
    }).join(', ');

    let conflictSql = '';
    if (flags.merge) {
      const onConflict = (req.query.on_conflict ? String(req.query.on_conflict).split(',') : ['id'])
        .map((c) => qi(c.trim())).join(', ');
      const updates = colList
        .filter((c) => !(req.query.on_conflict ? String(req.query.on_conflict).split(',') : ['id']).includes(c))
        .map((c) => `${qi(c)} = EXCLUDED.${qi(c)}`).join(', ');
      conflictSql = updates
        ? ` ON CONFLICT (${onConflict}) DO UPDATE SET ${updates}`
        : ` ON CONFLICT (${onConflict}) DO NOTHING`;
    }

    const returningSql = flags.representation ? ' RETURNING *' : '';
    const sql = `INSERT INTO ${qi(table)} (${colList.map(qi).join(', ')}) VALUES ${valuesSql}${conflictSql}${returningSql}`;
    const r = await pool.query(sql, params);

    if (flags.representation) {
      if (wantsSingle(req)) return singleOr406(r.rows, res);
      return res.status(201).json(r.rows);
    }
    res.status(201).end();
  } catch (e) { next(e); }
});

router.patch('/:table', requireAuth, async (req, res, next) => {
  try {
    const table = assertIdent(req.params.table);
    const body = req.body || {};
    const cols = await getTableColumns(table);
    const flags = preferFlags(req);
    const qb = buildSelectQuery(req.query, req.headers);
    await injectUserScope(table, qb, req.auth);
    const updates = [];
    for (const [k, v] of Object.entries(body)) {
      if (!cols.has(k)) continue;
      qb.params.push(v);
      updates.push(`${qi(k)} = $${qb.params.length}`);
    }
    if (updates.length === 0) return res.status(400).json({ message: 'no updatable columns in body' });
    const returningSql = flags.representation ? ' RETURNING *' : '';
    const sql = `UPDATE ${qi(table)} SET ${updates.join(', ')}${qb.whereSql}${returningSql}`;
    const r = await pool.query(sql, qb.params);
    if (flags.representation) {
      if (wantsSingle(req)) return singleOr406(r.rows, res);
      return res.json(r.rows);
    }
    res.status(204).end();
  } catch (e) { next(e); }
});

router.delete('/:table', requireAuth, async (req, res, next) => {
  try {
    const table = assertIdent(req.params.table);
    const flags = preferFlags(req);
    const qb = buildSelectQuery(req.query, req.headers);
    await injectUserScope(table, qb, req.auth);
    if (!qb.whereSql) {
      return res.status(400).json({ code: 'PGRST109', message: 'DELETE requires a WHERE clause' });
    }
    const returningSql = flags.representation ? ' RETURNING *' : '';
    const sql = `DELETE FROM ${qi(table)}${qb.whereSql}${returningSql}`;
    const r = await pool.query(sql, qb.params);
    if (flags.representation) {
      if (wantsSingle(req)) return singleOr406(r.rows, res);
      return res.json(r.rows);
    }
    res.status(204).end();
  } catch (e) { next(e); }
});

module.exports = router;

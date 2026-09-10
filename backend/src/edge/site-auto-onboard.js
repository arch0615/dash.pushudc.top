// Auto-onboard de um novo site. Port (simplified) from
// supabase/functions/site-auto-onboard/index.ts.
//
// Workflow:
//   1. Mark sites.sync_status = 'processing'
//   2. In background, run: google-ads-sync-campaigns + gam-sync-revenue
//      (chunked) + google-ads-sync-placements for each campaign
//   3. Mark sites.sync_status = 'completed' or 'failed'
//
// Returns 202 immediately so the UI doesn't block.

const { pool } = require('../db');

function isoDaysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
}

async function callInternal(handlerModule, body, auth) {
  return new Promise((resolve) => {
    let result = null;
    let status = 200;
    const fakeReq = { auth, body, query: {} };
    const fakeRes = {
      json: (p) => { result = p; resolve({ ok: status < 400, status, body: p }); },
      status: (s) => { status = s; return fakeRes; },
      send: (p) => { result = p; resolve({ ok: status < 400, status, body: p }); },
    };
    try {
      const ret = handlerModule(fakeReq, fakeRes);
      if (ret && typeof ret.then === 'function') {
        ret.then(() => { if (result === null) resolve({ ok: status < 400, status, body: result }); })
          .catch((e) => resolve({ ok: false, status: 500, body: { error: e.message } }));
      }
    } catch (e) {
      resolve({ ok: false, status: 500, body: { error: e.message } });
    }
  });
}

async function runBackground(siteId, userId, incremental, auth) {
  const startedAt = Date.now();
  const deadlineAt = startedAt + 110_000;
  const hasBudget = (min = 20_000) => Date.now() + min < deadlineAt;
  const to = isoDaysAgo(0);
  const log = { siteId, campaignRows: 0, gamChunks: [], errors: [] };

  try {
    const links = await pool.query(
      `SELECT google_account_id FROM public.account_site_links
        WHERE user_id = $1 AND site_id = $2`,
      [userId, siteId],
    );
    const accountIds = links.rows.map((l) => l.google_account_id);

    const cap = isoDaysAgo(incremental ? 7 : 30);

    // Find earliest date we already have GAM revenue attributed to this site
    const earliestRes = await pool.query(
      `SELECT MIN(date) AS earliest FROM public.gam_placement_revenue
        WHERE user_id = $1 AND site_id = $2 AND date >= $3`,
      [userId, siteId, cap],
    );
    const earliest = earliestRes.rows[0]?.earliest;
    const from = earliest && String(earliest) > cap ? String(earliest).slice(0, 10) : cap;
    console.log('[auto-onboard] window', { siteId, from, to });

    // 1. Ads sync
    if (hasBudget(40_000)) {
      try {
        const syncCampaigns = require('./google-ads-sync-campaigns');
        const r = await callInternal(syncCampaigns, { from, to, site_id: siteId, account_ids: accountIds }, auth);
        if (!r.ok) log.errors.push(`ads sync ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`);
      } catch (e) { log.errors.push(`ads sync exception: ${e.message}`); }
    }

    // 2. GAM revenue in chunks (chunked recent-first so newest data lands first)
    const chunkDays = incremental ? 3 : 7;
    const fromDate = new Date(from + 'T00:00:00Z');
    const toDate = new Date(to + 'T00:00:00Z');
    const chunks = [];
    for (let d = new Date(fromDate); d <= toDate; d.setUTCDate(d.getUTCDate() + chunkDays)) {
      const cFrom = d.toISOString().slice(0, 10);
      const cEnd = new Date(d);
      cEnd.setUTCDate(cEnd.getUTCDate() + chunkDays - 1);
      if (cEnd > toDate) cEnd.setTime(toDate.getTime());
      chunks.push({ from: cFrom, to: cEnd.toISOString().slice(0, 10) });
    }
    chunks.reverse();
    const gamSync = require('./gam-sync-revenue');
    for (let idx = 0; idx < chunks.length; idx++) {
      const c = chunks[idx];
      if (!hasBudget(idx === 0 ? 35_000 : 25_000)) {
        console.warn('[auto-onboard] stopping GAM chunks due deadline', { siteId, next: c });
        break;
      }
      const r = await callInternal(gamSync, { from: c.from, to: c.to, site_id: siteId, sync: true }, auth);
      log.gamChunks.push({ from: c.from, to: c.to, status: r.status, ok: r.ok });
      if (!r.ok) log.errors.push(`gam chunk ${c.from}..${c.to} ${r.status}`);
    }

    const finalStatus = log.errors.length === 0 ? 'completed' : 'failed';
    // last_full_sync_at is the timestamp the SiteSyncBanner reads to
    // render "Site sincronizado em ...". Without bumping it on every
    // successful run, the user sees the same stale time after each
    // click and (correctly) concludes the button doesn't do anything.
    await pool.query(
      `UPDATE public.sites
          SET sync_status = $1,
              last_sync_log = $2,
              last_full_sync_at = CASE WHEN $1 = 'completed' THEN NOW() ELSE last_full_sync_at END,
              sync_error = CASE WHEN $1 = 'failed' THEN $2 ELSE NULL END
        WHERE id = $3 AND user_id = $4`,
      [finalStatus, JSON.stringify(log), siteId, userId],
    );
  } catch (e) {
    console.error('[site-auto-onboard] background error', e);
    log.errors.push(e.message);
    try {
      await pool.query(
        `UPDATE public.sites SET sync_status = 'failed', last_sync_log = $1 WHERE id = $2 AND user_id = $3`,
        [JSON.stringify(log), siteId, userId],
      );
    } catch { /* ignore */ }
  }
}

async function handler(req, res) {
  try {
    const userId = req.auth.sub;
    const body = req.body || {};
    const siteId = body.site_id;
    const incremental = Boolean(body.incremental);
    if (!siteId) return res.status(400).json({ error: 'site_id obrigatório' });

    const own = await pool.query(
      `SELECT id FROM public.sites WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [siteId, userId],
    );
    if (own.rowCount === 0) return res.status(404).json({ error: 'site não encontrado' });

    // Reset sync_started_at to NOW so the frontend's 4-min stale-recovery
    // guard (useSiteOnboarding) doesn't immediately treat this fresh run
    // as a hung old session. Without this update the spinner flips back
    // to "completed" the moment the page polls, and the user sees no
    // progress — Julio's complaint on 2026-06-19.
    await pool.query(
      `UPDATE public.sites
          SET sync_status = 'processing',
              sync_started_at = NOW(),
              sync_error = NULL
        WHERE id = $1 AND user_id = $2`,
      [siteId, userId],
    );

    // Fire-and-forget background
    setImmediate(() => runBackground(siteId, userId, incremental, req.auth));

    res.status(202).json({ ok: true, status: 'processing', site_id: siteId });
  } catch (e) {
    console.error('[site-auto-onboard]', e);
    res.status(500).json({ error: String(e?.message || e) });
  }
}

module.exports = handler;

// Avaliador inteligente de placements (esteira de decisão).
// Port faithfully from supabase/functions/placements-evaluate/index.ts.
//
// Reads cost from ads_placements + revenue from gam_placement_revenue over
// the last N days, applies the funnel classifier (test → learning → good/bad
// → blocked) using the per-user thresholds in rules_config, then upserts
// placement_status and logs transitions in placement_status_history. In
// mode=apply, calls placements-cleanup for newly-blocked placements.

const { pool } = require('../db');

const DEFAULT_REV_SHARE_PCT = 6.5;
const KEY_SEP = '';

async function getRevSharePct(userId) {
  try {
    const r = await pool.query(
      `SELECT revenue_share_pct FROM public.rules_config WHERE user_id = $1 LIMIT 1`,
      [userId],
    );
    const v = Number(r.rows[0]?.revenue_share_pct);
    if (Number.isFinite(v) && v >= 0 && v < 100) return v;
  } catch { /* ignore */ }
  return DEFAULT_REV_SHARE_PCT;
}

function cpKey(scope, cid, placement) { return `${scope}${KEY_SEP}${cid}${KEY_SEP}${placement}`; }

function chunkArr(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function round(n) { return Math.round(n * 100) / 100; }

// Mirrors normalize() in the Lovable original: strips mobileapp:: prefix,
// extracts host from URL, drops "www." prefix. Returns "" when input is empty.
function normalize(value, type) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  const m = raw.match(/mobileapp::\d+-(.+)$/i);
  if (m) return m[1].replace(/^www\./, '');
  if (type === 'MOBILE_APPLICATION') {
    const n = raw.match(/^\d+-(.+)$/);
    if (n) return n[1].replace(/^www\./, '');
  }
  try {
    const u = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
    return u.hostname.replace(/^www\./, '');
  } catch {
    return raw.replace(/^www\./, '');
  }
}

function compactPlacement(host) {
  return normalize(host).replace(/[^a-z0-9]/g, '');
}

function rootDomain(host) {
  if (!host || host.includes('/') || !host.includes('.')) return host;
  const parts = host.split('.');
  if (parts.length <= 2) return host;
  const last2 = parts.slice(-2).join('.');
  const cc = new Set(['com.br', 'co.uk', 'com.au', 'com.mx', 'co.jp', 'com.ar', 'co.in']);
  if (cc.has(last2) && parts.length >= 3) return parts.slice(-3).join('.');
  return last2;
}

function buildPlacementIndexes(ads) {
  const byExact = new Map();
  const byRoot = new Map();
  const byPrefix = new Map();
  for (const a of ads) {
    const exact = normalize(a.placement);
    if (!exact) continue;
    const exactList = byExact.get(exact) || [];
    exactList.push(a); byExact.set(exact, exactList);
    const root = rootDomain(exact);
    if (root) {
      const rootList = byRoot.get(root) || [];
      rootList.push(a); byRoot.set(root, rootList);
    }
    const compact = compactPlacement(exact);
    for (let len = 8; len <= Math.min(16, compact.length); len++) {
      const prefix = compact.slice(0, len);
      const list = byPrefix.get(prefix) || [];
      list.push(a); byPrefix.set(prefix, list);
    }
  }
  return { byExact, byRoot, byPrefix };
}

function findPlacementMatches(placement, indexes) {
  const exact = normalize(placement);
  if (!exact) return [];
  const direct = indexes.byExact.get(exact);
  if (direct?.length) return direct;
  const root = rootDomain(exact);
  const rootMatches = root ? indexes.byRoot.get(root) : null;
  if (rootMatches?.length) return rootMatches;
  const compact = compactPlacement(exact);
  if (compact.length < 8) return [];
  for (let len = Math.min(16, compact.length); len >= 8; len--) {
    const matches = indexes.byPrefix.get(compact.slice(0, len));
    if (matches?.length) return matches;
  }
  return [];
}

// Allocate GAM revenue (per campaign × placement) onto Ads-side placements.
// GAM names are sometimes truncated; the index walks exact → root domain →
// prefix matches to keep allocation accurate without double-counting.
function allocateRevenueUsdByPlacement(scope, agg, revByCampaign, campMap) {
  const result = new Map();
  const adsByCampaign = new Map();
  for (const a of agg.values()) {
    if (!campMap.has(a.campaign_id)) continue;
    const list = adsByCampaign.get(a.campaign_id) || [];
    list.push(a);
    adsByCampaign.set(a.campaign_id, list);
  }

  for (const [cid, revenues] of revByCampaign) {
    const ads = adsByCampaign.get(cid) || [];
    if (ads.length === 0) continue;
    const indexes = buildPlacementIndexes(ads);
    const claimed = new Set();
    let unmatchedUsd = 0;
    for (const [rawPlacement, usd] of revenues) {
      if (usd <= 0) continue;
      const matches = findPlacementMatches(rawPlacement, indexes).filter((a) => !claimed.has(a.placement));
      if (matches.length === 0) { unmatchedUsd += usd; continue; }
      const totalCost = matches.reduce((sum, a) => sum + Math.max(0, a.cost), 0);
      const totalClicks = matches.reduce((sum, a) => sum + Math.max(0, a.clicks), 0);
      const equalShare = usd / matches.length;
      for (const a of matches) {
        const weight = totalCost > 0 ? Math.max(0, a.cost) / totalCost
                     : totalClicks > 0 ? Math.max(0, a.clicks) / totalClicks
                     : 0;
        const share = weight > 0 ? usd * weight : equalShare;
        const key = cpKey(scope, cid, a.placement);
        result.set(key, (result.get(key) || 0) + share);
        claimed.add(a.placement);
      }
    }
    if (unmatchedUsd > 0) {
      const targets = ads.filter((a) => !claimed.has(a.placement));
      const fallback = targets.length > 0 ? targets : ads;
      const totalCost = fallback.reduce((sum, a) => sum + Math.max(0, a.cost), 0);
      const totalClicks = fallback.reduce((sum, a) => sum + Math.max(0, a.clicks), 0);
      const equalShare = unmatchedUsd / fallback.length;
      for (const a of fallback) {
        const weight = totalCost > 0 ? Math.max(0, a.cost) / totalCost
                     : totalClicks > 0 ? Math.max(0, a.clicks) / totalClicks
                     : 0;
        const share = weight > 0 ? unmatchedUsd * weight : equalShare;
        const key = cpKey(scope, cid, a.placement);
        result.set(key, (result.get(key) || 0) + share);
      }
    }
  }
  return result;
}

// Try to paginate rows out of a query (postgres returns everything in one shot;
// this is just a hook in case we ever need to chunk).
async function fetchAll(query) {
  const r = await pool.query(query.text, query.values);
  return r.rows;
}

async function handler(req, res) {
  try {
    const userId = req.auth.sub;
    const body = req.body || {};
    const mode = body.mode === 'apply' ? 'apply' : 'preview';
    const lookbackDays = Math.max(1, Math.min(180, Number(body.lookback_days || 30)));
    const fxUsdBrl = Number(body.fx_usd_brl || 5);
    const siteId = typeof body.site_id === 'string' && body.site_id ? body.site_id : null;
    const accountId = typeof body.google_account_id === 'string' && body.google_account_id ? body.google_account_id : null;
    const explicitFrom = typeof body.from === 'string' ? body.from : null;
    const explicitTo = typeof body.to === 'string' ? body.to : null;
    const siteScope = siteId || '__global__';

    const revPct = await getRevSharePct(userId);
    const REV_SHARE_NET = 1 - revPct / 100;

    // Load funnel thresholds.
    const rulesRes = await pool.query(
      `SELECT funnel_test_max_cost, funnel_learning_max_cost, funnel_learning_min_roi,
              funnel_decision_good_roi, funnel_decision_bad_roi,
              funnel_block_min_cost, funnel_block_max_roi, funnel_scale_min_roi,
              funnel_protect_min_clicks, funnel_protect_recent_conv_days
         FROM public.rules_config WHERE user_id = $1 LIMIT 1`,
      [userId],
    );
    const r0 = rulesRes.rows[0] || {};
    const R = {
      testMaxCost: Number(r0.funnel_test_max_cost ?? 30),
      learningMaxCost: Number(r0.funnel_learning_max_cost ?? 100),
      learningMinRoi: Number(r0.funnel_learning_min_roi ?? -40),
      goodRoi: Number(r0.funnel_decision_good_roi ?? 20),
      badRoi: Number(r0.funnel_decision_bad_roi ?? -20),
      blockMinCost: Number(r0.funnel_block_min_cost ?? 150),
      blockMaxRoi: Number(r0.funnel_block_max_roi ?? -30),
      scaleMinRoi: Number(r0.funnel_scale_min_roi ?? 30),
      protectMinClicks: Number(r0.funnel_protect_min_clicks ?? 10),
      protectRecentConvDays: Number(r0.funnel_protect_recent_conv_days ?? 3),
    };

    const today = new Date();
    const iso = (d) => d.toISOString().slice(0, 10);
    const toDate = new Date(today.getTime() - 86400_000); // up to yesterday (matches Dashboard)
    const fromDate = new Date(toDate.getTime() - (lookbackDays - 1) * 86400_000);
    const recentConvCutoff = new Date(today.getTime() - R.protectRecentConvDays * 86400_000);
    const from = explicitFrom || iso(fromDate);
    const to = explicitTo || iso(toDate);
    const recentCut = iso(recentConvCutoff);

    // Campaigns map (all, not just enabled — keeps history visible).
    const campsParams = [userId];
    let campsWhere = 'user_id = $1';
    if (accountId) { campsParams.push(accountId); campsWhere += ' AND google_account_id = $2'; }
    const campsRes = await pool.query(
      `SELECT campaign_id, name, google_account_id, status FROM public.campaigns WHERE ${campsWhere}`,
      campsParams,
    );
    const campMap = new Map();
    for (const c of campsRes.rows) {
      campMap.set(String(c.campaign_id), {
        name: c.name, google_account_id: c.google_account_id, status: c.status,
      });
    }

    // If a site is selected: restrict campMap to campaigns with any revenue
    // attributed to that site (matches the frontend's localSiteCampaignIds).
    let allowedCampaigns = null;
    if (siteId) {
      const ac = await pool.query(
        `SELECT DISTINCT campaign_id FROM public.gam_placement_revenue
          WHERE user_id = $1 AND site_id = $2 AND date >= $3 AND date <= $4
            AND campaign_id <> '__aggregate__'`,
        [userId, siteId, from, to],
      );
      allowedCampaigns = new Set(ac.rows.map((r) => String(r.campaign_id)));
      for (const cid of [...campMap.keys()]) {
        if (!allowedCampaigns.has(cid)) campMap.delete(cid);
      }
    }

    // ads_placements rows
    const adsParams = [userId, from, to];
    let adsWhere = 'user_id = $1 AND date >= $2 AND date <= $3';
    if (accountId) { adsParams.push(accountId); adsWhere += ` AND google_account_id = $${adsParams.length}`; }
    if (allowedCampaigns) {
      const ids = [...allowedCampaigns];
      if (ids.length === 0) {
        // No campaigns for this site → nothing to evaluate.
        await pool.query(
          `UPDATE public.rules_config SET funnel_auto_last_run_at = now() WHERE user_id = $1`,
          [userId],
        );
        return res.json({ ok: true, mode, period: { from, to }, summary: { total: 0, test: 0, learning: 0, good: 0, bad: 0, blocked: 0, protected: 0, scaled: 0, transitions: 0 }, newly_blocked: 0, block_apply: null });
      }
      adsParams.push(ids);
      adsWhere += ` AND campaign_id = ANY($${adsParams.length}::text[])`;
    }
    const adsRes = await pool.query(
      `SELECT campaign_id, placement, placement_clean, placement_type, cost, clicks, impressions, conversions, date
         FROM public.ads_placements WHERE ${adsWhere}`,
      adsParams,
    );

    // gam_placement_revenue rows
    const revParams = [userId, from, to];
    let revWhere = 'user_id = $1 AND date >= $2 AND date <= $3';
    if (siteId) { revParams.push(siteId); revWhere += ` AND site_id = $${revParams.length}`; }
    const revRes = await pool.query(
      `SELECT campaign_id, placement, revenue_usd, date
         FROM public.gam_placement_revenue WHERE ${revWhere}`,
      revParams,
    );

    // revByCampaign: cid → (placement → usd)
    const revByCampaign = new Map();
    for (const g of revRes.rows) {
      const placement = normalize(g.placement);
      if (!placement) continue;
      const cid = String(g.campaign_id);
      const inner = revByCampaign.get(cid) || new Map();
      inner.set(placement, (inner.get(placement) || 0) + Number(g.revenue_usd || 0));
      revByCampaign.set(cid, inner);
    }

    // Aggregate ads rows by (campaign_id, normalized placement)
    const agg = new Map();
    for (const r of adsRes.rows) {
      const placement = normalize(r.placement_clean || r.placement, r.placement_type);
      if (!placement) continue;
      const k = cpKey(siteScope, r.campaign_id, placement);
      let a = agg.get(k);
      if (!a) {
        a = {
          campaign_id: String(r.campaign_id),
          placement,
          type: r.placement_type || '—',
          cost: 0, clicks: 0, impressions: 0, conversions: 0,
          lastConvDate: null,
          firstDate: r.date,
        };
        agg.set(k, a);
      }
      a.cost += Number(r.cost) || 0;
      a.clicks += Number(r.clicks) || 0;
      a.impressions += Number(r.impressions) || 0;
      const conv = Number(r.conversions) || 0;
      a.conversions += conv;
      if (conv > 0) a.lastConvDate = a.lastConvDate && a.lastConvDate > r.date ? a.lastConvDate : r.date;
      if (r.date < a.firstDate) a.firstDate = r.date;
    }

    // Load existing placement_status (for transition detection + manual_override)
    const exRes = await pool.query(
      `SELECT id, site_id, site_scope, campaign_id, placement, placement_type, status,
              manual_override, prev_roi_pct, roi_pct, first_seen_at,
              last_status_change_at, blocked_at
         FROM public.placement_status WHERE user_id = $1`,
      [userId],
    );
    const existMap = new Map();
    for (const e of exRes.rows) {
      existMap.set(cpKey(String(e.site_scope || e.site_id || '__global__'), e.campaign_id, e.placement), e);
    }

    // Load blacklisted (from placement_actions). Old cleanup actions can mark
    // a placement as 'blacklist' — we keep those as 'blocked' indefinitely.
    const blRes = await pool.query(
      `SELECT campaign_id, placement FROM public.placement_actions
        WHERE user_id = $1 AND action = 'blacklist'`,
      [userId],
    );
    const blacklisted = new Set();
    for (const b of blRes.rows) {
      const placement = normalize(String(b.placement || ''));
      if (b.campaign_id && placement) blacklisted.add(cpKey(siteScope, String(b.campaign_id), placement));
    }

    // Ensure every blacklisted entry exists in agg (even with 0 cost) so it
    // surfaces as blocked in the result.
    for (const k of blacklisted) {
      if (agg.has(k)) continue;
      const [, campaign_id, placement] = k.split(KEY_SEP);
      const ex = existMap.get(k);
      agg.set(k, {
        campaign_id, placement,
        type: ex?.placement_type || 'WEBSITE',
        cost: 0, clicks: 0, impressions: 0, conversions: 0,
        lastConvDate: null,
        firstDate: ex?.first_seen_at ? String(ex.first_seen_at).slice(0, 10) : from,
      });
    }

    // Allocate USD revenue onto Ads placements (handles GAM-vs-Ads name drift).
    const revenueUsdByKey = allocateRevenueUsdByPlacement(siteScope, agg, revByCampaign, campMap);

    const upserts = [];
    const histInserts = [];
    const newlyBlocked = [];
    const summary = { total: 0, test: 0, learning: 0, good: 0, bad: 0, blocked: 0, protected: 0, scaled: 0, transitions: 0 };

    for (const a of agg.values()) {
      const meta = campMap.get(a.campaign_id);
      if (!meta) continue;
      const k = cpKey(siteScope, a.campaign_id, a.placement);
      const usd = revenueUsdByKey.get(k) || 0;
      const revenue_brl = usd * REV_SHARE_NET * fxUsdBrl;
      const profit = revenue_brl - a.cost;
      const roi = a.cost > 0 ? (profit / a.cost) * 100 : 0;

      const ex = existMap.get(k);
      const prevStatus = ex?.status || null;
      const prevRoi = ex?.prev_roi_pct ?? ex?.roi_pct ?? null;
      const isManual = !!ex?.manual_override;

      const lowVolume = a.clicks < R.protectMinClicks;
      const hasRecentConv = !!a.lastConvDate && a.lastConvDate >= recentCut;
      const protectedNow = lowVolume || hasRecentConv;

      let phase = 'phase1_test';
      let status = 'test';
      let reason = '';
      let priority = false;

      if (a.cost < R.testMaxCost) {
        phase = 'phase1_test'; status = 'test';
        reason = `custo ${a.cost.toFixed(2)} < ${R.testMaxCost}`;
      } else if (a.cost < R.learningMaxCost) {
        phase = 'phase2_learning';
        if (roi > R.learningMinRoi) {
          status = 'learning'; reason = `learning: roi ${roi.toFixed(1)}% > ${R.learningMinRoi}%`;
        } else {
          status = 'bad'; reason = `bad early: roi ${roi.toFixed(1)}% <= ${R.learningMinRoi}%`;
        }
      } else {
        phase = 'phase3_decision';
        if (roi >= R.goodRoi) {
          status = 'good'; reason = `good: roi ${roi.toFixed(1)}% >= ${R.goodRoi}%`;
          if (roi >= R.scaleMinRoi && a.cost >= R.learningMaxCost) priority = true;
        } else if (roi <= R.badRoi) {
          status = 'bad'; reason = `bad: roi ${roi.toFixed(1)}% <= ${R.badRoi}%`;
        } else {
          status = 'learning'; reason = `learning grey zone: roi ${roi.toFixed(1)}%`;
        }
        if (status === 'bad' && a.cost >= R.blockMinCost && roi <= R.blockMaxRoi) {
          phase = 'phase4_block'; status = 'blocked';
          reason = `BLOCK: cost ${a.cost.toFixed(2)} >= ${R.blockMinCost} && roi ${roi.toFixed(1)}% <= ${R.blockMaxRoi}%`;
        }
      }

      // Second chance: bad → learning if ROI improved >5pp
      if (prevStatus === 'bad' && prevRoi !== null && roi - prevRoi > 5 && status === 'bad' && phase !== 'phase4_block') {
        status = 'learning';
        reason = `2nd chance: roi subiu ${(roi - prevRoi).toFixed(1)}pp (${Number(prevRoi).toFixed(1)}→${roi.toFixed(1)}) - voltou pra learning`;
      }
      // Protection overrides automatic block (but not manual override)
      if (protectedNow && status === 'blocked' && !isManual) {
        status = 'bad'; phase = 'phase3_decision';
        const tag = `${lowVolume ? 'low_volume' : ''}${lowVolume && hasRecentConv ? '+' : ''}${hasRecentConv ? 'recent_conv' : ''}`;
        reason = `protegido (${tag}): bloqueio adiado`;
      }
      // Manual override wins
      if (isManual && prevStatus) status = prevStatus;
      // Legacy blacklist → keep as blocked
      if (blacklisted.has(k) && !isManual) {
        status = 'blocked'; phase = 'phase4_block';
        if (prevStatus !== 'blocked') reason = 'legacy blacklist: já excluído anteriormente';
      }

      summary.total++;
      summary[status]++;
      if (protectedNow) summary.protected++;
      if (priority) summary.scaled++;

      const statusChanged = prevStatus !== status;
      if (statusChanged) summary.transitions++;

      const nowIso = new Date().toISOString();
      const fd = a.firstDate ? new Date(a.firstDate) : null;
      const firstSeen = ex?.first_seen_at || (fd && !isNaN(fd.getTime()) ? fd.toISOString() : nowIso);

      upserts.push({
        user_id: userId,
        site_id: siteId,
        site_scope: siteScope,
        google_account_id: meta.google_account_id,
        campaign_id: a.campaign_id,
        campaign_name: meta.name,
        placement: a.placement,
        placement_type: a.type,
        status, phase, reason,
        priority,
        cost_total: round(a.cost),
        revenue_total: round(revenue_brl),
        profit_total: round(profit),
        roi_pct: round(roi),
        clicks_total: a.clicks,
        impressions_total: a.impressions,
        conversions_total: a.conversions,
        prev_roi_pct: ex?.roi_pct ?? null,
        last_evaluated_at: nowIso,
        first_seen_at: firstSeen,
        last_status_change_at: statusChanged ? nowIso : (ex?.last_status_change_at || nowIso),
        blocked_at: (status === 'blocked' && (!ex || ex.status !== 'blocked')) ? nowIso : (ex?.blocked_at || null),
      });

      if (statusChanged) {
        histInserts.push({
          user_id: userId,
          site_id: siteId,
          placement_status_id: ex?.id || null,
          campaign_id: a.campaign_id,
          placement: a.placement,
          from_status: prevStatus,
          to_status: status,
          reason,
          cost_total: round(a.cost),
          revenue_total: round(revenue_brl),
          roi_pct: round(roi),
          triggered_by: 'auto',
        });
      }

      if (status === 'blocked' && (!ex || ex.status !== 'blocked')) {
        newlyBlocked.push({
          campaign_id: a.campaign_id,
          placement: a.placement,
          placement_type: a.type,
          cost_brl: round(a.cost),
          revenue_brl: round(revenue_brl),
          roi_pct: round(roi),
          google_account_id: meta.google_account_id,
          campaign_name: meta.name,
        });
      }
    }

    // Bulk upsert placement_status — chunk to stay under prepared-statement
    // parameter limits.
    for (const chunk of chunkArr(upserts, 200)) {
      const cols = Object.keys(chunk[0]);
      const placeholders = chunk.map((row, i) => {
        const offset = i * cols.length;
        return `(${cols.map((_, j) => `$${offset + j + 1}`).join(',')})`;
      }).join(',');
      const params = chunk.flatMap((row) => cols.map((c) => row[c]));
      const updateCols = cols.filter((c) => !['user_id', 'site_scope', 'campaign_id', 'placement', 'first_seen_at'].includes(c));
      const updateSet = updateCols.map((c) => `${c} = EXCLUDED.${c}`).join(',');
      await pool.query(
        `INSERT INTO public.placement_status (${cols.join(',')}) VALUES ${placeholders}
         ON CONFLICT (user_id, site_scope, campaign_id, placement) DO UPDATE SET ${updateSet}`,
        params,
      );
    }

    // Backfill placement_status_id in the history rows (after upsert wrote ids)
    if (histInserts.length) {
      const campIds = [...new Set(histInserts.map((h) => h.campaign_id))];
      const idsRes = await pool.query(
        `SELECT id, campaign_id, placement FROM public.placement_status
          WHERE user_id = $1 AND site_scope = $2 AND campaign_id = ANY($3::text[])`,
        [userId, siteScope, campIds],
      );
      const idMap = new Map();
      for (const i of idsRes.rows) idMap.set(cpKey(siteScope, i.campaign_id, i.placement), i.id);
      const valid = histInserts.filter((h) => {
        h.placement_status_id = idMap.get(cpKey(siteScope, h.campaign_id, h.placement)) || null;
        return !!h.placement_status_id;
      });
      for (const chunk of chunkArr(valid, 200)) {
        const cols = Object.keys(chunk[0]);
        const placeholders = chunk.map((row, i) => {
          const offset = i * cols.length;
          return `(${cols.map((_, j) => `$${offset + j + 1}`).join(',')})`;
        }).join(',');
        const params = chunk.flatMap((row) => cols.map((c) => row[c]));
        await pool.query(
          `INSERT INTO public.placement_status_history (${cols.join(',')}) VALUES ${placeholders}`,
          params,
        );
      }
    }

    // Apply mode: forward newlyBlocked to placements-cleanup (if it exists).
    // In our backend that's another Express handler — we call it internally.
    let blockResult = null;
    if (mode === 'apply' && newlyBlocked.length > 0) {
      try {
        const cleanup = require('./placements-cleanup');
        const fakeReq = {
          auth: req.auth,
          body: {
            mode: 'apply',
            items: newlyBlocked.map((b) => ({
              placement: b.placement,
              type: b.placement_type,
              cost_brl: b.cost_brl,
              revenue_brl: b.revenue_brl,
              roi_pct: b.roi_pct,
              reason: 'funnel_block',
              campaigns: [{
                campaign_id: b.campaign_id,
                google_account_id: b.google_account_id || '',
                cost_brl: b.cost_brl,
                roi_pct: b.roi_pct,
              }],
            })),
            min_cost_brl: 0,
            min_days: 0,
          },
        };
        const fakeRes = { json: (p) => { blockResult = p; } };
        await cleanup(fakeReq, fakeRes);
      } catch (e) {
        blockResult = { error: 'placements-cleanup not available: ' + e.message };
      }
    }

    // Stamp last-run timestamps
    await pool.query(
      `UPDATE public.rules_config SET funnel_auto_last_run_at = now() WHERE user_id = $1`,
      [userId],
    );
    if (siteId) {
      const params = [userId, siteId];
      let where = 'user_id = $1 AND site_id = $2';
      if (accountId) { params.push(accountId); where += ' AND google_account_id = $3'; }
      await pool.query(
        `UPDATE public.site_placement_config SET last_run_at = now() WHERE ${where}`,
        params,
      );
    }

    res.json({
      ok: true, mode, period: { from, to }, summary,
      newly_blocked: newlyBlocked.length,
      block_apply: blockResult,
    });
  } catch (e) {
    console.error('[placements-evaluate]', e);
    res.status(500).json({ error: String(e?.message || e) });
  }
}

module.exports = handler;

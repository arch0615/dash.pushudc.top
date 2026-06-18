// Limpeza global de placements ruins. Ported from Lovable's
// placements-cleanup edge function.
//
// Modes:
//   preview — compute candidates and return ranked list + per-campaign totals.
//   apply   — re-verify each candidate's ROI in the DB (safety gate), then
//             call our google-ads-mutate endpoint to exclude the placements
//             on Google Ads. Logs to placement_cleanup_logs and
//             automation_actions.
//   notify  — store an "alert"-equivalent row in our notifications stream
//             (currently a no-op stub — we don't have Lovable's alerts table).
//
// Unlike the original, we do NOT call Google Ads live for the placements
// report — we read from `ads_placements` (already synced). The data is
// identical assuming the sync ran recently. If the user wants real-time
// freshness, they should sync first via google-ads-sync-placements (TODO).

const { pool } = require('../db');

const DEFAULT_REV_SHARE_PCT = 6.5;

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

function cpKey(cid, placement) { return `${cid}|${placement}`; }
function chunkArr(arr, size) {
  const out = []; for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size)); return out;
}
function round(n) { return Math.round(n * 100) / 100; }
function round4(n) { return Math.round(n * 10000) / 10000; }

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

function compactPlacement(host) { return normalize(host).replace(/[^a-z0-9]/g, ''); }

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
  const byExact = new Map(), byRoot = new Map(), byPrefix = new Map();
  for (const a of ads) {
    const exact = normalize(a.placement);
    if (!exact) continue;
    const e = byExact.get(exact) || []; e.push(a); byExact.set(exact, e);
    const root = rootDomain(exact);
    if (root) { const r = byRoot.get(root) || []; r.push(a); byRoot.set(root, r); }
    const compact = compactPlacement(exact);
    for (let len = 8; len <= Math.min(16, compact.length); len++) {
      const p = byPrefix.get(compact.slice(0, len)) || []; p.push(a); byPrefix.set(compact.slice(0, len), p);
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
    const m = indexes.byPrefix.get(compact.slice(0, len));
    if (m?.length) return m;
  }
  return [];
}

async function handler(req, res) {
  try {
    const userId = req.auth.sub;
    const body = req.body || {};
    const mode = ['preview', 'apply', 'notify'].includes(body.mode) ? body.mode : 'preview';
    const minDays = Math.max(1, Number(body.min_days || 15));
    const minCostBrl = Math.max(0, Number(body.min_cost_brl || 20));
    const maxRoiPct = Number(body.max_roi_pct ?? -10);
    const fxUsdBrl = Number(body.fx_usd_brl || 5);
    const lookbackDays = Math.max(1, Number(body.lookback_days || 15));
    const fromOverride = typeof body.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.from) ? body.from : null;
    const toOverride = typeof body.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.to) ? body.to : null;
    const siteId = typeof body.site_id === 'string' && body.site_id && body.site_id !== 'all' ? body.site_id : null;
    const accountIds = Array.isArray(body.google_account_ids) ? body.google_account_ids.map(String).filter(Boolean) : [];

    if (!siteId) {
      return res.json({ error: 'Site obrigatório: selecione um site antes de rodar a limpeza global.' });
    }

    const revPct = await getRevSharePct(userId);
    const NET_FACTOR = 1 - revPct / 100;

    // Brazilian GAM networks report revenue in BRL, not USD. The
    // gam_placement_revenue.revenue_usd column stores whatever currency the
    // GAM account uses. For BRL sites we must NOT multiply by fxUsdBrl —
    // that would inflate placement revenue ~5×. daily_metrics.revenue is
    // always true USD after the gam-sync-revenue fix, so it still uses fxUsdBrl.
    const siteCurRes = await pool.query(
      `SELECT COALESCE(NULLIF(upper(gam_currency), ''), 'USD') AS cur FROM public.sites WHERE id = $1`,
      [siteId],
    );
    const siteGamCurrency = siteCurRes.rows[0]?.cur ?? 'USD';
    const revenueMultiplier = siteGamCurrency === 'BRL' ? 1.0 : fxUsdBrl;

    const today = new Date();
    const yesterday = new Date(today.getTime() - 86400_000);
    const iso = (d) => d.toISOString().slice(0, 10);
    let from, to;
    if (fromOverride && toOverride) {
      from = fromOverride;
      to = toOverride > iso(yesterday) ? iso(yesterday) : toOverride;
    } else {
      to = iso(yesterday);
      from = iso(new Date(today.getTime() - lookbackDays * 86400_000));
    }
    const msDay = 86400_000;
    const analysisWindowDays = Math.max(1, Math.round((Date.parse(to) - Date.parse(from)) / msDay) + 1);
    const cutoff = iso(new Date(Date.parse(to) - minDays * msDay));

    // Resolve allowed accounts via site → account_site_links
    const linksRes = await pool.query(
      `SELECT google_account_id FROM public.account_site_links
        WHERE user_id = $1 AND site_id = $2`,
      [userId, siteId],
    );
    const allowedAccountIds = [...new Set(linksRes.rows.map((l) => String(l.google_account_id)))];
    if (allowedAccountIds.length === 0) {
      return res.json({ ok: true, items: [], stats: { eligible: 0, total: 0, period: { from, to } }, info: 'Nenhuma conta Ads vinculada ao site.' });
    }
    const filterAccountIds = accountIds.length > 0 ? accountIds.filter((a) => allowedAccountIds.includes(a)) : allowedAccountIds;

    // Enabled campaigns within scope
    const campsRes = await pool.query(
      `SELECT campaign_id, name, google_account_id
         FROM public.campaigns
        WHERE user_id = $1 AND status = 'enabled' AND google_account_id = ANY($2::uuid[])`,
      [userId, filterAccountIds],
    );
    const campMap = new Map();
    for (const c of campsRes.rows) {
      if (c.google_account_id) campMap.set(String(c.campaign_id), { name: c.name, google_account_id: c.google_account_id });
    }
    const campIds = [...campMap.keys()];
    if (campIds.length === 0) {
      return res.json({ ok: true, items: [], stats: { eligible: 0, total: 0, period: { from, to } } });
    }

    // Eligibility: campaign has metrics at or before cutoff (= old enough)
    const eligRes = await pool.query(
      `SELECT DISTINCT campaign_id FROM public.daily_metrics
        WHERE user_id = $1 AND campaign_id = ANY($2::text[]) AND date <= $3`,
      [userId, campIds, cutoff],
    );
    const eligible = new Set(eligRes.rows.map((r) => String(r.campaign_id)));
    if (eligible.size === 0) {
      return res.json({ ok: true, items: [], stats: { eligible: 0, total: campIds.length, period: { from, to } } });
    }
    const eligibleIds = [...eligible];

    // Pull ads_placements for window
    const adsRes = await pool.query(
      `SELECT google_account_id, campaign_id, placement, placement_clean, placement_type,
              cost, clicks, impressions
         FROM public.ads_placements
        WHERE user_id = $1 AND campaign_id = ANY($2::text[])
          AND date >= $3 AND date <= $4`,
      [userId, eligibleIds, from, to],
    );

    // Pull gam_placement_revenue (per site)
    const gamRes = await pool.query(
      `SELECT campaign_id, placement, revenue_usd
         FROM public.gam_placement_revenue
        WHERE user_id = $1 AND site_id = $2
          AND campaign_id = ANY($3::text[])
          AND date >= $4 AND date <= $5`,
      [userId, siteId, eligibleIds, from, to],
    );

    // Group GAM by (campaign, normalized placement)
    const revByCampaign = new Map();
    for (const g of gamRes.rows) {
      const placement = normalize(g.placement);
      if (!placement) continue;
      const cid = String(g.campaign_id);
      const inner = revByCampaign.get(cid) || new Map();
      inner.set(placement, (inner.get(placement) || 0) + Number(g.revenue_usd || 0));
      revByCampaign.set(cid, inner);
    }

    // Already blacklisted
    const blRes = await pool.query(
      `SELECT campaign_id, placement FROM public.placement_actions
        WHERE user_id = $1 AND action = 'blacklist' AND campaign_id = ANY($2::text[])`,
      [userId, eligibleIds],
    );
    const blacklisted = new Set();
    for (const b of blRes.rows) {
      const p = normalize(String(b.placement || ''));
      if (b.campaign_id && p) blacklisted.add(cpKey(String(b.campaign_id), p));
    }

    // Aggregate ads by (campaign, placement)
    const cpAgg = new Map();
    for (const r of adsRes.rows) {
      const placement = normalize(r.placement_clean || r.placement, r.placement_type);
      if (!placement) continue;
      const k = cpKey(r.campaign_id, placement);
      let c = cpAgg.get(k);
      if (!c) {
        c = {
          campaign_id: String(r.campaign_id), placement,
          cost: 0, clicks: 0, impressions: 0,
          type: r.placement_type || '—',
          app_id: null,
        };
        cpAgg.set(k, c);
      }
      c.cost += Number(r.cost) || 0;
      c.clicks += Number(r.clicks) || 0;
      c.impressions += Number(r.impressions) || 0;
      if (r.placement_type) c.type = r.placement_type;
    }

    // Allocate USD revenue across placements (exact → root → prefix)
    const adsByCampaign = new Map();
    for (const v of cpAgg.values()) {
      const list = adsByCampaign.get(v.campaign_id) || [];
      list.push({ campaign_id: v.campaign_id, placement: v.placement, cost: v.cost, clicks: v.clicks });
      adsByCampaign.set(v.campaign_id, list);
    }
    const revenueUsdByCp = new Map();
    let totalGamUsd = 0, attributedGamUsd = 0;
    const campaignRevenueTotals = new Map();
    for (const [cid, revenues] of revByCampaign) {
      const ads = adsByCampaign.get(cid) || [];
      let campaignGamUsd = 0;
      for (const usd of revenues.values()) { totalGamUsd += usd; campaignGamUsd += usd; }
      campaignRevenueTotals.set(cid, campaignGamUsd);
      if (ads.length === 0) continue;
      const indexes = buildPlacementIndexes(ads);
      const claimed = new Set();
      let unmatchedUsd = 0;
      for (const [rawPlacement, usd] of revenues) {
        if (usd <= 0) continue;
        const matches = findPlacementMatches(normalize(rawPlacement), indexes).filter((a) => !claimed.has(a.placement));
        if (matches.length === 0) { unmatchedUsd += usd; continue; }
        const totalCost = matches.reduce((s, a) => s + Math.max(0, a.cost), 0);
        const totalClicks = matches.reduce((s, a) => s + Math.max(0, a.clicks), 0);
        const equalShare = usd / matches.length;
        for (const a of matches) {
          const weight = totalCost > 0 ? Math.max(0, a.cost) / totalCost
                       : totalClicks > 0 ? Math.max(0, a.clicks) / totalClicks : 0;
          const share = weight > 0 ? usd * weight : equalShare;
          revenueUsdByCp.set(cpKey(cid, a.placement), (revenueUsdByCp.get(cpKey(cid, a.placement)) || 0) + share);
          attributedGamUsd += share;
          claimed.add(a.placement);
        }
      }
      if (unmatchedUsd > 0) {
        const targets = ads.filter((a) => !claimed.has(a.placement));
        const fallback = targets.length > 0 ? targets : ads;
        const totalCost = fallback.reduce((s, a) => s + Math.max(0, a.cost), 0);
        const totalClicks = fallback.reduce((s, a) => s + Math.max(0, a.clicks), 0);
        const equalShare = unmatchedUsd / fallback.length;
        for (const a of fallback) {
          const weight = totalCost > 0 ? Math.max(0, a.cost) / totalCost
                       : totalClicks > 0 ? Math.max(0, a.clicks) / totalClicks : 0;
          const share = weight > 0 ? unmatchedUsd * weight : equalShare;
          revenueUsdByCp.set(cpKey(cid, a.placement), (revenueUsdByCp.get(cpKey(cid, a.placement)) || 0) + share);
          attributedGamUsd += share;
        }
      }
    }

    // Build items list (bad placements)
    const items = [];
    let skippedSafety = 0, skippedAlreadyBlacklisted = 0;
    let withMatch = 0, withoutMatch = 0;
    for (const v of cpAgg.values()) {
      const meta = campMap.get(v.campaign_id);
      if (!meta) continue;
      if (blacklisted.has(cpKey(v.campaign_id, v.placement))) { skippedAlreadyBlacklisted++; continue; }
      if (v.cost < minCostBrl) { skippedSafety++; continue; }
      const revenueUsd = revenueUsdByCp.get(cpKey(v.campaign_id, v.placement)) || 0;
      const directUsd = revByCampaign.get(v.campaign_id)?.get(v.placement) || 0;
      const rootUsd = revByCampaign.get(v.campaign_id)?.get(rootDomain(v.placement)) || 0;
      const matched = directUsd > 0 || rootUsd > 0 || revenueUsd > 0;
      if (matched) withMatch++; else withoutMatch++;
      const revenueBrl = revenueUsd * NET_FACTOR * revenueMultiplier;
      const profitBrl = revenueBrl - v.cost;
      const roi = v.cost > 0 ? (profitBrl / v.cost) * 100 : 0;
      if (roi > maxRoiPct) continue;
      const reason = !matched ? 'sem_match_utm' : (roi <= -50 ? 'roi_critico' : 'roi_baixo');
      items.push({
        key: `${v.campaign_id}|${v.placement}`,
        placement: v.placement,
        type: v.type, app_id: v.app_id,
        cost_brl: round(v.cost),
        revenue_brl: round4(revenueBrl),
        revenue_usd: round4(revenueUsd),
        profit_brl: round(profitBrl),
        roi_pct: round(roi),
        clicks: v.clicks,
        impressions: v.impressions,
        match_utm: matched,
        reason,
        campaigns: [{
          campaign_id: v.campaign_id,
          name: meta.name,
          google_account_id: meta.google_account_id,
          cost_brl: round(v.cost),
          revenue_usd: round4(revenueUsd),
          matched_utm: matched,
          roi_pct: round(roi),
        }],
      });
    }
    items.sort((x, y) => x.roi_pct - y.roi_pct || y.cost_brl - x.cost_brl);

    // Per-campaign totals (from daily_metrics)
    const totalsMap = new Map();
    const dmRes = await pool.query(
      `SELECT campaign_id, SUM(spend) AS spend, SUM(revenue) AS revenue
         FROM public.daily_metrics
        WHERE user_id = $1 AND campaign_id = ANY($2::text[])
          AND date >= $3 AND date <= $4
        GROUP BY campaign_id`,
      [userId, campIds, from, to],
    );
    for (const r of dmRes.rows) {
      const meta = campMap.get(String(r.campaign_id));
      if (!meta) continue;
      const cost = Number(r.spend) || 0;
      const revBrl = (Number(r.revenue) || 0) * NET_FACTOR * fxUsdBrl;
      totalsMap.set(String(r.campaign_id), {
        campaign_id: String(r.campaign_id), name: meta.name,
        google_account_id: meta.google_account_id,
        cost_brl: cost, revenue_brl: revBrl, profit_brl: 0, roi_pct: 0,
        bad_count: 0,
        eligible: eligible.has(String(r.campaign_id)),
      });
    }
    for (const [cid, revenueUsd] of campaignRevenueTotals) {
      const meta = campMap.get(cid);
      if (!meta) continue;
      let t = totalsMap.get(cid);
      if (!t) {
        t = { campaign_id: cid, name: meta.name, google_account_id: meta.google_account_id, cost_brl: 0, revenue_brl: 0, profit_brl: 0, roi_pct: 0, bad_count: 0, eligible: eligible.has(cid) };
        totalsMap.set(cid, t);
      }
      const live = revenueUsd * NET_FACTOR * revenueMultiplier;
      if (live > t.revenue_brl) t.revenue_brl = live;
    }
    for (const id of campIds) {
      const meta = campMap.get(id);
      if (meta && !totalsMap.has(id)) totalsMap.set(id, { campaign_id: id, name: meta.name, google_account_id: meta.google_account_id, cost_brl: 0, revenue_brl: 0, profit_brl: 0, roi_pct: 0, bad_count: 0, eligible: eligible.has(id) });
    }
    for (const t of totalsMap.values()) {
      t.profit_brl = t.revenue_brl - t.cost_brl;
      t.roi_pct = t.cost_brl > 0 ? (t.profit_brl / t.cost_brl) * 100 : 0;
      t.cost_brl = round(t.cost_brl);
      t.revenue_brl = round(t.revenue_brl);
      t.profit_brl = round(t.profit_brl);
      t.roi_pct = round(t.roi_pct);
    }
    for (const it of items) {
      const cid = it.campaigns[0]?.campaign_id;
      const t = cid ? totalsMap.get(cid) : null;
      if (t) t.bad_count++;
    }

    const campaign_totals = [...totalsMap.values()];
    const grand_cost_brl = round(campaign_totals.reduce((a, c) => a + c.cost_brl, 0));
    const grand_revenue_brl = round(campaign_totals.reduce((a, c) => a + c.revenue_brl, 0));
    const grand_profit_brl = round(grand_revenue_brl - grand_cost_brl);
    const totalAnalyzed = withMatch + withoutMatch;
    const stats = {
      eligible: eligibleIds.length, total: campIds.length, bad: items.length, grouped: cpAgg.size,
      skipped_safety: skippedSafety, skipped_blacklisted: skippedAlreadyBlacklisted,
      ads_rows: adsRes.rowCount, gam_rows: gamRes.rowCount,
      with_match: withMatch, without_match: withoutMatch,
      match_pct: totalAnalyzed > 0 ? round((withMatch / totalAnalyzed) * 100) : 0,
      gam_total_usd: round(totalGamUsd), gam_attributed_usd: round(attributedGamUsd),
      gam_attributed_pct: totalGamUsd > 0 ? round((attributedGamUsd / totalGamUsd) * 100) : 0,
      period: { from, to }, analysis_window_days: analysisWindowDays,
      source: 'ads_placements_table',
      thresholds: { min_days: minDays, min_cost_brl: minCostBrl, max_roi_pct: maxRoiPct },
      grand_cost_brl, grand_revenue_brl, grand_profit_brl,
    };

    if (mode === 'preview') return res.json({ ok: true, items, stats, campaign_totals });

    if (mode === 'notify') {
      await pool.query(
        `UPDATE public.rules_config SET placement_cleanup_last_run_at = now() WHERE user_id = $1`,
        [userId],
      );
      return res.json({ ok: true, items, stats, notified: items.length > 0 });
    }

    // mode === 'apply'
    const selected = Array.isArray(body.items) && body.items.length ? body.items : items.map((i) => ({
      key: i.key, placement: i.placement, type: i.type, app_id: i.app_id,
      cost_brl: i.cost_brl, revenue_brl: i.revenue_brl, revenue_usd: i.revenue_usd, roi_pct: i.roi_pct, reason: i.reason,
      campaigns: i.campaigns.map((c) => ({
        campaign_id: c.campaign_id, google_account_id: c.google_account_id,
        cost_brl: c.cost_brl, revenue_usd: c.revenue_usd, roi_pct: c.roi_pct,
      })),
    }));

    // Build mutate operations and dispatch via google-ads-mutate handler.
    let applied = 0, failed = 0;
    const details = [];
    const adsMutate = require('./google-ads-mutate');

    for (const it of selected) {
      if (it.type !== 'WEBSITE' && it.type !== 'MOBILE_APPLICATION') continue;
      if (it.type === 'MOBILE_APPLICATION' && !it.app_id) continue;
      for (const c of it.campaigns) {
        try {
          const fakeReq = {
            auth: req.auth,
            body: {
              action: 'exclude_placement',
              campaign_id: c.campaign_id,
              google_account_id: c.google_account_id,
              placement: it.placement,
              placement_type: it.type,
              app_id: it.app_id || null,
            },
          };
          let result = null;
          const fakeRes = { json: (p) => { result = p; }, status: () => fakeRes };
          await adsMutate(fakeReq, fakeRes);
          if (result?.error) {
            failed++;
            details.push({ campaign_id: c.campaign_id, placement: it.placement, error: result.error });
          } else {
            applied++;
            details.push({ campaign_id: c.campaign_id, placement: it.placement, count: 1 });
            await pool.query(
              `INSERT INTO public.placement_actions (user_id, campaign_id, placement, action, note)
               VALUES ($1, $2, $3, 'blacklist', 'global cleanup applied')`,
              [userId, c.campaign_id, it.placement],
            );
          }
        } catch (e) {
          failed++;
          details.push({ campaign_id: c.campaign_id, placement: it.placement, error: e.message });
        }
      }
    }

    // Log cleanup impact per campaign
    try {
      const perCampaign = new Map();
      for (const d of details) {
        if (!d.campaign_id || !d.count) continue;
        const cur = perCampaign.get(String(d.campaign_id)) || { count: 0, placements: [] };
        cur.count += Number(d.count) || 0;
        perCampaign.set(String(d.campaign_id), cur);
      }
      for (const it of selected) {
        for (const c of it.campaigns) {
          const cur = perCampaign.get(String(c.campaign_id));
          if (cur && !cur.placements.includes(it.placement)) cur.placements.push(it.placement);
        }
      }
      for (const [cid, info] of perCampaign) {
        if (info.count <= 0) continue;
        const meta = campMap.get(cid);
        const totals = totalsMap.get(cid);
        await pool.query(
          `INSERT INTO public.placement_cleanup_logs
             (user_id, site_id, google_account_id, campaign_id, campaign_name,
              placements_removed_count, removed_placements, roi_before, cost_before,
              revenue_before, lookback_days, executed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now())`,
          [
            userId, siteId, meta?.google_account_id || null, cid, meta?.name || null,
            info.count, info.placements, totals?.roi_pct ?? null,
            totals?.cost_before || totals?.cost_brl || null,
            totals?.revenue_brl || null, analysisWindowDays,
          ],
        );
      }
    } catch (e) { console.error('[placements-cleanup] log impact error', e.message); }

    return res.json({ ok: true, applied, failed, details, safety_rejected: [], stats, funnel_resync: 'not_scheduled' });
  } catch (e) {
    console.error('[placements-cleanup]', e);
    res.status(500).json({ error: String(e?.message || e) });
  }
}

module.exports = handler;

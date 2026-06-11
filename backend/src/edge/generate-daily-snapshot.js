// generate-daily-snapshot: closes one immutable daily_financial_snapshot
// per site/day. Mirrors the legacy Deno function — same prorating, same
// revshare math, same upsert target.
//
// Body: { date: 'YYYY-MM-DD', site_id?: uuid, force?: boolean }
//   - date defaults to "yesterday in BRT" (matches the 04:00 BRT cron)
//   - site_id restricts to a single site (the Calendário Financeiro UI
//     always passes this; cron leaves it absent to fan out across sites)
//   - force=true overwrites an existing snapshot; default leaves it alone
//     (snapshots are immutable by design)
//
// Output payload uses the same column layout the dashboard reads from
// (gross/net in GAM's native currency, totals/profit in BRL).

const { pool } = require('../db');

const REV_SHARE_PCT = 0.065;
const NET_FACTOR = 1 - REV_SHARE_PCT;
const FX_FALLBACK = 5.05;

function ymd(d) { return d.toISOString().slice(0, 10); }

function yesterdayBRT() {
  // 04:00 BRT cron sees "yesterday in BRT" — shift current UTC back 3h
  // (BRT = UTC-3) then minus one day.
  const brt = new Date(Date.now() - 3 * 3600_000);
  brt.setUTCDate(brt.getUTCDate() - 1);
  return ymd(brt);
}

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

async function getUsdBrl() {
  // Prefer the local cache (refreshed by fx-sync). Fall back to the live
  // API, then to a hardcoded reasonable rate so the snapshot still closes
  // if the network is down.
  try {
    const r = await pool.query(
      `SELECT rate FROM public.exchange_rates
        WHERE from_currency = 'USD' AND to_currency = 'BRL'`,
    );
    const v = Number(r.rows[0]?.rate);
    if (Number.isFinite(v) && v > 0) return v;
  } catch (_) { /* fall through */ }
  try {
    const r = await fetch('https://open.er-api.com/v6/latest/USD');
    const j = await r.json();
    const v = Number(j?.rates?.BRL);
    if (Number.isFinite(v) && v > 0) return v;
  } catch (_) { /* fall through */ }
  return FX_FALLBACK;
}

async function snapshotSite(userId, site, targetDate, force, usdBrl) {
  if (!force) {
    const ex = await pool.query(
      `SELECT 1 FROM public.daily_financial_snapshots
        WHERE user_id = $1 AND site_id = $2 AND date = $3`,
      [userId, site.id, targetDate],
    );
    if (ex.rowCount > 0) {
      return { site: site.name, date: targetDate, status: 'skipped_existing' };
    }
  }

  // 1) Google Ads cost — prorate per site when an account serves multiple.
  const linksRes = await pool.query(
    `SELECT google_account_id FROM public.account_site_links
      WHERE site_id = $1`,
    [site.id],
  );
  const accIds = linksRes.rows.map((r) => r.google_account_id);

  let googleAdsCost = 0;
  let clicks = 0;
  let conversions = 0;

  if (accIds.length > 0) {
    const sitesPerAccRes = await pool.query(
      `SELECT google_account_id, COUNT(*)::int AS n
         FROM public.account_site_links
        WHERE google_account_id = ANY($1::uuid[])
        GROUP BY google_account_id`,
      [accIds],
    );
    const sitesPerAcc = new Map(
      sitesPerAccRes.rows.map((r) => [r.google_account_id, r.n]),
    );

    const dmsRes = await pool.query(
      `SELECT google_account_id, spend, clicks, conversions
         FROM public.daily_metrics
        WHERE user_id = $1
          AND google_account_id = ANY($2::uuid[])
          AND date = $3`,
      [userId, accIds, targetDate],
    );
    for (const r of dmsRes.rows) {
      const share = 1 / (sitesPerAcc.get(r.google_account_id) || 1);
      googleAdsCost += (Number(r.spend) || 0) * share;
      clicks += Math.round((Number(r.clicks) || 0) * share);
      conversions += (Number(r.conversions) || 0) * share;
    }
  }

  // 2) GAM revenue + impressions/viewability — read site_metrics_daily.
  const smdRes = await pool.query(
    `SELECT impressions, measurable_impressions, viewable_impressions,
            revenue_native, currency
       FROM public.site_metrics_daily
      WHERE user_id = $1 AND site_id = $2 AND date = $3`,
    [userId, site.id, targetDate],
  );
  const smd = smdRes.rows[0] || {};
  const currency = String(smd.currency || site.gam_currency || 'USD').toUpperCase();
  const grossNative = Number(smd.revenue_native || 0);
  const impressions = Number(smd.impressions || 0);
  const measurable = Number(smd.measurable_impressions || 0);
  const viewable = Number(smd.viewable_impressions || 0);

  const netNative = grossNative * NET_FACTOR;
  const grossBrl = currency === 'BRL' ? grossNative : grossNative * usdBrl;
  const revenueAfterRevshareBrl = grossBrl * NET_FACTOR;
  const viewability = measurable > 0 ? (viewable / measurable) * 100 : 0;
  const ecpm = impressions > 0 ? (revenueAfterRevshareBrl / impressions) * 1000 : 0;

  const facebookAdsCost = 0;
  const otherCost = 0;
  const taxes = 0;
  const fixedCost = 0;
  const totalCost = googleAdsCost + facebookAdsCost + otherCost + taxes + fixedCost;
  const liquidProfit = revenueAfterRevshareBrl - totalCost;
  const profitMargin = revenueAfterRevshareBrl > 0
    ? (liquidProfit / revenueAfterRevshareBrl) * 100 : 0;

  await pool.query(
    `INSERT INTO public.daily_financial_snapshots
       (user_id, site_id, date,
        google_ads_cost, facebook_ads_cost, other_cost, total_cost,
        gross_revenue, net_revenue, adsense_revenue, adx_revenue,
        revenue_after_revshare, taxes, fixed_cost,
        liquid_profit, profit_margin_pct, ecpm, viewability,
        impressions, clicks, conversions,
        currency, revenue_currency)
     VALUES ($1, $2, $3,
             $4, $5, $6, $7,
             $8, $9, NULL, NULL,
             $10, $11, $12,
             $13, $14, $15, $16,
             $17, $18, $19,
             'BRL', $20)
     ON CONFLICT (user_id, site_id, date) DO UPDATE SET
       google_ads_cost = EXCLUDED.google_ads_cost,
       facebook_ads_cost = EXCLUDED.facebook_ads_cost,
       other_cost = EXCLUDED.other_cost,
       total_cost = EXCLUDED.total_cost,
       gross_revenue = EXCLUDED.gross_revenue,
       net_revenue = EXCLUDED.net_revenue,
       revenue_after_revshare = EXCLUDED.revenue_after_revshare,
       taxes = EXCLUDED.taxes,
       fixed_cost = EXCLUDED.fixed_cost,
       liquid_profit = EXCLUDED.liquid_profit,
       profit_margin_pct = EXCLUDED.profit_margin_pct,
       ecpm = EXCLUDED.ecpm,
       viewability = EXCLUDED.viewability,
       impressions = EXCLUDED.impressions,
       clicks = EXCLUDED.clicks,
       conversions = EXCLUDED.conversions,
       revenue_currency = EXCLUDED.revenue_currency`,
    [
      userId, site.id, targetDate,
      round2(googleAdsCost), round2(facebookAdsCost), round2(otherCost), round2(totalCost),
      round2(grossNative), round2(netNative),
      round2(revenueAfterRevshareBrl), round2(taxes), round2(fixedCost),
      round2(liquidProfit), round2(profitMargin), round2(ecpm), round2(viewability),
      impressions, clicks, round2(conversions),
      currency,
    ],
  );

  return {
    site: site.name,
    date: targetDate,
    status: force ? 'regenerated' : 'created',
    profit: round2(liquidProfit),
  };
}

async function handler(req, res, next) {
  try {
    const body = req.body || {};
    const targetDate = (typeof body.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.date))
      ? body.date
      : yesterdayBRT();
    const requestedSiteId = typeof body.site_id === 'string' ? body.site_id : null;
    const force = Boolean(body.force);
    const userId = req.auth?.sub;
    if (!userId) return res.status(401).json({ error: 'Login obrigatório' });

    const params = [userId];
    let where = 'user_id = $1';
    if (requestedSiteId) {
      params.push(requestedSiteId);
      where += ` AND id = $${params.length}`;
    }
    const sitesRes = await pool.query(
      `SELECT id, user_id, name, gam_currency FROM public.sites WHERE ${where}`,
      params,
    );
    const sites = sitesRes.rows;
    if (sites.length === 0) {
      return res.json({ ok: true, date: targetDate, count: 0, results: [] });
    }

    const usdBrl = await getUsdBrl();
    const results = [];
    for (const site of sites) {
      try {
        results.push(await snapshotSite(userId, site, targetDate, force, usdBrl));
      } catch (e) {
        results.push({ site: site.name, date: targetDate, error: String(e?.message || e) });
      }
    }
    res.json({ ok: true, date: targetDate, count: results.length, results });
  } catch (e) { next(e); }
}

module.exports = handler;

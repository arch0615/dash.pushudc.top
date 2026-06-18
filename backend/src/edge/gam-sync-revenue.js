// gam-sync-revenue — Phase 1 MVP port.
//
// What's in this Phase 1:
//   * Service-account JWT auth (RS256 → access_token, scope=admanager)
//   * GAM Reporting API v1: HISTORICAL report by AD_UNIT_NAME × DATE
//     with metrics AD_SERVER_IMPRESSIONS + AD_SERVER_REVENUE +
//     AD_EXCHANGE_REVENUE + ADSENSE_REVENUE
//   * Rate-limit-aware fetch (350ms min interval, 429/503 backoff)
//   * Persist per-(site, ad_unit, day) into `placements`
//   * Persist per-(site, day) aggregate into `gam_placement_revenue`
//     under the campaign_id sentinel `'__aggregate__'` so it shows up as
//     site-level revenue in the dashboard
//
// What's INTENTIONALLY deferred to Phase 2 (faithfully ported from the
// 1488-line Deno original requires per-network custom-dimension setup
// that varies by client):
//   * UTM-key/value attribution to campaigns (gam_url_revenue)
//   * Per-campaign source revenue (gam_campaign_source_revenue)
//   * URL-parameter-based attribution
//   * site_metrics_daily aggregation with FX-converted totals
//   * The 4-strategy "candidate" fallback for finding utm_placement
//
// Body: { date_preset?: "TODAY"|"YESTERDAY"|"LAST_7_DAYS"|"LAST_30_DAYS",
//         from?: "YYYY-MM-DD", to?: "YYYY-MM-DD",
//         gam_account_id?: uuid (optional: limit to one network) }

const fs = require('fs');
const crypto = require('crypto');
const { pool } = require('../db');

const GAM_BASE = 'https://admanager.googleapis.com/v1';
const SCOPE = 'https://www.googleapis.com/auth/admanager';
const GAM_MIN_INTERVAL_MS = 350;
const ALLOWED_PRESETS = new Set(['TODAY', 'YESTERDAY', 'LAST_7_DAYS', 'LAST_30_DAYS']);

let serviceAccount = null;
function loadServiceAccount() {
  if (serviceAccount) return serviceAccount;
  const path = process.env.GAM_SERVICE_ACCOUNT_FILE;
  if (!path) throw new Error('GAM_SERVICE_ACCOUNT_FILE not set in env');
  serviceAccount = JSON.parse(fs.readFileSync(path, 'utf8'));
  return serviceAccount;
}

// Access-token cache: one per service-account email. Tokens last 1h; we
// re-mint at 50min to be safe.
const tokenCache = new Map();
async function getAccessToken() {
  const sa = loadServiceAccount();
  const cached = tokenCache.get(sa.client_email);
  if (cached && cached.expiresAt > Date.now()) return cached.token;

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claim = {
    iss: sa.client_email,
    scope: SCOPE,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  };
  const enc = (o) =>
    Buffer.from(JSON.stringify(o)).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const unsigned = `${enc(header)}.${enc(claim)}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  const signature = signer.sign(sa.private_key.replace(/\\n/g, '\n')).toString('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const jwt = `${unsigned}.${signature}`;

  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`GAM token exchange failed: ${JSON.stringify(j)}`);
  const token = j.access_token;
  tokenCache.set(sa.client_email, { token, expiresAt: Date.now() + (Number(j.expires_in || 3600) - 600) * 1000 });
  return token;
}

// Rate-limited GAM fetch — serializes all GAM calls inside one invocation.
let gamQueue = Promise.resolve();
let lastGamCallAt = 0;
async function gamFetch(url, init, attempt = 0) {
  if (attempt === 0) {
    const prev = gamQueue;
    let release = () => {};
    gamQueue = new Promise((r) => { release = r; });
    try {
      await prev;
      const since = Date.now() - lastGamCallAt;
      if (since < GAM_MIN_INTERVAL_MS) {
        await new Promise((r) => setTimeout(r, GAM_MIN_INTERVAL_MS - since));
      }
      lastGamCallAt = Date.now();
      return await gamFetchRaw(url, init, 0);
    } finally {
      release();
    }
  }
  return gamFetchRaw(url, init, attempt);
}
async function gamFetchRaw(url, init, attempt) {
  const res = await fetch(url, init);
  if ((res.status === 429 || res.status === 503) && attempt < 4) {
    const retryAfter = Number(res.headers.get('retry-after')) || 0;
    const backoff = retryAfter > 0 ? retryAfter * 1000 : [3000, 8000, 20000, 45000][attempt];
    console.warn(`[gam] ${res.status} — backoff ${backoff}ms (attempt ${attempt + 1})`);
    await new Promise((r) => setTimeout(r, backoff));
    return gamFetchRaw(url, init, attempt + 1);
  }
  return res;
}

// Run a HISTORICAL report against one network. Returns parsed rows.
async function runReport({ networkCode, accessToken, dateRange, dimensions, metrics, debug }) {
  const tag = `${networkCode}/${dimensions.join('+')}`;
  const reportBody = {
    visibility: 'DRAFT',
    reportDefinition: {
      reportType: 'HISTORICAL',
      dimensions,
      metrics: metrics || [
        'AD_SERVER_IMPRESSIONS',
        'AD_SERVER_REVENUE',
        'AD_EXCHANGE_IMPRESSIONS',
        'AD_EXCHANGE_REVENUE',
        'ADSENSE_IMPRESSIONS',
        'ADSENSE_REVENUE',
      ],
      dateRange,
    },
  };

  // 1. Create draft report.
  const createRes = await gamFetch(`${GAM_BASE}/networks/${networkCode}/reports`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(reportBody),
  });
  const createText = await createRes.text();
  debug.push(`[${tag}] create status=${createRes.status}`);
  let createJson;
  try { createJson = JSON.parse(createText); }
  catch {
    throw new Error('GAM Reporting API não está habilitada — abrir https://console.cloud.google.com/apis/library/admanager.googleapis.com no projeto da Service Account');
  }
  if (!createRes.ok) throw new Error(`[${tag}] create failed (${createRes.status}): ${createText.slice(0, 400)}`);
  const reportName = createJson.name;

  // 2. Trigger run.
  const runRes = await gamFetch(`${GAM_BASE}/${reportName}:run`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  const runJson = await runRes.json();
  if (!runRes.ok) throw new Error(`[${tag}] run failed: ${JSON.stringify(runJson)}`);
  const opName = runJson.name;

  // 3. Poll operation until done (max 30 attempts × 2s = 60s).
  let resultName = null;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const opRes = await gamFetch(`${GAM_BASE}/${opName}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const opJson = await opRes.json();
    if (opJson.done) {
      if (opJson.error) throw new Error(`[${tag}] op error: ${JSON.stringify(opJson.error)}`);
      resultName = opJson.response?.reportResult?.name || opJson.response?.reportResult || opJson.response?.name;
      if (!resultName) throw new Error(`[${tag}] report done but no reportResult`);
      debug.push(`[${tag}] done after ${(i + 1) * 2}s`);
      break;
    }
  }
  if (!resultName) throw new Error(`[${tag}] report timeout`);

  // 4. Fetch rows (paginated).
  const rows = [];
  let pageToken;
  do {
    const url = new URL(`${GAM_BASE}/${resultName}:fetchRows`);
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    url.searchParams.set('pageSize', '1000');
    const rowsRes = await gamFetch(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const rowsJson = await rowsRes.json();
    if (!rowsRes.ok) throw new Error(`[${tag}] fetchRows failed: ${JSON.stringify(rowsJson)}`);
    if (rowsJson.rows) rows.push(...rowsJson.rows);
    pageToken = rowsJson.nextPageToken;
  } while (pageToken);

  debug.push(`[${tag}] fetched ${rows.length} rows`);
  return rows;
}

function buildDateRange(datePreset, from, to) {
  // GAM Reporting API v1 (beta) uses `fixed` / `relative`, NOT the
  // `fixedDateRange` / `relativeDateRange` names from later API versions.
  // Same convention as the original Lovable Deno function.
  if (from && to && /^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
    const [fy, fm, fd] = from.split('-').map(Number);
    const [ty, tm, td] = to.split('-').map(Number);
    return {
      fixed: {
        startDate: { year: fy, month: fm, day: fd },
        endDate: { year: ty, month: tm, day: td },
      },
    };
  }
  const preset = ALLOWED_PRESETS.has(datePreset) ? datePreset : 'LAST_7_DAYS';
  return { relative: preset };
}

function parseGamDate(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    // GAM returns DATE dimension as "YYYY-MM-DD" or "YYYYMMDD".
    if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
    if (/^\d{8}$/.test(value)) return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
    return value.slice(0, 10);
  }
  if (value.year && value.month && value.day) {
    return `${value.year}-${String(value.month).padStart(2, '0')}-${String(value.day).padStart(2, '0')}`;
  }
  return null;
}

function normalizeRevenue(intStr, doubleVal) {
  // GAM Data API v1 returns revenue in two possible forms:
  //   - {"doubleValue": 1.106981751166}  → already in currency units (USD)
  //   - {"intValue": "1106981"}          → micros (× 1,000,000)
  // Prefer doubleValue when present; only divide by 1M for intValue.
  // Earlier port treated everything as micros, shrinking real revenue ~1M×.
  if (doubleVal !== undefined && doubleVal !== null) {
    const d = Number(doubleVal);
    if (Number.isFinite(d)) return d;
  }
  const n = Number(intStr);
  if (!Number.isFinite(n)) return 0;
  return n / 1_000_000;
}

async function persistRows({ userId, gamAccountId, rows, debug }) {
  // Group rows by (date, ad_unit), summing across metrics.
  // Real GAM v1 row shape (from the Lovable Deno original):
  //   dimensionValues: [{stringValue?, intValue?}, ...]
  //   metricValueGroups: [{primaryValues: [{intValue?, doubleValue?}, ...]}]
  let placementsInserted = 0;
  let aggregateInserted = 0;
  const aggregateBySiteDay = new Map();

  // Pre-load the user's sites + a deterministic slug derived from each domain
  // (host stem, lowercased, dashes removed). The GAM placement strings look
  // like `as_lucrandohome_mob_offerwall` — we match the slug substring to
  // resolve site_id. Without this every gam_placement_revenue row ends up
  // with site_id NULL and site_metrics_daily never gets rolled up.
  const sitesRes = await pool.query(
    `SELECT id,
            lower(replace(split_part(regexp_replace(domain, '^https?://|/.*$', '', 'g'), '.', 1), '-', '')) AS slug,
            name,
            COALESCE(NULLIF(upper(gam_currency), ''), 'USD') AS gam_currency
       FROM public.sites
      WHERE user_id = $1`,
    [userId],
  );
  const siteBySlug = sitesRes.rows
    .filter((s) => s.slug && s.slug.length > 2)
    .sort((a, b) => b.slug.length - a.slug.length); // longest slug wins
  const resolveSiteId = (placement) => {
    const lower = String(placement || '').toLowerCase();
    for (const s of siteBySlug) {
      if (lower.includes(s.slug)) return s.id;
    }
    return null;
  };
  // Currency lookup keyed by site_id. GAM Reporting returns revenue in the
  // network's local currency (BRL for Brazilian networks, USD for international),
  // and our previous code hard-coded 'USD' which 5x-inflated eCPM for
  // Universo Dos Cartoes + every other BRL site. Julio caught this on
  // 2026-06-12 ("ECPM isn't pulling correctly").
  const currencyBySiteId = new Map(sitesRes.rows.map((s) => [s.id, s.gam_currency]));

  if (rows.length > 0 && debug.length < 50) {
    debug.push(`row[0] shape: ${JSON.stringify(rows[0]).slice(0, 300)}`);
  }

  for (const row of rows) {
    const dimVals = row.dimensionValues || [];
    const metricVals = row.metricValueGroups?.[0]?.primaryValues || [];
    if (dimVals.length < 2 || metricVals.length < 1) continue;

    // dimensions are DATE + AD_UNIT_NAME (in that order).
    const dateStr = dimVals[0]?.stringValue || dimVals[0]?.intValue;
    const adUnit = dimVals[1]?.stringValue || '';
    const date = parseGamDate(dateStr);
    if (!date || !adUnit) continue;

    // GAM returns intValue as a STRING. parseFloat handles both string and number.
    const impressions = Number(metricVals[0]?.intValue || metricVals[0]?.integerValue || 0)
      + Number(metricVals[2]?.intValue || metricVals[2]?.integerValue || 0)
      + Number(metricVals[4]?.intValue || metricVals[4]?.integerValue || 0);
    const revenue = normalizeRevenue(metricVals[1]?.intValue ?? metricVals[1]?.integerValue, metricVals[1]?.doubleValue)
      + normalizeRevenue(metricVals[3]?.intValue ?? metricVals[3]?.integerValue, metricVals[3]?.doubleValue)
      + normalizeRevenue(metricVals[5]?.intValue ?? metricVals[5]?.integerValue, metricVals[5]?.doubleValue);
    const ecpm = impressions > 0 ? (revenue / impressions) * 1000 : 0;

    const placementKey = `${adUnit}|${date}`;
    await pool.query(
      `INSERT INTO public.placements
         (user_id, campaign_id, placement_key, site, ad_unit, date, impressions, revenue, ecpm)
       VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (user_id, placement_key, date)
       DO UPDATE SET impressions = EXCLUDED.impressions, revenue = EXCLUDED.revenue,
                     ecpm = EXCLUDED.ecpm`,
      [userId, placementKey, adUnit.split('/')[0] || null, adUnit, date, impressions, revenue, ecpm],
    );
    placementsInserted++;

    // Aggregate per-day for gam_placement_revenue (campaign_id = '__aggregate__').
    const k = `${date}|${adUnit.split('/')[0] || 'unknown'}`;
    const acc = aggregateBySiteDay.get(k) || {
      date, site: adUnit.split('/')[0] || 'unknown', revenue: 0, impressions: 0,
    };
    acc.revenue += revenue;
    acc.impressions += impressions;
    aggregateBySiteDay.set(k, acc);
  }

  // gam_placement_revenue aggregate rows (site-level totals).
  // Schema: (user_id, site_id, campaign_id text, placement text, date,
  //          revenue_usd, impressions). Unique on (user_id, campaign_id,
  //          placement, date). campaign_id = '__aggregate__' marks the
  //          site-level rollup row (matches the same sentinel used by
  //          country-performance to mean "all campaigns").
  for (const acc of aggregateBySiteDay.values()) {
    const siteId = resolveSiteId(acc.site);
    await pool.query(
      `INSERT INTO public.gam_placement_revenue
         (user_id, site_id, campaign_id, placement, date, revenue_usd, impressions)
       VALUES ($1, $2, '__aggregate__', $3, $4, $5, $6)
       ON CONFLICT (user_id, campaign_id, placement, date)
       DO UPDATE SET revenue_usd = EXCLUDED.revenue_usd,
                     impressions = EXCLUDED.impressions,
                     site_id = EXCLUDED.site_id`,
      [userId, siteId, acc.site, acc.date, acc.revenue, acc.impressions || 0],
    );
    aggregateInserted++;
  }

  // Roll each placement up to (user_id, site_id, date) and write into
  // site_metrics_daily. The dashboard "RECEITA (AD MANAGER)" card and the
  // calendar snapshot read from this table; without rollup the front-end
  // shows "$0.00 — Sem dados ainda do GAM" even when placement rows exist.
  let siteMetricsInserted = 0;
  const siteMetricsByDay = new Map();
  for (const row of rows) {
    const dimVals = row.dimensionValues || [];
    const metricVals = row.metricValueGroups?.[0]?.primaryValues || [];
    if (dimVals.length < 2 || metricVals.length < 1) continue;
    const dateStr = dimVals[0]?.stringValue || dimVals[0]?.intValue;
    const placement = dimVals[1]?.stringValue || '';
    const date = parseGamDate(dateStr);
    if (!date || !placement) continue;
    const siteId = resolveSiteId(placement);
    if (!siteId) continue;
    const k = `${siteId}|${date}`;
    const impressions = Number(metricVals[0]?.intValue || metricVals[0]?.integerValue || 0)
      + Number(metricVals[2]?.intValue || metricVals[2]?.integerValue || 0)
      + Number(metricVals[4]?.intValue || metricVals[4]?.integerValue || 0);
    const revenue = normalizeRevenue(metricVals[1]?.intValue ?? metricVals[1]?.integerValue, metricVals[1]?.doubleValue)
      + normalizeRevenue(metricVals[3]?.intValue ?? metricVals[3]?.integerValue, metricVals[3]?.doubleValue)
      + normalizeRevenue(metricVals[5]?.intValue ?? metricVals[5]?.integerValue, metricVals[5]?.doubleValue);
    const acc = siteMetricsByDay.get(k) || { siteId, date, impressions: 0, revenue: 0 };
    acc.impressions += impressions;
    acc.revenue += revenue;
    siteMetricsByDay.set(k, acc);
  }
  for (const acc of siteMetricsByDay.values()) {
    const ecpm = acc.impressions > 0 ? (acc.revenue / acc.impressions) * 1000 : 0;
    const currency = currencyBySiteId.get(acc.siteId) || 'USD';
    await pool.query(
      `INSERT INTO public.site_metrics_daily
         (user_id, site_id, date, impressions, revenue_native, currency, ecpm_native,
          measurable_impressions, viewable_impressions)
       VALUES ($1, $2, $3, $4, $5, $7, $6, 0, 0)
       ON CONFLICT (user_id, site_id, date) DO UPDATE
         SET impressions = EXCLUDED.impressions,
             revenue_native = EXCLUDED.revenue_native,
             currency = EXCLUDED.currency,
             ecpm_native = EXCLUDED.ecpm_native,
             updated_at = now()`,
      [userId, acc.siteId, acc.date, acc.impressions, acc.revenue, ecpm, currency],
    );
    siteMetricsInserted++;
  }

  debug.push(`persisted: placements=${placementsInserted}, aggregates=${aggregateInserted}, site_metrics=${siteMetricsInserted}`);
  return { placements: placementsInserted, aggregates: aggregateInserted, site_metrics: siteMetricsInserted };
}

// ─── URL-level revenue (Retenção/Push tab) ────────────────────────────────
// Runs a 3-source GAM report dimensioned by (DATE, URL, KEY_VALUES_NAME).
// For each row we extract utm_source / utm_medium from the kv string and
// bucket revenue by URL + non-google utm_source — that's the dataset the
// Retenção / Push tab uses (push, organic, direct, other-than-Google).
//
// Falls back to URL_NAME dimension if the first report fails (some
// networks expose only one of the two URL dimensions).
async function persistGamUrlRevenue({ userId, networkCode, accessToken, dateRange, debug }) {
  const METRIC_GROUPS = [
    ['AD_EXCHANGE_IMPRESSIONS', 'AD_EXCHANGE_REVENUE'],
    ['AD_SERVER_IMPRESSIONS', 'AD_SERVER_REVENUE'],
    ['ADSENSE_IMPRESSIONS', 'ADSENSE_REVENUE'],
  ];

  // Try URL dim first; fall back to URL_NAME when the first fails.
  async function runUrlReports(urlDim) {
    const out = [];
    for (const metrics of METRIC_GROUPS) {
      try {
        const rows = await runReport({
          networkCode, accessToken, dateRange,
          dimensions: ['DATE', urlDim, 'KEY_VALUES_NAME'],
          metrics, debug,
        });
        debug.push(`[${networkCode}] ${urlDim}+KEY_VALUES_NAME ${metrics[0]} rows=${rows.length}`);
        // Rewrite the 2-metric primaryValues into the 6-slot shape used by
        // readMetrics() so the downstream parser stays uniform.
        const slot = metrics[0].startsWith('AD_EXCHANGE') ? 0
          : metrics[0].startsWith('AD_SERVER') ? 1 : 2;
        for (const r of rows) {
          const orig = r.metricValueGroups?.[0]?.primaryValues || [];
          const padded = [
            { intValue: '0' }, { doubleValue: 0 },
            { intValue: '0' }, { doubleValue: 0 },
            { intValue: '0' }, { doubleValue: 0 },
          ];
          padded[slot * 2] = orig[0] || { intValue: '0' };
          padded[slot * 2 + 1] = orig[1] || { doubleValue: 0 };
          r.metricValueGroups = [{ primaryValues: padded }];
          out.push(r);
        }
      } catch (e) {
        debug.push(`[${networkCode}] ${urlDim} ${metrics[0]} err: ${e.message?.slice(0, 150)}`);
      }
    }
    return out;
  }

  let reportRows = await runUrlReports('URL');
  if (reportRows.length === 0) reportRows = await runUrlReports('URL_NAME');
  if (reportRows.length === 0) {
    debug.push(`[${networkCode}] gam_url_revenue: no rows from URL/URL_NAME reports`);
    return 0;
  }

  // Bucket revenue by (date, url) with utm_source as the tag. Two passes:
  //   - primary: rows with explicit utm_source != "google"
  //   - fallback: rows without utm_source but with utm_medium ∈ {notification, push, webpush}
  //     (signals push without explicit source labelling)
  const buckets = new Map();
  const mediumFallback = new Map();
  for (const row of reportRows) {
    const dimVals = row.dimensionValues || [];
    const metricVals = row.metricValueGroups?.[0]?.primaryValues || [];
    if (dimVals.length < 3) continue;
    const dateStr = dimVals[0]?.stringValue || dimVals[0]?.intValue;
    const rawUrl = String(dimVals[1]?.stringValue || '').trim();
    const kvStr = dimVals[2]?.stringValue || '';
    const date = parseGamDate(dateStr);
    if (!date || !rawUrl || rawUrl === '(not applicable)' || rawUrl === '(unknown)') continue;

    const kv = parseKeyValueDimension(kvStr);
    const source = String(kv.utm_source || '').toLowerCase().trim();
    const medium = String(kv.utm_medium || '').toLowerCase().trim();

    const { impressions, revenue } = readMetrics(metricVals);
    if (revenue <= 0 && impressions <= 0) continue;

    const key = `${date}|${rawUrl}`;
    if (source && source !== 'google') {
      const cur = buckets.get(key) || { url: rawUrl, date, utm_source: source, revenue_usd: 0, impressions: 0 };
      if (cur.utm_source && cur.utm_source !== source) {
        cur.utm_source = `${cur.utm_source},${source}`;
      }
      cur.revenue_usd += revenue;
      cur.impressions += impressions;
      buckets.set(key, cur);
    } else if (!source && ['notification', 'push', 'webpush'].includes(medium)) {
      const cur = mediumFallback.get(key) || {
        url: rawUrl, date, utm_source: `medium:${medium}`, revenue_usd: 0, impressions: 0,
      };
      cur.revenue_usd += revenue;
      cur.impressions += impressions;
      mediumFallback.set(key, cur);
    }
  }
  // Merge fallback into primary for keys not already covered.
  for (const [k, v] of mediumFallback) if (!buckets.has(k)) buckets.set(k, v);

  // Resolve site_id by matching the URL host against each site's domain.
  const sitesRes = await pool.query(
    `SELECT id,
            lower(replace(split_part(regexp_replace(domain, '^https?://|/.*$', '', 'g'), '.', 1), '-', '')) AS slug,
            lower(regexp_replace(domain, '^https?://|/.*$', '', 'g')) AS host
       FROM public.sites WHERE user_id = $1`,
    [userId],
  );
  const sitesByHost = sitesRes.rows;
  const resolveSiteId = (url) => {
    const lower = String(url || '').toLowerCase();
    // try full host match first, then slug substring
    for (const s of sitesByHost) {
      if (s.host && lower.includes(s.host)) return s.id;
    }
    for (const s of sitesByHost) {
      if (s.slug && s.slug.length > 2 && lower.includes(s.slug)) return s.id;
    }
    return null;
  };

  let written = 0;
  for (const row of buckets.values()) {
    const siteId = resolveSiteId(row.url);
    try {
      await pool.query(
        `INSERT INTO public.gam_url_revenue
           (user_id, site_id, url, utm_source, date, revenue_usd, impressions)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (user_id, site_id, url, date) DO UPDATE
           SET utm_source = EXCLUDED.utm_source,
               revenue_usd = EXCLUDED.revenue_usd,
               impressions = EXCLUDED.impressions`,
        [userId, siteId, row.url, row.utm_source, row.date, row.revenue_usd, row.impressions],
      );
      written++;
    } catch (e) {
      debug.push(`[gam_url_revenue upsert err] ${row.url.slice(0, 50)} ${row.date}: ${e.message}`);
    }
  }
  debug.push(`[${networkCode}] gam_url_revenue rows written=${written}`);
  return written;
}

// ─── Viewability ──────────────────────────────────────────────────────────
// Pulls measurable + viewable impressions per date from GAM and merges
// into site_metrics_daily, keeping the revenue/impressions values that
// were already written by the AD_UNIT_NAME report. The original Deno
// function runs two variants (AD_SERVER + AD_EXCHANGE) since one inventory
// type may yield empty results on some networks — we mirror that.
//
// Without this, the VIEWABILITY (GAM) card on the dashboard always shows
// 0.0% and Active View KPIs are blind even though the data exists upstream.
async function persistViewability({ userId, networkCode, accessToken, dateRange, debug }) {
  const variants = [
    {
      label: 'AD_SERVER',
      metrics: [
        'AD_SERVER_IMPRESSIONS',
        'AD_SERVER_ACTIVE_VIEW_MEASURABLE_IMPRESSIONS',
        'AD_SERVER_ACTIVE_VIEW_VIEWABLE_IMPRESSIONS',
        'AD_SERVER_REVENUE',
      ],
    },
    {
      label: 'AD_EXCHANGE',
      metrics: [
        'AD_EXCHANGE_IMPRESSIONS',
        'AD_EXCHANGE_ACTIVE_VIEW_MEASURABLE_IMPRESSIONS',
        'AD_EXCHANGE_ACTIVE_VIEW_VIEWABLE_IMPRESSIONS',
        'AD_EXCHANGE_REVENUE',
      ],
    },
  ];
  const aggByDate = new Map();
  for (const variant of variants) {
    try {
      const rows = await runReport({
        networkCode, accessToken, dateRange,
        dimensions: ['DATE'], metrics: variant.metrics, debug,
      });
      debug.push(`[${networkCode}] viewability ${variant.label} rows=${rows.length}`);
      for (const row of rows) {
        const dimVals = row.dimensionValues || [];
        const mv = row.metricValueGroups?.[0]?.primaryValues || [];
        if (dimVals.length < 1 || mv.length < 4) continue;
        const date = parseGamDate(dimVals[0]?.stringValue || dimVals[0]?.intValue);
        if (!date) continue;
        const impr = Number(mv[0]?.intValue || mv[0]?.integerValue || 0);
        const meas = Number(mv[1]?.intValue || mv[1]?.integerValue || 0);
        const view = Number(mv[2]?.intValue || mv[2]?.integerValue || 0);
        const acc = aggByDate.get(date) || { impr: 0, meas: 0, view: 0 };
        acc.impr += impr;
        acc.meas += meas;
        acc.view += view;
        aggByDate.set(date, acc);
      }
    } catch (e) {
      debug.push(`[${networkCode}] viewability ${variant.label} failed: ${e.message?.slice(0, 200)}`);
    }
  }
  // Merge measurable/viewable into existing site_metrics_daily rows for any
  // site whose slug matched a placement on this network. Since viewability
  // is network-wide (no placement breakdown), we proportionally distribute
  // by each site's share of impressions on the date.
  let updated = 0;
  for (const [date, agg] of aggByDate.entries()) {
    if (agg.impr <= 0) continue;
    const sitesRes = await pool.query(
      `SELECT site_id, impressions FROM public.site_metrics_daily
        WHERE user_id = $1 AND date = $2 AND impressions > 0`,
      [userId, date],
    );
    const totalImpressions = sitesRes.rows.reduce((s, r) => s + Number(r.impressions || 0), 0);
    if (totalImpressions <= 0) continue;
    for (const s of sitesRes.rows) {
      const share = Number(s.impressions || 0) / totalImpressions;
      const measShare = Math.round(agg.meas * share);
      const viewShare = Math.round(agg.view * share);
      await pool.query(
        `UPDATE public.site_metrics_daily
            SET measurable_impressions = $1,
                viewable_impressions = $2,
                updated_at = now()
          WHERE user_id = $3 AND site_id = $4 AND date = $5`,
        [measShare, viewShare, userId, s.site_id, date],
      );
      updated++;
    }
  }
  debug.push(`[${networkCode}] viewability merged into site_metrics_daily: ${updated} rows`);
  return updated;
}

// ─── Phase 2: UTM attribution ─────────────────────────────────────────────
// Pulls a second GAM report dimensioned by KEY_VALUES_NAME (a synthetic
// dimension that returns each row's targeting key/value pair, e.g.
// "utm_campaign=23822649501;utm_source=google"). Parses out the Google Ads
// campaign_id, persists to gam_campaign_source_revenue, then updates
// daily_metrics.revenue/profit/roi/roas/ecpm for each matched campaign.
//
// Without this, the Campanhas table sits with revenue=0/profit=-spend forever
// because the AD_UNIT_NAME report only gives site-level rollups.

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function isRealValue(raw) {
  const v = String(raw ?? '').trim();
  return !!v && v !== '(not applicable)' && v !== '(empty)';
}

function extractCampaignId(raw) {
  const decoded = safeDecode(String(raw ?? '').trim());
  if (!decoded || !isRealValue(decoded)) return null;
  const m = decoded.match(/(\d{6,})/);
  return m ? m[1] : null;
}

function parseKeyValueDimension(raw) {
  // GAM KEY_VALUES_NAME format examples:
  //   "utm_source=google;utm_campaign=23389421643;utm_placement=23389421643_as_diariovagas_mob_top"
  //   "utm_campaign~12345" (legacy ~ separator)
  // Multiple separators possible: ; , \n &
  const out = {};
  const decoded = safeDecode(String(raw ?? ''));
  const normalized = decoded.replace(/[\n\r;]+/g, ',').replace(/&/g, ',');
  for (const part of normalized.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^([^=~|]+)[=~](.+)$/);
    if (!m) continue;
    const key = m[1].replace(/^\*/, '').replace(/^custom targeting\s*/i, '').trim().toLowerCase();
    const value = m[2].split('|')[0]?.replace(/^\*/, '').trim() ?? '';
    if (key && value) out[key] = value;
  }
  return out;
}

// Pull (impressions, revenue) out of a KEY_VALUES_NAME row regardless of
// which slot the active metric source landed in (the 6-slot padded layout
// is set by the caller — see how the AD_EXCHANGE / AD_SERVER / ADSENSE
// metric groups are merged into a single shape).
function readMetrics(metricVals) {
  const impressions = Number(metricVals[0]?.intValue || metricVals[0]?.integerValue || 0)
    + Number(metricVals[2]?.intValue || metricVals[2]?.integerValue || 0)
    + Number(metricVals[4]?.intValue || metricVals[4]?.integerValue || 0);
  const revenue = normalizeRevenue(metricVals[1]?.intValue ?? metricVals[1]?.integerValue, metricVals[1]?.doubleValue)
    + normalizeRevenue(metricVals[3]?.intValue ?? metricVals[3]?.integerValue, metricVals[3]?.doubleValue)
    + normalizeRevenue(metricVals[5]?.intValue ?? metricVals[5]?.integerValue, metricVals[5]?.doubleValue);
  return { impressions, revenue };
}

async function persistCampaignAttribution({ userId, gamAccountId, rows, debug }) {
  // KEY_VALUES_NAME returns ONE row per key/value tag, not one per impression.
  // A single served impression tagged utm_source=google + utm_campaign=X +
  // utm_placement=X_foo comes back as THREE rows with the same revenue. To
  // attribute revenue to a campaign we use ONLY utm_campaign rows.
  //
  // Lovable's pipeline adds a SECOND pass: it also writes per-campaign rows
  // to gam_placement_revenue (extracting the campaign_id from utm_placement's
  // "{cid}_{placement}" format). The daily_metrics update then uses
  // gam_campaign_source_revenue as primary and falls back to
  // gam_placement_revenue for campaigns that didn't appear in utm_campaign
  // tags. That fallback is why Lovable's totals are higher — some
  // campaigns only show up in utm_placement tagging.
  //
  // We persist both:
  //   - utm_campaign rows  → gam_campaign_source_revenue (primary)
  //   - utm_placement rows → gam_placement_revenue with REAL campaign_id
  //                          (fallback)
  // The two writes never double-count downstream because the daily_metrics
  // update reads them as primary→fallback, not as a sum.
  const sourceByKey = new Map();    // (date, cid, source) → aggregate
  const placementByKey = new Map(); // (date, cid, placement) → aggregate
  for (const row of rows) {
    const dimVals = row.dimensionValues || [];
    const metricVals = row.metricValueGroups?.[0]?.primaryValues || [];
    if (dimVals.length < 2) continue;
    const dateStr = dimVals[0]?.stringValue || dimVals[0]?.intValue;
    const kvStr = dimVals[1]?.stringValue || '';
    const date = parseGamDate(dateStr);
    if (!date) continue;
    const kv = parseKeyValueDimension(kvStr);
    const { impressions, revenue } = readMetrics(metricVals);

    // Pass A: utm_campaign-tagged rows → primary campaign attribution.
    const cidFromCampaign = extractCampaignId(kv.utm_campaign);
    if (cidFromCampaign) {
      const source = (kv.utm_source || 'google').toLowerCase();
      const k = `${date}|${cidFromCampaign}|${source}`;
      const acc = sourceByKey.get(k) || { date, campaignId: cidFromCampaign, source, impressions: 0, revenue: 0 };
      acc.impressions += impressions;
      acc.revenue += revenue;
      sourceByKey.set(k, acc);
      continue; // utm_campaign and utm_placement rows are mutually exclusive
                // in GAM's KEY_VALUES_NAME output, so we don't double-write.
    }

    // Pass B: utm_placement-tagged rows → fallback campaign attribution.
    // Format is "{campaignid}_{placement_name}". We pull both out so the
    // row lands in gam_placement_revenue with a real campaign_id (not the
    // '__aggregate__' sentinel the site-level rollup uses).
    const cidFromPlacement = extractCampaignId(kv.utm_placement);
    if (cidFromPlacement) {
      const placementRaw = kv.utm_placement;
      const placementName = placementRaw.replace(new RegExp(`^${cidFromPlacement}[_\\-:]`), '');
      const k = `${date}|${cidFromPlacement}|${placementName || 'unknown'}`;
      const acc = placementByKey.get(k) || {
        date, campaignId: cidFromPlacement, placement: placementName || 'unknown',
        impressions: 0, revenue: 0,
      };
      acc.impressions += impressions;
      acc.revenue += revenue;
      placementByKey.set(k, acc);
    }
  }

  // Resolve site_id for this GAM account (needed to correctly detect GAM
  // network currency in updateDailyMetricsFromAttribution). Without this,
  // new rows land with site_id = NULL and currency falls back to 'USD',
  // causing ~5× revenue inflation for BRL-currency networks.
  let attributionSiteId = null;
  if (gamAccountId) {
    const siteRes = await pool.query(
      `SELECT id FROM public.sites WHERE gam_account_id = $1 LIMIT 1`,
      [gamAccountId],
    );
    attributionSiteId = siteRes.rows[0]?.id || null;
  }

  // Persist primary attribution (utm_campaign).
  let sourceWritten = 0;
  for (const r of sourceByKey.values()) {
    try {
      // gam_campaign_source_revenue has no unique constraint we can rely on
      // for upsert (PK on id + non-unique lookup index). Delete-then-insert
      // for the (user, date, campaign, source) tuple to avoid duplicates.
      await pool.query(
        `DELETE FROM public.gam_campaign_source_revenue
          WHERE user_id = $1 AND date = $2 AND campaign_id = $3 AND utm_source = $4`,
        [userId, r.date, r.campaignId, r.source],
      );
      await pool.query(
        `INSERT INTO public.gam_campaign_source_revenue
           (user_id, site_id, campaign_id, date, utm_source, revenue_usd, impressions)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [userId, attributionSiteId, r.campaignId, r.date, r.source, r.revenue, r.impressions],
      );
      sourceWritten++;
    } catch (e) {
      debug.push(`[campaign_source upsert err] ${r.campaignId} ${r.date}: ${e.message}`);
    }
  }

  // Persist fallback attribution (utm_placement → real campaign_id rows).
  // We resolve site_id by matching the placement string against the user's
  // site slug map so the fallback rows can still be filtered by site.
  const sitesRes = await pool.query(
    `SELECT id,
            lower(replace(split_part(regexp_replace(domain, '^https?://|/.*$', '', 'g'), '.', 1), '-', '')) AS slug
       FROM public.sites WHERE user_id = $1`,
    [userId],
  );
  const sites = sitesRes.rows
    .filter((s) => s.slug && s.slug.length > 2)
    .sort((a, b) => b.slug.length - a.slug.length);
  const resolveSiteId = (placement) => {
    const lower = String(placement || '').toLowerCase();
    for (const s of sites) if (lower.includes(s.slug)) return s.id;
    return null;
  };
  let placementWritten = 0;
  for (const r of placementByKey.values()) {
    try {
      const siteId = resolveSiteId(r.placement) ?? attributionSiteId;
      await pool.query(
        `INSERT INTO public.gam_placement_revenue
           (user_id, site_id, campaign_id, placement, date, revenue_usd, impressions)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (user_id, campaign_id, placement, date) DO UPDATE
           SET revenue_usd = EXCLUDED.revenue_usd,
               impressions = EXCLUDED.impressions,
               site_id = EXCLUDED.site_id`,
        [userId, siteId, r.campaignId, r.placement, r.date, r.revenue, r.impressions],
      );
      placementWritten++;
    } catch (e) {
      debug.push(`[placement_revenue upsert err] ${r.campaignId} ${r.date}: ${e.message}`);
    }
  }

  debug.push(`[utm_attribution] campaign_source=${sourceWritten}, placement_per_campaign=${placementWritten}`);
  return sourceWritten + placementWritten;
}

async function getUsdBrl() {
  // Same fallback chain used by generate-daily-snapshot — read cached FX from
  // exchange_rates, then live API, then hardcoded 5.05. We only need this to
  // convert per-campaign GAM revenue (USD) into BRL for daily_metrics.profit.
  try {
    const r = await pool.query(
      `SELECT rate FROM public.exchange_rates
        WHERE from_currency = 'USD' AND to_currency = 'BRL'`,
    );
    const v = Number(r.rows[0]?.rate);
    if (Number.isFinite(v) && v > 0) return v;
  } catch (_) { /* fall through */ }
  return 5.05;
}

async function updateDailyMetricsFromAttribution({ userId, dates, debug }) {
  // For each date in the sync window: read campaign-level GAM revenue from
  // gam_campaign_source_revenue (primary, utm_campaign tags), then for
  // campaigns missing from that set fall back to gam_placement_revenue rows
  // with a real campaign_id (utm_placement tags carry "{cid}_{placement}").
  // Write revenue/profit/roi/roas/ecpm back to daily_metrics. spend is
  // owned by google-ads-sync-campaigns and we never touch it here.
  const usdBrl = await getUsdBrl();

  let updated = 0;
  let viaSource = 0;
  let viaPlacementFallback = 0;
  let stillEmpty = 0;
  for (const date of dates) {
    // Primary: utm_campaign-tagged. Join sites to get the GAM network currency
    // per campaign — Brazilian networks report revenue in BRL (not USD) even
    // though the column is named revenue_usd.
    const srcRes = await pool.query(
      `SELECT g.campaign_id,
              SUM(g.revenue_usd) AS rev_usd,
              SUM(g.impressions) AS impr,
              COALESCE(MAX(s.gam_currency), 'USD') AS gam_currency
         FROM public.gam_campaign_source_revenue g
         LEFT JOIN public.sites s ON s.id = g.site_id
        WHERE g.user_id = $1 AND g.date = $2
        GROUP BY g.campaign_id`,
      [userId, date],
    );
    const revByCid = new Map(
      srcRes.rows.map((r) => [
        String(r.campaign_id),
        { rev: Number(r.rev_usd) || 0, source: 'source', currency: r.gam_currency || 'USD' },
      ]),
    );

    // Fallback: utm_placement-tagged rows with real campaign_id (not the
    // '__aggregate__' site-level sentinel).
    const placementRes = await pool.query(
      `SELECT g.campaign_id,
              SUM(g.revenue_usd) AS rev_usd,
              COALESCE(MAX(s.gam_currency), 'USD') AS gam_currency
         FROM public.gam_placement_revenue g
         LEFT JOIN public.sites s ON s.id = g.site_id
        WHERE g.user_id = $1 AND g.date = $2 AND g.campaign_id <> '__aggregate__'
        GROUP BY g.campaign_id`,
      [userId, date],
    );
    for (const r of placementRes.rows) {
      const cid = String(r.campaign_id);
      if (revByCid.has(cid)) continue; // already covered by primary
      revByCid.set(cid, { rev: Number(r.rev_usd) || 0, source: 'placement', currency: r.gam_currency || 'USD' });
    }

    const metricsRes = await pool.query(
      `SELECT id, campaign_id, spend, impressions FROM public.daily_metrics
        WHERE user_id = $1 AND date = $2`,
      [userId, date],
    );
    for (const m of metricsRes.rows) {
      const att = revByCid.get(String(m.campaign_id));
      if (!att) { stillEmpty++; continue; }
      if (att.source === 'source') viaSource++; else viaPlacementFallback++;

      // revenueNative is in the GAM network's local currency.
      // BRL networks store BRL in the revenue_usd column (historical naming
      // mismatch); we must NOT multiply by usdBrl for those.
      const revenueNative = att.rev;
      const spendBrl = Number(m.spend) || 0;
      let revenueBrl, revenueUsd;
      if (att.currency === 'BRL') {
        revenueBrl = revenueNative;
        revenueUsd = usdBrl > 0 ? revenueBrl / usdBrl : 0;
      } else {
        revenueUsd = revenueNative;
        revenueBrl = revenueNative * usdBrl;
      }
      const impressions = Number(m.impressions) || 0;
      const profit = revenueBrl - spendBrl;
      const roi = spendBrl > 0 ? (profit / spendBrl) * 100 : 0;
      const roas = spendBrl > 0 ? revenueBrl / spendBrl : 0;
      const ecpm = impressions > 0 ? (revenueBrl / impressions) * 1000 : 0;
      await pool.query(
        `UPDATE public.daily_metrics
            SET revenue = $1, profit = $2, roi = $3, roas = $4, ecpm = $5, updated_at = now()
          WHERE id = $6`,
        [revenueUsd, profit, roi, roas, ecpm, m.id],
      );
      updated++;
    }
    debug.push(`[utm_attribution] ${date}: src=${viaSource} placement_fallback=${viaPlacementFallback} empty=${stillEmpty}`);
  }
  return { updated, viaSource, viaPlacementFallback, stillEmpty };
}

function datesInRange(dateRange) {
  // Expand a buildDateRange() output back into individual YYYY-MM-DD strings.
  // For relative presets we just resolve "now" minus N days (in UTC).
  if (dateRange.fixed) {
    const out = [];
    const start = new Date(Date.UTC(dateRange.fixed.startDate.year, dateRange.fixed.startDate.month - 1, dateRange.fixed.startDate.day));
    const end = new Date(Date.UTC(dateRange.fixed.endDate.year, dateRange.fixed.endDate.month - 1, dateRange.fixed.endDate.day));
    for (let d = new Date(start); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
      out.push(d.toISOString().slice(0, 10));
    }
    return out;
  }
  const presetMap = { TODAY: 0, YESTERDAY: 1, LAST_7_DAYS: 7, LAST_14_DAYS: 14, LAST_30_DAYS: 30 };
  const days = presetMap[dateRange.relative] ?? 7;
  const out = [];
  const today = new Date();
  for (let i = days; i >= 0; i--) {
    const d = new Date(today.getTime() - i * 86400_000);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

async function handler(req, res, next) {
  const debug = [];
  try {
    const body = req.body || {};
    const datePreset = body.date_preset || 'LAST_7_DAYS';
    const from = body.from || null;
    const to = body.to || null;
    const gamAccountIdFilter = body.gam_account_id || null;

    const userId = req.auth.sub;

    // Load gam_accounts for this user.
    const params = [userId];
    let where = 'user_id = $1';
    if (gamAccountIdFilter) {
      params.push(gamAccountIdFilter);
      where += ` AND id = $${params.length}`;
    }
    const accountsRes = await pool.query(
      `SELECT id, network_code, account_name FROM public.gam_accounts WHERE ${where}`,
      params,
    );
    if (accountsRes.rowCount === 0) {
      return res.status(404).json({ error: 'Nenhuma conta GAM encontrada' });
    }

    const accessToken = await getAccessToken();
    const dateRange = buildDateRange(datePreset, from, to);

    const summary = [];
    let totalAttributionRows = 0;
    for (const acc of accountsRes.rows) {
      try {
        const reportRows = await runReport({
          networkCode: acc.network_code,
          accessToken,
          dateRange,
          dimensions: ['DATE', 'AD_UNIT_NAME'],
          debug,
        });
        const persisted = await persistRows({
          userId, gamAccountId: acc.id, rows: reportRows, debug,
        });

        // Phase 2: per-network KEY_VALUES_NAME report → campaign attribution.
        // GAM rejects the full 6-metric set against KEY_VALUES_NAME with a
        // CONSTRAINTS_INCOMPATIBILITY error, so we run three single-source
        // reports (AD_EXCHANGE, AD_SERVER, ADSENSE) the same way the original
        // Deno function does. The attribution helper merges by (date,
        // campaign_id, utm_source) so the duplicate dimension layout doesn't
        // double-count anything.
        let attribRows = [];
        const METRIC_GROUPS = [
          ['AD_EXCHANGE_IMPRESSIONS', 'AD_EXCHANGE_REVENUE'],
          ['AD_SERVER_IMPRESSIONS', 'AD_SERVER_REVENUE'],
          ['ADSENSE_IMPRESSIONS', 'ADSENSE_REVENUE'],
        ];
        for (const metrics of METRIC_GROUPS) {
          try {
            const groupRows = await runReport({
              networkCode: acc.network_code,
              accessToken,
              dateRange,
              dimensions: ['DATE', 'KEY_VALUES_NAME'],
              metrics,
              debug,
            });
            // Rewrite each row's primaryValues into the 6-slot shape our
            // parser expects (imp, rev, imp, rev, imp, rev) — placing the
            // active source in the correct slot pair and zeroing the rest.
            const slot = metrics[0].startsWith('AD_EXCHANGE') ? 0
              : metrics[0].startsWith('AD_SERVER') ? 1 : 2;
            for (const r of groupRows) {
              const orig = r.metricValueGroups?.[0]?.primaryValues || [];
              const padded = [
                { intValue: '0' }, { doubleValue: 0 },
                { intValue: '0' }, { doubleValue: 0 },
                { intValue: '0' }, { doubleValue: 0 },
              ];
              padded[slot * 2] = orig[0] || { intValue: '0' };
              padded[slot * 2 + 1] = orig[1] || { doubleValue: 0 };
              r.metricValueGroups = [{ primaryValues: padded }];
              attribRows.push(r);
            }
          } catch (e) {
            debug.push(`[${acc.network_code}/KEY_VALUES_NAME/${metrics[0]}] ${e.message}`);
          }
        }
        const attribWritten = await persistCampaignAttribution({
          userId, gamAccountId: acc.id, rows: attribRows, debug,
        });
        totalAttributionRows += attribWritten;

        // Viewability — separate DATE-only report, doesn't combine with the
        // KEY_VALUES_NAME / AD_UNIT_NAME ones because of GAM constraint
        // incompatibility. Merges measurable/viewable impressions into the
        // existing site_metrics_daily rows.
        let viewabilityRows = 0;
        try {
          viewabilityRows = await persistViewability({
            userId,
            networkCode: acc.network_code,
            accessToken,
            dateRange,
            debug,
          });
        } catch (e) {
          debug.push(`[${acc.network_code}] viewability uncaught: ${e.message}`);
        }

        // URL × KEY_VALUES_NAME → gam_url_revenue (Retenção / Push tab).
        // Populates per-URL revenue tagged by utm_source for the
        // "Retenção / Push" view in the dashboard.
        let urlRevenueRows = 0;
        try {
          urlRevenueRows = await persistGamUrlRevenue({
            userId,
            networkCode: acc.network_code,
            accessToken,
            dateRange,
            debug,
          });
        } catch (e) {
          debug.push(`[${acc.network_code}] gam_url_revenue uncaught: ${e.message}`);
        }

        summary.push({
          gam_account_id: acc.id, network_code: acc.network_code,
          account_name: acc.account_name,
          rows: reportRows.length, ...persisted,
          attribution_rows: attribRows.length,
          attribution_written: attribWritten,
          viewability_rows: viewabilityRows,
          url_revenue_rows: urlRevenueRows,
        });
      } catch (e) {
        summary.push({
          gam_account_id: acc.id, network_code: acc.network_code,
          error: e.message,
        });
      }
    }

    // After all networks have written their attribution rows, roll up by
    // campaign_id per date and write back into daily_metrics. This is what
    // makes the Campanhas table stop showing -100% ROI on every row.
    const dates = datesInRange(dateRange);
    const dmUpdate = await updateDailyMetricsFromAttribution({ userId, dates, debug });

    res.json({
      ok: true, date_preset: datePreset, from, to,
      accounts_processed: summary.length,
      attribution_rows_total: totalAttributionRows,
      daily_metrics_updated: dmUpdate.updated,
      daily_metrics_zero_attribution: dmUpdate.zeroes,
      summary,
      debug,
    });
  } catch (e) { next(e); }
}

module.exports = handler;

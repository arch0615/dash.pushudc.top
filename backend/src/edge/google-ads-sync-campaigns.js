// google-ads-sync-campaigns: pulls campaigns + daily metrics from Google Ads
// for every connected non-MCC account and upserts into `campaigns` and
// `daily_metrics`. Mirrors the legacy Deno function 1:1 with the Postgres
// adapter swapped in.
//
// Body:
//   {
//     date_preset?: TODAY | YESTERDAY | LAST_7_DAYS | LAST_14_DAYS | LAST_30_DAYS,
//     from?: "YYYY-MM-DD", to?: "YYYY-MM-DD",
//     account_ids?: string[]   // restrict to specific google_accounts.id
//   }
//
// Spend is stored in the account's native currency (no BRL conversion here —
// revenue conversion is the GAM sync's job). Preserves revenue/profit columns
// already on daily_metrics rows since we only upsert the spend-side fields.

const { pool } = require('../db');

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const DEV_TOKEN = process.env.GOOGLE_DEVELOPER_TOKEN;

const ALLOWED_PRESETS = new Set([
  'TODAY', 'YESTERDAY', 'LAST_7_DAYS', 'LAST_14_DAYS', 'LAST_30_DAYS',
]);

function buildDateClause(body) {
  const preset = body.date_preset && String(body.date_preset).toUpperCase();
  if (preset && ALLOWED_PRESETS.has(preset)) {
    return `segments.date DURING ${preset}`;
  }
  const from = body.from;
  const to = body.to;
  if (
    typeof from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(from) &&
    typeof to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(to)
  ) {
    return `segments.date BETWEEN '${from}' AND '${to}'`;
  }
  return 'segments.date DURING LAST_7_DAYS';
}

async function refreshAccessToken(refreshToken) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) {
    throw new Error(`refresh failed: ${JSON.stringify(j)}`);
  }
  return j.access_token;
}

async function gaqlSearch(customerId, accessToken, loginCustomerId, query) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'developer-token': DEV_TOKEN,
    'Content-Type': 'application/json',
  };
  if (loginCustomerId) headers['login-customer-id'] = loginCustomerId;
  const r = await fetch(
    `https://googleads.googleapis.com/v21/customers/${customerId}/googleAds:search`,
    { method: 'POST', headers, body: JSON.stringify({ query }) },
  );
  const j = await r.json();
  return { ok: r.ok, status: r.status, json: j };
}

function mapAdsStatusToAppStatus(gStatus) {
  const s = String(gStatus ?? 'ENABLED').toUpperCase();
  if (s === 'SUSPENDED') return 'suspended';
  if (s === 'CANCELED' || s === 'CLOSED') return 'canceled';
  return 'connected';
}

async function upsertChildAccount(userId, mccRow, customerClient) {
  const childCid = String(customerClient.id);
  const name = customerClient.descriptiveName ?? `Conta ${childCid}`;
  const appStatus = mapAdsStatusToAppStatus(customerClient.status);
  const r = await pool.query(
    `INSERT INTO public.google_accounts
       (user_id, customer_id, login_customer_id, manager_account_id,
        account_name, descriptive_name, currency, is_mcc, status,
        refresh_token, last_synced_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, false, $8, $9, now())
     ON CONFLICT (user_id, customer_id) DO UPDATE
       SET login_customer_id = EXCLUDED.login_customer_id,
           manager_account_id = EXCLUDED.manager_account_id,
           account_name = EXCLUDED.account_name,
           descriptive_name = EXCLUDED.descriptive_name,
           currency = EXCLUDED.currency,
           status = EXCLUDED.status,
           refresh_token = EXCLUDED.refresh_token,
           last_synced_at = now()
     RETURNING id`,
    [
      userId, childCid, mccRow.customer_id, mccRow.id,
      name, name, customerClient.currencyCode ?? null,
      appStatus, mccRow.refresh_token,
    ],
  );
  return r.rows[0]?.id;
}

async function upsertCampaign(userId, googleAccountId, info) {
  await pool.query(
    `INSERT INTO public.campaigns
       (user_id, google_account_id, campaign_id, name, status, channel_type,
        budget_micros, target_cpa_micros, final_urls)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (user_id, google_account_id, campaign_id) DO UPDATE
       SET name = EXCLUDED.name,
           status = EXCLUDED.status,
           channel_type = EXCLUDED.channel_type,
           budget_micros = EXCLUDED.budget_micros,
           target_cpa_micros = EXCLUDED.target_cpa_micros,
           final_urls = COALESCE(EXCLUDED.final_urls, public.campaigns.final_urls),
           updated_at = now()`,
    [
      userId, googleAccountId, info.campaign_id, info.name,
      String(info.status).toLowerCase(),
      info.channel,
      info.budget_micros, info.target_cpa_micros,
      info.final_urls && info.final_urls.length > 0 ? info.final_urls : null,
    ],
  );
}

async function upsertDailyMetric(userId, googleAccountId, row) {
  // Preserve revenue/profit/derived columns by only writing spend-side
  // fields on conflict — GAM sync owns revenue, profit/roi/roas are
  // recomputed by triggers (or downstream snapshot generators).
  await pool.query(
    `INSERT INTO public.daily_metrics
       (user_id, google_account_id, campaign_id, date,
        spend, clicks, impressions, conversions)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (user_id, google_account_id, campaign_id, date) DO UPDATE
       SET spend = EXCLUDED.spend,
           clicks = EXCLUDED.clicks,
           impressions = EXCLUDED.impressions,
           conversions = EXCLUDED.conversions,
           updated_at = now()`,
    [
      userId, googleAccountId, row.campaign_id, row.date,
      row.spend, row.clicks, row.impressions, row.conversions,
    ],
  );
}

async function handler(req, res, next) {
  try {
    if (!CLIENT_ID || !CLIENT_SECRET || !DEV_TOKEN) {
      return res.status(500).json({
        error: 'Secrets OAuth/Ads não configurados (GOOGLE_CLIENT_ID/CLIENT_SECRET/DEVELOPER_TOKEN)',
      });
    }
    const userId = req.auth.sub;
    const body = req.body || {};
    const dateClause = buildDateClause(body);
    const accountIds = Array.isArray(body.account_ids)
      ? body.account_ids.filter((id) => typeof id === 'string' && id.length > 0)
      : [];

    const accountsRes = await pool.query(
      `SELECT id, customer_id, refresh_token, is_mcc, account_name,
              descriptive_name, currency, login_customer_id
         FROM public.google_accounts
        WHERE user_id = $1 AND refresh_token IS NOT NULL`,
      [userId],
    );
    if (accountsRes.rowCount === 0) {
      return res.status(400).json({ error: 'Nenhuma conta Google Ads conectada. Conecte primeiro.' });
    }

    const summary = [];
    const debugLogs = [];

    const campaignQuery = `
      SELECT
        campaign.id,
        campaign.name,
        campaign.status,
        campaign.advertising_channel_type,
        campaign_budget.amount_micros,
        campaign.target_cpa.target_cpa_micros,
        campaign.maximize_conversions.target_cpa_micros,
        metrics.cost_micros,
        metrics.clicks,
        metrics.impressions,
        metrics.conversions,
        metrics.conversions_value,
        segments.date
      FROM campaign
      WHERE ${dateClause}
    `;
    // Separate query for final_urls — repeated field can't be combined with
    // metrics+segments in the same query without 400 INVALID_ARGUMENT. Use
    // ad_group_ad.final_urls instead of campaign.final_urls because the
    // campaign-level field isn't queryable in v21 for many campaign types
    // (Performance Max, App, Shopping). Aggregating ad-level final URLs
    // up to the campaign covers all campaign types.
    const finalUrlsQuery = `
      SELECT campaign.id, ad_group_ad.ad.final_urls
      FROM ad_group_ad
      WHERE ad_group_ad.status != 'REMOVED'
        AND ad_group.status != 'REMOVED'
        AND campaign.status != 'REMOVED'
    `;

    for (const root of accountsRes.rows) {
      try {
        const accessToken = await refreshAccessToken(root.refresh_token);
        let leafAccounts = [];

        if (root.is_mcc) {
          const childQuery = `
            SELECT customer_client.id, customer_client.descriptive_name,
                   customer_client.currency_code, customer_client.manager,
                   customer_client.status, customer_client.level
              FROM customer_client
             WHERE customer_client.manager = FALSE`;
          const cRes = await gaqlSearch(root.customer_id, accessToken, root.customer_id, childQuery);
          debugLogs.push(`MCC ${root.customer_id} listChildren status=${cRes.status}`);
          if (!cRes.ok) {
            summary.push({ account: root.customer_id, error: `list children failed: ${JSON.stringify(cRes.json)}` });
            continue;
          }
          const childRows = cRes.json.results ?? [];
          for (const r of childRows) {
            const childId = await upsertChildAccount(userId, root, r.customerClient);
            if (childId) {
              leafAccounts.push({
                id: childId,
                customer_id: String(r.customerClient.id),
                login_customer_id: root.customer_id,
                name: r.customerClient.descriptiveName ?? `Conta ${r.customerClient.id}`,
                currency: r.customerClient.currencyCode ?? null,
              });
            }
          }
        } else {
          leafAccounts = [{
            id: root.id,
            customer_id: root.customer_id,
            login_customer_id: root.login_customer_id,
            name: root.account_name ?? root.descriptive_name ?? root.customer_id,
            currency: root.currency,
          }];
        }

        // Filter leaves to the operator's selection (when sent) to avoid
        // hitting the API for accounts the UI didn't ask about.
        const rootSelected = accountIds.includes(root.id);
        if (accountIds.length > 0 && !rootSelected) {
          leafAccounts = leafAccounts.filter((l) => accountIds.includes(l.id));
        }

        let totalCampaigns = 0;
        let totalMetrics = 0;
        const accountResults = [];

        for (const leaf of leafAccounts) {
          try {
            const camRes = await gaqlSearch(
              leaf.customer_id, accessToken, leaf.login_customer_id, campaignQuery,
            );
            debugLogs.push(
              `Account ${leaf.customer_id} campaigns status=${camRes.status} results=${camRes.json?.results?.length ?? 0}`,
            );
            if (!camRes.ok) {
              accountResults.push({
                customer_id: leaf.customer_id,
                name: leaf.name,
                error: camRes.json?.error?.message ?? JSON.stringify(camRes.json),
              });
              continue;
            }

            const results = camRes.json.results ?? [];

            // Second query: campaign.final_urls (REPEATED field, can't be
            // combined with metrics+segments in one call). Build a
            // cid→finalUrls map and merge into the campaign upsert below.
            const finalUrlsByCid = new Map();
            try {
              const fuRes = await gaqlSearch(
                leaf.customer_id, accessToken, leaf.login_customer_id, finalUrlsQuery,
              );
              if (fuRes.ok) {
                // Aggregate ad-level final URLs back up to the campaign,
                // keeping the most-seen URL as the canonical one (first
                // hit wins for ties).
                for (const r of fuRes.json.results ?? []) {
                  const cid = String(r.campaign?.id ?? '');
                  const urls = Array.isArray(r.adGroupAd?.ad?.finalUrls)
                    ? r.adGroupAd.ad.finalUrls.filter((u) => typeof u === 'string' && u.length > 0)
                    : [];
                  if (cid && urls.length > 0 && !finalUrlsByCid.has(cid)) {
                    finalUrlsByCid.set(cid, urls);
                  }
                }
              } else {
                debugLogs.push(`Account ${leaf.customer_id} final_urls err=${fuRes.status} ${JSON.stringify(fuRes.json).slice(0, 200)}`);
              }
            } catch (e) {
              debugLogs.push(`Account ${leaf.customer_id} final_urls threw: ${e.message}`);
            }

            const uniqueCampaigns = new Map();
            for (const r of results) {
              const budgetMicros = r.campaignBudget?.amountMicros
                ? Number(r.campaignBudget.amountMicros) : null;
              const cpaMicros = r.campaign?.targetCpa?.targetCpaMicros
                ? Number(r.campaign.targetCpa.targetCpaMicros)
                : (r.campaign?.maximizeConversions?.targetCpaMicros
                  ? Number(r.campaign.maximizeConversions.targetCpaMicros)
                  : null);
              const finalUrls = finalUrlsByCid.get(String(r.campaign.id)) ?? [];
              uniqueCampaigns.set(r.campaign.id, {
                campaign_id: r.campaign.id,
                name: r.campaign.name,
                status: r.campaign.status,
                channel: r.campaign.advertisingChannelType ?? 'DISPLAY',
                budget_micros: budgetMicros,
                target_cpa_micros: cpaMicros,
                final_urls: finalUrls,
              });
            }
            for (const info of uniqueCampaigns.values()) {
              try {
                await upsertCampaign(userId, leaf.id, info);
                totalCampaigns++;
              } catch (e) {
                debugLogs.push(`campaigns upsert err ${leaf.customer_id} ${info.campaign_id}: ${e.message}`);
              }
            }

            for (const r of results) {
              const spend = Number(r.metrics?.costMicros ?? 0) / 1_000_000;
              const row = {
                campaign_id: r.campaign.id,
                date: r.segments.date,
                spend,
                clicks: Number(r.metrics?.clicks ?? 0),
                impressions: Number(r.metrics?.impressions ?? 0),
                conversions: Number(r.metrics?.conversions ?? 0),
              };
              try {
                await upsertDailyMetric(userId, leaf.id, row);
                totalMetrics++;
              } catch (e) {
                debugLogs.push(`metrics upsert err ${leaf.customer_id} ${row.campaign_id} ${row.date}: ${e.message}`);
              }
            }

            accountResults.push({
              customer_id: leaf.customer_id,
              name: leaf.name,
              campaigns: uniqueCampaigns.size,
              metric_rows: results.length,
            });
          } catch (e) {
            accountResults.push({
              customer_id: leaf.customer_id,
              name: leaf.name,
              error: String(e?.message || e),
            });
          }
        }

        summary.push({
          root_account: root.customer_id,
          is_mcc: root.is_mcc,
          leaf_count: leafAccounts.length,
          total_campaigns_synced: totalCampaigns,
          total_metric_rows: totalMetrics,
          accounts: accountResults,
        });
      } catch (e) {
        summary.push({ root_account: root.customer_id, error: String(e?.message || e) });
      }
    }

    res.json({ ok: true, summary, debug: debugLogs });
  } catch (e) { next(e); }
}

module.exports = handler;

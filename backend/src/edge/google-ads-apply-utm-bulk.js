// google-ads-apply-utm-bulk — sets the canonical UTM suffix on every
// campaign (optionally filtered by account_ids / campaign_ids) so the
// downstream GAM attribution path (see persistCampaignAttribution in
// gam-sync-revenue) can match revenue back to the source campaign.
//
// Body:
//   account_ids[]   — restrict to specific google_accounts.id values
//   campaign_ids[]  — restrict to specific campaign_id strings
//
// Uses partialFailure so one bad campaign doesn't abort the whole batch.

const { pool } = require('../db');

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const DEV_TOKEN = process.env.GOOGLE_DEVELOPER_TOKEN;

const SUFFIX = [
  'utm_source=google',
  'utm_campaign={campaignid}',
  'utm_adgroup={adgroupid}',
  'utm_content={creative}',
  'utm_placement={campaignid}_{placement}',
].join('&');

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
  if (!r.ok || !j.access_token) throw new Error(`refresh failed: ${JSON.stringify(j)}`);
  return j.access_token;
}

async function handler(req, res, next) {
  try {
    if (!CLIENT_ID || !CLIENT_SECRET || !DEV_TOKEN) {
      return res.status(500).json({ error: 'Secrets OAuth/Ads não configurados' });
    }
    const userId = req.auth?.sub;
    if (!userId) return res.status(401).json({ error: 'Login obrigatório' });

    const body = req.body || {};
    const accountIds = Array.isArray(body.account_ids) ? body.account_ids.map(String) : [];
    const campaignIds = Array.isArray(body.campaign_ids) ? body.campaign_ids.map(String) : [];

    const params = [userId];
    let where = 'user_id = $1';
    if (accountIds.length) {
      params.push(accountIds);
      where += ` AND google_account_id = ANY($${params.length}::uuid[])`;
    }
    if (campaignIds.length) {
      params.push(campaignIds);
      where += ` AND campaign_id = ANY($${params.length}::text[])`;
    }
    const campsRes = await pool.query(
      `SELECT campaign_id, name, google_account_id FROM public.campaigns WHERE ${where}`,
      params,
    );
    const campaigns = campsRes.rows;
    if (campaigns.length === 0) return res.status(404).json({ error: 'Nenhuma campanha encontrada' });

    // Bucket campaigns by their parent google_account so we can issue one
    // mutate batch per account (Google Ads API is per-customer scoped).
    const byAcc = new Map();
    for (const c of campaigns) {
      if (!c.google_account_id) continue;
      const list = byAcc.get(c.google_account_id) ?? [];
      list.push(c);
      byAcc.set(c.google_account_id, list);
    }

    let totalOk = 0;
    let totalFail = 0;
    const errors = [];

    for (const [accId, camps] of byAcc) {
      const accRes = await pool.query(
        `SELECT customer_id, refresh_token, login_customer_id, account_name
           FROM public.google_accounts WHERE id = $1`,
        [accId],
      );
      const acc = accRes.rows[0];
      if (!acc?.refresh_token) {
        totalFail += camps.length;
        errors.push({ account_id: accId, error: 'sem refresh_token' });
        continue;
      }

      let accessToken;
      try {
        accessToken = await refreshAccessToken(acc.refresh_token);
      } catch (e) {
        totalFail += camps.length;
        errors.push({ account: acc.account_name, error: 'refresh failed' });
        continue;
      }

      const headers = {
        Authorization: `Bearer ${accessToken}`,
        'developer-token': DEV_TOKEN,
        'Content-Type': 'application/json',
      };
      if (acc.login_customer_id) headers['login-customer-id'] = acc.login_customer_id;

      // Chunk to keep each mutate call under Google's payload limit.
      const CHUNK = 100;
      for (let i = 0; i < camps.length; i += CHUNK) {
        const slice = camps.slice(i, i + CHUNK);
        const mutateBody = {
          operations: slice.map((c) => ({
            update: {
              resourceName: `customers/${acc.customer_id}/campaigns/${c.campaign_id}`,
              finalUrlSuffix: SUFFIX,
            },
            updateMask: 'final_url_suffix',
          })),
          partialFailure: true,
        };
        const r = await fetch(
          `https://googleads.googleapis.com/v21/customers/${acc.customer_id}/campaigns:mutate`,
          { method: 'POST', headers, body: JSON.stringify(mutateBody) },
        );
        const j = await r.json();
        if (!r.ok) {
          totalFail += slice.length;
          errors.push({
            account: acc.account_name,
            error: j?.error?.message ?? JSON.stringify(j).slice(0, 300),
          });
          continue;
        }
        const results = j.results ?? [];
        const partial = j.partialFailureError;
        const failedIdx = new Set();
        if (partial?.details) {
          for (const d of partial.details) {
            for (const err of d.errors ?? []) {
              const idx = err?.location?.fieldPathElements?.[0]?.index;
              if (typeof idx === 'number') failedIdx.add(idx);
            }
          }
          errors.push({ account: acc.account_name, partial: partial.message });
        }
        totalOk += results.length - failedIdx.size;
        totalFail += failedIdx.size;
      }
    }

    try {
      await pool.query(
        `INSERT INTO public.automation_actions
           (user_id, campaign_id, action_type, payload, status, executed_at, error)
         VALUES ($1, 'BULK', 'apply_utm_bulk', $2, $3, now(), $4)`,
        [
          userId,
          JSON.stringify({ suffix: SUFFIX, total: campaigns.length, ok: totalOk, fail: totalFail }),
          totalFail === 0 ? 'executed' : 'partial',
          errors.length ? JSON.stringify(errors).slice(0, 1000) : null,
        ],
      );
    } catch (e) {
      console.error('[apply-utm-bulk] failed to log', e.message);
    }

    res.json({ ok: true, total: campaigns.length, success: totalOk, failed: totalFail, suffix: SUFFIX, errors });
  } catch (e) { next(e); }
}

module.exports = handler;

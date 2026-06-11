// google-ads-list-accounts: refreshes the list of child accounts for an
// already-connected MCC. Uses the stored refresh_token to mint an access
// token and queries customer_client GAQL.
//
// Body: { manager_account_id?: uuid } — if absent, refresh all user's MCCs.

const { pool } = require('../db');

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const DEV_TOKEN = process.env.GOOGLE_DEVELOPER_TOKEN;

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
    const err = new Error(`refresh failed: ${j.error || r.status}`);
    err.detail = j;
    throw err;
  }
  return j.access_token;
}

async function handler(req, res, next) {
  try {
    if (!CLIENT_ID || !CLIENT_SECRET || !DEV_TOKEN) {
      return res.status(500).json({ error: 'Secrets OAuth/Ads não configurados' });
    }
    const userId = req.auth.sub;
    const body = req.body || {};

    const params = [userId];
    let where = 'user_id = $1 AND is_mcc = true AND refresh_token IS NOT NULL';
    if (body.manager_account_id) {
      params.push(body.manager_account_id);
      where += ` AND id = $${params.length}`;
    }
    const managersRes = await pool.query(
      `SELECT id, customer_id, refresh_token, account_name FROM public.google_accounts WHERE ${where}`,
      params,
    );
    if (managersRes.rowCount === 0) {
      return res.status(404).json({ error: 'Nenhum MCC conectado encontrado' });
    }

    const summary = [];
    for (const mgr of managersRes.rows) {
      try {
        const accessToken = await refreshAccessToken(mgr.refresh_token);
        const query = `
          SELECT customer_client.id,
                 customer_client.descriptive_name,
                 customer_client.currency_code,
                 customer_client.manager,
                 customer_client.status,
                 customer_client.level
            FROM customer_client
           WHERE customer_client.status = 'ENABLED'
             AND customer_client.manager = FALSE`;
        const searchRes = await fetch(
          `https://googleads.googleapis.com/v21/customers/${mgr.customer_id}/googleAds:search`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'developer-token': DEV_TOKEN,
              'login-customer-id': mgr.customer_id,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ query }),
          },
        );
        const searchJson = await searchRes.json();
        if (!searchRes.ok) {
          summary.push({
            manager: mgr.customer_id,
            synced: 0,
            error: searchJson?.error?.message ?? 'search failed',
          });
          continue;
        }

        const rows = searchJson.results || [];
        let synced = 0;
        for (const r of rows) {
          const cc = r.customerClient;
          const childCid = String(cc.id);
          try {
            await pool.query(
              `INSERT INTO public.google_accounts
                 (user_id, customer_id, login_customer_id, manager_account_id,
                  account_name, descriptive_name, currency, is_mcc, status,
                  refresh_token, last_synced_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, false, 'connected', $8, now())
               ON CONFLICT (user_id, customer_id) DO UPDATE
                 SET login_customer_id = EXCLUDED.login_customer_id,
                     manager_account_id = EXCLUDED.manager_account_id,
                     account_name = EXCLUDED.account_name,
                     descriptive_name = EXCLUDED.descriptive_name,
                     currency = EXCLUDED.currency,
                     status = 'connected',
                     refresh_token = EXCLUDED.refresh_token,
                     last_synced_at = now()`,
              [
                req.auth.sub, childCid, mgr.customer_id, mgr.id,
                cc.descriptiveName ?? `Conta ${childCid}`,
                cc.descriptiveName ?? null,
                cc.currencyCode ?? null,
                mgr.refresh_token,
              ],
            );
            synced++;
          } catch (e) {
            console.error('[list-accounts] upsert failed', childCid, e.message);
          }
        }
        summary.push({ manager: mgr.customer_id, synced });
      } catch (e) {
        summary.push({ manager: mgr.customer_id, synced: 0, error: String(e?.message || e) });
      }
    }

    res.json({ ok: true, summary });
  } catch (e) { next(e); }
}

module.exports = handler;

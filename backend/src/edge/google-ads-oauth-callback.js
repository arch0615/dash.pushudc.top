// google-ads-oauth-callback: exchange authorization code for tokens, list
// the accessible Google Ads customers, and persist them in google_accounts.
//
// Stores refresh_token in plaintext at google_accounts.refresh_token. Legacy
// SQLite used to encrypt these with AES-256-GCM; the new architecture relies
// on Postgres role-level access control instead (only the ad_genius PG user
// can read this column).
//
// Body: { code, redirect_uri, account_name?: string }

const { pool } = require('../db');

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const DEV_TOKEN = process.env.GOOGLE_DEVELOPER_TOKEN;

async function gaqlSearch(loginCid, targetCid, accessToken, query) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'developer-token': DEV_TOKEN,
    'Content-Type': 'application/json',
  };
  if (loginCid) headers['login-customer-id'] = loginCid;
  const r = await fetch(
    `https://googleads.googleapis.com/v21/customers/${targetCid}/googleAds:search`,
    { method: 'POST', headers, body: JSON.stringify({ query }) },
  );
  const j = await r.json();
  if (!r.ok) console.error(`[oauth gaql] ${targetCid} (login=${loginCid}) failed`, r.status, JSON.stringify(j));
  return { ok: r.ok, status: r.status, json: j };
}

async function handler(req, res, next) {
  try {
    const body = req.body || {};
    const { code, redirect_uri } = body;
    if (!code || !redirect_uri) {
      return res.status(400).json({ error: 'code e redirect_uri obrigatórios' });
    }
    if (!CLIENT_ID || !CLIENT_SECRET || !DEV_TOKEN) {
      return res.status(500).json({
        error: 'Secrets OAuth/Ads não configurados (GOOGLE_CLIENT_ID/CLIENT_SECRET/DEVELOPER_TOKEN)',
      });
    }

    // 1) Exchange authorization code for tokens.
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri,
        grant_type: 'authorization_code',
      }),
    });
    const tokens = await tokenRes.json();
    if (!tokenRes.ok || !tokens.refresh_token || !tokens.access_token) {
      return res.status(400).json({
        error: `OAuth falhou: ${tokens?.error ?? '?'} - ${tokens?.error_description ?? JSON.stringify(tokens)}`,
        detail: tokens,
      });
    }

    // 2) List accessible customers.
    const listRes = await fetch(
      'https://googleads.googleapis.com/v21/customers:listAccessibleCustomers',
      {
        headers: {
          Authorization: `Bearer ${tokens.access_token}`,
          'developer-token': DEV_TOKEN,
        },
      },
    );
    const listJson = await listRes.json();
    if (!listRes.ok) {
      return res.status(400).json({
        error: `Falhou ao listar customers: ${listJson?.error?.message ?? JSON.stringify(listJson)}`,
        detail: listJson,
      });
    }
    const resourceNames = listJson.resourceNames ?? [];
    const customerIds = resourceNames.map((r) => r.split('/')[1]);

    // 3) Resolve user_id from JWT (req.auth set by attachAuth middleware).
    const userId = req.auth?.sub || null;

    // 4) For each accessible customer: fetch details and expand MCC sub-accounts.
    const enriched = [];
    for (const cid of customerIds) {
      const det = await gaqlSearch(
        null, cid, tokens.access_token,
        'SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.manager FROM customer',
      );
      const row = det.json?.results?.[0]?.customer;
      const selfName = row?.descriptiveName ?? `Conta ${cid}`;
      const selfCurrency = row?.currencyCode ?? null;
      const selfIsMcc = !!row?.manager;
      enriched.push({
        cid, name: selfName, currency: selfCurrency,
        isMcc: selfIsMcc, loginCustomerId: null,
      });

      if (selfIsMcc) {
        const exp = await gaqlSearch(
          cid, cid, tokens.access_token,
          `SELECT customer_client.id, customer_client.descriptive_name, customer_client.currency_code,
                  customer_client.manager, customer_client.status, customer_client.level
             FROM customer_client
            WHERE customer_client.status = 'ENABLED' AND customer_client.manager = FALSE`,
        );
        const results = exp.json?.results ?? [];
        for (const r of results) {
          const cc = r.customerClient;
          if (!cc || cc.manager) continue;
          const subId = String(cc.id);
          if (subId === cid) continue;
          enriched.push({
            cid: subId,
            name: cc.descriptiveName ?? `Conta ${subId}`,
            currency: cc.currencyCode ?? null,
            isMcc: !!cc.manager,
            loginCustomerId: cid,
          });
        }
      }
    }

    // 5) Persist (skip if not logged in — Auth.tsx supports a guest flow that
    //    just shows the customer list without saving).
    let savedCount = 0;
    if (userId && enriched.length > 0) {
      for (const c of enriched) {
        try {
          await pool.query(
            `INSERT INTO public.google_accounts
               (user_id, customer_id, account_name, descriptive_name, currency,
                is_mcc, login_customer_id, refresh_token, status, last_synced_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'connected', now())
             ON CONFLICT (user_id, customer_id) DO UPDATE
               SET account_name = EXCLUDED.account_name,
                   descriptive_name = EXCLUDED.descriptive_name,
                   currency = EXCLUDED.currency,
                   is_mcc = EXCLUDED.is_mcc,
                   login_customer_id = EXCLUDED.login_customer_id,
                   refresh_token = EXCLUDED.refresh_token,
                   status = 'connected',
                   last_synced_at = now()`,
            [
              userId, c.cid, c.name, c.name, c.currency,
              c.isMcc, c.loginCustomerId, tokens.refresh_token,
            ],
          );
          savedCount++;
        } catch (e) {
          console.error('[oauth-callback] upsert error', c.cid, e.message);
        }
      }
    }

    res.json({
      ok: true,
      accessible_customers: enriched,
      saved_count: savedCount,
      requires_login: !userId,
      message: userId
        ? `Conectado. ${savedCount} conta(s) salva(s). Agora clique em "Sincronizar campanhas".`
        : 'Token recebido, mas é preciso estar logado para salvar.',
    });
  } catch (e) { next(e); }
}

module.exports = handler;

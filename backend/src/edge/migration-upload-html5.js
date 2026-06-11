// Recebe um ZIP HTML5, sobe como MEDIA_BUNDLE asset na conta destino do Google
// Ads, cria o ad pendente. Port from supabase/functions/migration-upload-html5.
//
// Body: { pending_ad_id, zip_base64 (with or without data: prefix), zip_filename? }
//
// Storage difference: Lovable wrote the original ZIP to supabase storage
// `html5-bundles/{user}/{pending}/{file}`. We write to local disk under
// `/var/lib/ad-genius/html5-bundles/{user}/{pending}/{file}` so the file
// stays accessible without depending on Supabase storage.

const fs = require('fs');
const path = require('path');
const { pool } = require('../db');

const STORAGE_ROOT = process.env.HTML5_BUNDLE_DIR || '/var/lib/ad-genius/html5-bundles';

async function refreshAccessToken(refreshToken) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`oauth: ${JSON.stringify(j)}`);
  return j.access_token;
}

async function handler(req, res) {
  try {
    const userId = req.auth.sub;
    const body = req.body || {};
    if (!body.pending_ad_id || !body.zip_base64) {
      return res.status(400).json({ error: 'campos obrigatórios: pending_ad_id, zip_base64' });
    }

    const pendingRes = await pool.query(
      `SELECT * FROM public.migration_pending_ads WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [body.pending_ad_id, userId],
    );
    const pending = pendingRes.rows[0];
    if (!pending) return res.status(404).json({ error: 'pending ad não encontrado' });
    if (pending.status === 'uploaded') return res.status(400).json({ error: 'anúncio já foi recriado' });

    const dstRes = await pool.query(
      `SELECT id, customer_id, refresh_token, login_customer_id, is_mcc, account_name
         FROM public.google_accounts WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [pending.destination_google_account_id, userId],
    );
    const dstAcc = dstRes.rows[0];
    if (!dstAcc?.refresh_token) return res.status(400).json({ error: 'conta destino sem refresh_token' });
    if (dstAcc.is_mcc) {
      const msg = `A conta destino "${dstAcc.account_name || dstAcc.customer_id}" é uma MCC (manager). Escolha uma conta-filha como destino.`;
      await pool.query(
        `UPDATE public.migration_pending_ads SET status = 'failed', reason = $1 WHERE id = $2`,
        [msg, pending.id],
      );
      return res.status(400).json({ error: msg });
    }

    // Decode base64
    const b64 = body.zip_base64.includes(',') ? body.zip_base64.split(',')[1] : body.zip_base64;
    const approxBytes = Math.floor((b64.length * 3) / 4);
    if (approxBytes > 12 * 1024 * 1024) return res.status(400).json({ error: 'ZIP muito grande (limite 12MB)' });

    // Persist to disk for audit / future re-upload.
    const filename = String(body.zip_filename || `bundle-${Date.now()}.zip`).replace(/[^a-zA-Z0-9._-]/g, '_');
    const relDir = path.join(userId, pending.id);
    const fullDir = path.join(STORAGE_ROOT, relDir);
    const relPath = path.join(relDir, filename);
    const fullPath = path.join(STORAGE_ROOT, relPath);
    try {
      fs.mkdirSync(fullDir, { recursive: true });
      fs.writeFileSync(fullPath, Buffer.from(b64, 'base64'));
    } catch (e) { console.error('[migration-upload-html5] storage write error', e.message); }

    const accessToken = await refreshAccessToken(dstAcc.refresh_token);
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      'developer-token': process.env.GOOGLE_ADS_DEVELOPER_TOKEN,
      'Content-Type': 'application/json',
    };
    if (dstAcc.login_customer_id) headers['login-customer-id'] = dstAcc.login_customer_id;

    // Resolve the operating customer from destination_ad_group_resource — it
    // may differ from dstAcc.customer_id if the destination was remapped.
    const agResource = String(pending.destination_ad_group_resource || '');
    const m = agResource.match(/^customers\/(\d+)\/adGroups\//);
    const operatingCustomerId = m?.[1] || pending.destination_customer_id || dstAcc.customer_id;
    const apiBase = `https://googleads.googleapis.com/v21/customers/${operatingCustomerId}`;

    // Sanity check ad_group/campaign aren't REMOVED.
    try {
      const agId = agResource.split('/').pop();
      const sr = await fetch(`${apiBase}/googleAds:search`, {
        method: 'POST', headers,
        body: JSON.stringify({
          query: `SELECT ad_group.id, ad_group.status, campaign.status FROM ad_group WHERE ad_group.id = ${agId}`,
        }),
      });
      const sj = await sr.json();
      const row = sj?.results?.[0];
      const agStatus = row?.adGroup?.status;
      const campStatus = row?.campaign?.status;
      if (!row || agStatus === 'REMOVED' || campStatus === 'REMOVED') {
        const msg = !row
          ? 'ad group destino não encontrado (foi removido?)'
          : `ad group ou campanha destino está REMOVED (ad_group=${agStatus}, campaign=${campStatus}).`;
        await pool.query(
          `UPDATE public.migration_pending_ads SET status = 'failed', reason = $1 WHERE id = $2`,
          [msg, pending.id],
        );
        return res.status(400).json({ error: msg });
      }
    } catch (e) { console.error('[migration-upload-html5] ad_group validation error', e.message); }

    // 1. Create MEDIA_BUNDLE asset
    const assetRes = await fetch(`${apiBase}/assets:mutate`, {
      method: 'POST', headers,
      body: JSON.stringify({
        operations: [{
          create: {
            name: pending.source_ad_name ? `${pending.source_ad_name}-${Date.now()}` : `html5-${Date.now()}`,
            type: 'MEDIA_BUNDLE',
            mediaBundleAsset: { data: b64 },
          },
        }],
        partialFailure: false,
      }),
    });
    const assetJ = await assetRes.json();
    if (!assetRes.ok || !assetJ?.results?.[0]?.resourceName) {
      const msg = assetJ?.error?.details?.[0]?.errors?.[0]?.message || assetJ?.error?.message || JSON.stringify(assetJ);
      await pool.query(
        `UPDATE public.migration_pending_ads SET reason = $1 WHERE id = $2`,
        [`falha asset: ${msg}`, pending.id],
      );
      return res.status(500).json({ error: `falha criando asset MEDIA_BUNDLE: ${msg}` });
    }
    const newAssetRn = assetJ.results[0].resourceName;

    // 2. Create adGroupAd with displayUploadAd
    const adRes = await fetch(`${apiBase}/adGroupAds:mutate`, {
      method: 'POST', headers,
      body: JSON.stringify({
        operations: [{
          create: {
            adGroup: pending.destination_ad_group_resource,
            status: 'ENABLED',
            ad: {
              name: pending.source_ad_name || `html5-migrated-${Date.now()}`,
              finalUrls: [pending.final_url],
              ...(pending.final_url_suffix ? { finalUrlSuffix: pending.final_url_suffix } : {}),
              displayUploadAd: {
                displayUploadProductType: pending.display_upload_product_type || 'HTML5_UPLOAD_AD',
                mediaBundle: { asset: newAssetRn },
              },
            },
          },
        }],
        partialFailure: false,
      }),
    });
    const adJ = await adRes.json();
    if (!adRes.ok || !adJ?.results?.[0]?.resourceName) {
      const rawMsg = adJ?.error?.details?.[0]?.errors?.[0]?.message || adJ?.error?.message || JSON.stringify(adJ);
      const errCode = adJ?.error?.details?.[0]?.errors?.[0]?.errorCode || {};
      const isRemoved = /not allowed for removed resources/i.test(rawMsg);
      const friendly = `Google Ads erro [${adRes.status}]: ${rawMsg}`;
      await pool.query(
        `UPDATE public.migration_pending_ads
            SET status = 'failed', reason = $1, zip_storage_path = $2
          WHERE id = $3`,
        [`asset criado mas ad falhou: ${friendly}`, relPath, pending.id],
      );
      return res.status(400).json({
        error: friendly,
        raw: rawMsg,
        google_error_code: errCode,
        operating_customer_id: operatingCustomerId,
        dst_customer_id: dstAcc.customer_id,
        login_customer_id: dstAcc.login_customer_id,
        ad_group_resource: pending.destination_ad_group_resource,
        asset_resource: newAssetRn,
        removed_destination: isRemoved,
      });
    }

    await pool.query(
      `UPDATE public.migration_pending_ads
          SET status = 'uploaded', zip_storage_path = $1, uploaded_ad_resource = $2,
              resolved_at = now(), reason = NULL
        WHERE id = $3`,
      [relPath, adJ.results[0].resourceName, pending.id],
    );

    res.json({ ok: true, ad_resource: adJ.results[0].resourceName, asset_resource: newAssetRn });
  } catch (e) {
    console.error('[migration-upload-html5]', e);
    res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
}

module.exports = handler;

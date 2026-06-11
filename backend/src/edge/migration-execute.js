// Migra (duplica) uma campanha DISPLAY de uma conta Google Ads para outra,
// trocando a Final URL manualmente. Suporta cross-account (re-upload de
// imagens). Nova campanha entra PAUSED no Funil Inteligente. Port from
// supabase/functions/migration-execute/index.ts (1154 lines TS).
//
// Body: {
//   source_campaign_id, source_google_account_id,
//   destination_google_account_id, destination_site_id, final_url,
//   tracking_template?, final_url_suffix?, name_suffix?, initial_budget?
// }

const fs = require('fs');
const path = require('path');
const { pool } = require('../db');

const HTML5_DIR = process.env.HTML5_BUNDLE_DIR || '/var/lib/ad-genius/html5-bundles';

// ============== HELPERS ==============

async function getAccessToken(refreshToken) {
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
  if (!r.ok) throw new Error(`refresh failed: ${JSON.stringify(j)}`);
  return j.access_token;
}

function buildHeaders(token, loginCid) {
  const h = {
    Authorization: `Bearer ${token}`,
    'developer-token': process.env.GOOGLE_ADS_DEVELOPER_TOKEN,
    'Content-Type': 'application/json',
  };
  if (loginCid) h['login-customer-id'] = loginCid;
  return h;
}

function extractError(j) {
  if (!j) return '';
  return j?.error?.details?.[0]?.errors?.[0]?.message || j?.error?.message || JSON.stringify(j);
}

function clean(o) {
  for (const k of Object.keys(o)) {
    const v = o[k];
    if (v === undefined || v === null || (Array.isArray(v) && v.length === 0)) delete o[k];
  }
  return o;
}

function fieldPath(parts) {
  if (!Array.isArray(parts)) return null;
  return parts.map((p) => p?.index !== undefined ? `${p.fieldName}[${p.index}]` : p?.fieldName).filter(Boolean).join('.') || null;
}

function normalizeGoogleErrors(err, contexts = [], baseIndex = 0) {
  const details = err?.error?.details || err?.details || [];
  const out = [];
  for (const d of details) {
    for (const e of d?.errors || []) {
      const operationIndex = Number(e?.location?.fieldPathElements?.find((p) => p?.fieldName === 'operations')?.index ?? NaN);
      const localIndex = Number.isFinite(operationIndex) ? operationIndex : null;
      const ctx = localIndex !== null ? contexts[localIndex] : undefined;
      out.push({
        operation_index: localIndex !== null ? baseIndex + localIndex : null,
        field_path: fieldPath(e?.location?.fieldPathElements),
        error_code: e?.errorCode || null,
        message: e?.message || extractError(e),
        trigger: e?.trigger || null,
        context: ctx || null,
      });
    }
  }
  if (out.length) return out;
  return [{ operation_index: null, field_path: null, message: extractError(err) }];
}

async function searchAll(apiBase, headers, query) {
  const res = await fetch(`${apiBase}/googleAds:searchStream`, {
    method: 'POST', headers, body: JSON.stringify({ query }),
  });
  const text = await res.text();
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
  if (!res.ok) throw new Error(`searchStream: ${extractError(parsed)}`);
  const out = [];
  for (const b of (Array.isArray(parsed) ? parsed : [parsed])) if (b?.results) out.push(...b.results);
  return out;
}

async function mutate(apiBase, headers, resource, ops, step, contexts = []) {
  const results = [];
  let partialFailureError = null;
  const errors = [];
  if (ops.length === 0) return { created: 0, results, partialFailureError, errors };
  for (let i = 0; i < ops.length; i += 100) {
    const chunk = ops.slice(i, i + 100);
    const chunkContexts = contexts.slice(i, i + 100);
    const res = await fetch(`${apiBase}/${resource}:mutate`, {
      method: 'POST', headers,
      body: JSON.stringify({ operations: chunk, partialFailure: true }),
    });
    const text = await res.text();
    let j; try { j = JSON.parse(text); } catch { j = { raw: text }; }
    if (!res.ok) {
      console.error(`[migration] ${step} HTTP error`, JSON.stringify(j));
      partialFailureError = j;
      errors.push(...normalizeGoogleErrors(j, chunkContexts, i));
      continue;
    }
    results.push(...(j.results || []));
    if (j.partialFailureError) {
      console.error(`[migration] ${step} partial`, JSON.stringify(j.partialFailureError));
      partialFailureError = j.partialFailureError;
      errors.push(...normalizeGoogleErrors(j.partialFailureError, chunkContexts, i));
    }
  }
  return { created: results.filter((x) => x?.resourceName).length, results, partialFailureError, errors };
}

async function removeCampaign(apiBase, headers, resource) {
  if (!resource) return;
  await fetch(`${apiBase}/campaigns:mutate`, {
    method: 'POST', headers,
    body: JSON.stringify({
      operations: [{ update: { resourceName: resource, status: 'REMOVED' }, updateMask: 'status' }],
      partialFailure: true,
    }),
  }).catch(() => {});
}

async function persistLocalCampaignAndFunnel(row) {
  if (!row.campaignId) return;
  await pool.query(
    `INSERT INTO public.campaigns
       (user_id, google_account_id, campaign_id, name, status, channel_type, budget_micros)
     VALUES ($1, $2, $3, $4, 'paused', 'DISPLAY', $5)
     ON CONFLICT (user_id, google_account_id, campaign_id) DO UPDATE
       SET name = EXCLUDED.name, status = 'paused',
           channel_type = 'DISPLAY', budget_micros = EXCLUDED.budget_micros`,
    [row.userId, row.dstGoogleAccountId, row.campaignId, row.campaignName, row.budgetMicros],
  );
  await pool.query(
    `INSERT INTO public.campaign_funnel
       (user_id, site_id, google_account_id, campaign_id, campaign_name,
        funnel_status, entry_source, initial_budget, current_budget)
     VALUES ($1, $2, $3, $4, $5, 'learning', 'migration', $6, $6)
     ON CONFLICT (user_id, campaign_id) DO NOTHING`,
    [row.userId, row.dstSiteId, row.dstGoogleAccountId, row.campaignId, row.campaignName, row.initialBudget],
  );
}

async function readCampaignCriteria(apiBase, headers, campResource, debug) {
  const base = 'campaign_criterion.resource_name, campaign_criterion.type, campaign_criterion.status, campaign_criterion.negative, campaign_criterion.bid_modifier';
  const queries = [
    { label: 'LANGUAGE', fields: 'campaign_criterion.language.language_constant' },
    { label: 'LOCATION', fields: 'campaign_criterion.location.geo_target_constant' },
    { label: 'PROXIMITY', fields: 'campaign_criterion.proximity.geo_point.longitude_in_micro_degrees, campaign_criterion.proximity.geo_point.latitude_in_micro_degrees, campaign_criterion.proximity.radius, campaign_criterion.proximity.radius_units' },
    { label: 'DEVICE', fields: 'campaign_criterion.device.type' },
    { label: 'AD_SCHEDULE', fields: 'campaign_criterion.ad_schedule.day_of_week, campaign_criterion.ad_schedule.start_hour, campaign_criterion.ad_schedule.start_minute, campaign_criterion.ad_schedule.end_hour, campaign_criterion.ad_schedule.end_minute' },
    { label: 'AGE_RANGE', fields: 'campaign_criterion.age_range.type' },
    { label: 'GENDER', fields: 'campaign_criterion.gender.type' },
    { label: 'INCOME_RANGE', fields: 'campaign_criterion.income_range.type' },
    { label: 'PARENTAL_STATUS', fields: 'campaign_criterion.parental_status.type' },
    { label: 'USER_LIST', fields: 'campaign_criterion.user_list.user_list' },
    { label: 'TOPIC', fields: 'campaign_criterion.topic.topic_constant' },
    { label: 'PLACEMENT', fields: 'campaign_criterion.placement.url' },
  ];
  const rows = [];
  for (const q of queries) {
    try {
      rows.push(...await searchAll(apiBase, headers, `SELECT ${base}, ${q.fields} FROM campaign_criterion WHERE campaign_criterion.campaign = '${campResource}' AND campaign_criterion.type = ${q.label} AND campaign_criterion.status != 'REMOVED'`));
    } catch (e) {
      debug.partial_failures.push({ step: `read_camp_crit_${q.label}`, error: e.message });
    }
  }
  return rows;
}

async function readAdGroupCriteria(apiBase, headers, srcAgRefs, debug) {
  try {
    return await searchAll(apiBase, headers, `SELECT ad_group.id, ad_group_criterion.resource_name, ad_group_criterion.type, ad_group_criterion.status, ad_group_criterion.negative, ad_group_criterion.bid_modifier, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.placement.url, ad_group_criterion.user_list.user_list, ad_group_criterion.audience.audience, ad_group_criterion.topic.topic_constant, ad_group_criterion.age_range.type, ad_group_criterion.gender.type, ad_group_criterion.income_range.type, ad_group_criterion.parental_status.type FROM ad_group_criterion WHERE ad_group_criterion.ad_group IN (${srcAgRefs}) AND ad_group_criterion.status != 'REMOVED'`);
  } catch (e) {
    debug.partial_failures.push({ step: 'read_ag_crit', error: e.message });
    return [];
  }
}

function buildCriterionOp(scope, c, parent, opts) {
  if (!c) return null;
  const t = c.type;
  if (opts.skipAudiences && ['USER_LIST', 'AUDIENCE', 'COMBINED_AUDIENCE', 'CUSTOM_AUDIENCE'].includes(t)) return null;
  const create = scope === 'campaign' ? { campaign: parent } : { adGroup: parent };
  if (typeof c.negative === 'boolean') create.negative = c.negative;
  const bid = Number(c.bidModifier);
  if (Number.isFinite(bid) && bid !== 1 && bid !== 0) create.bidModifier = bid;
  switch (t) {
    case 'LANGUAGE':
      if (!c.language?.languageConstant) return null;
      create.language = { languageConstant: c.language.languageConstant }; break;
    case 'LOCATION':
      if (!c.location?.geoTargetConstant) return null;
      create.location = { geoTargetConstant: c.location.geoTargetConstant }; break;
    case 'PROXIMITY':
      if (!c.proximity?.geoPoint) return null;
      create.proximity = clean({ geoPoint: c.proximity.geoPoint, radius: c.proximity.radius, radiusUnits: c.proximity.radiusUnits }); break;
    case 'DEVICE':
      if (!c.device?.type) return null;
      create.device = { type: c.device.type }; break;
    case 'AD_SCHEDULE':
      if (!c.adSchedule) return null;
      create.adSchedule = clean({
        dayOfWeek: c.adSchedule.dayOfWeek,
        startHour: c.adSchedule.startHour, startMinute: c.adSchedule.startMinute,
        endHour: c.adSchedule.endHour, endMinute: c.adSchedule.endMinute,
      }); break;
    case 'AGE_RANGE': if (!c.ageRange?.type) return null; create.ageRange = { type: c.ageRange.type }; break;
    case 'GENDER': if (!c.gender?.type) return null; create.gender = { type: c.gender.type }; break;
    case 'INCOME_RANGE': if (!c.incomeRange?.type) return null; create.incomeRange = { type: c.incomeRange.type }; break;
    case 'PARENTAL_STATUS': if (!c.parentalStatus?.type) return null; create.parentalStatus = { type: c.parentalStatus.type }; break;
    case 'USER_LIST': if (!c.userList?.userList) return null; create.userList = { userList: c.userList.userList }; break;
    case 'AUDIENCE': if (!c.audience?.audience) return null; create.audience = { audience: c.audience.audience }; break;
    case 'TOPIC': if (!c.topic?.topicConstant) return null; create.topic = { topicConstant: c.topic.topicConstant }; break;
    case 'PLACEMENT': if (!c.placement?.url) return null; create.placement = { url: c.placement.url }; break;
    case 'KEYWORD': if (!c.keyword?.text) return null; create.keyword = { text: c.keyword.text, matchType: c.keyword.matchType || 'BROAD' }; break;
    default: return null;
  }
  return { create: clean(create) };
}

function buildAd(ad, assetMap, crossAccount, debug, sourceAdGroupId) {
  if (ad?.displayUploadAd) {
    const dua = ad.displayUploadAd;
    const sourceBundleRef = dua.mediaBundle?.asset;
    if (!sourceBundleRef) {
      debug.partial_failures.push({ step: 'build_display_upload_ad', source_ad_group_id: String(sourceAdGroupId || ''), source_ad_id: String(ad.id || ''), missing_fields: ['media_bundle'] });
      return { __pending: true, ad_type: 'DISPLAY_UPLOAD_AD', display_upload_product_type: dua.displayUploadProductType || 'HTML5_UPLOAD_AD', source_bundle_asset: null, reason: 'media_bundle ausente na origem', name: ad.name };
    }
    const newBundle = crossAccount ? assetMap.get(sourceBundleRef) : sourceBundleRef;
    if (!newBundle) {
      return { __pending: true, ad_type: 'DISPLAY_UPLOAD_AD', display_upload_product_type: dua.displayUploadProductType || 'HTML5_UPLOAD_AD', source_bundle_asset: sourceBundleRef, reason: 'Google Ads não expõe os bytes do ZIP HTML5 (media_bundle write-only). Faça upload manual do .zip original.', name: ad.name };
    }
    return clean({
      name: ad.name,
      displayUploadAd: clean({
        displayUploadProductType: dua.displayUploadProductType || 'HTML5_UPLOAD_AD',
        mediaBundle: { asset: newBundle },
      }),
    });
  }
  if (ad?.imageAd) {
    const ia = ad.imageAd;
    const sourceImg = ia.imageAsset?.asset;
    if (!sourceImg) {
      debug.partial_failures.push({ step: 'build_image_ad', source_ad_group_id: String(sourceAdGroupId || ''), source_ad_id: String(ad.id || ''), missing_fields: ['image_asset'] });
      return null;
    }
    const newImg = crossAccount ? assetMap.get(sourceImg) : sourceImg;
    if (!newImg) {
      debug.partial_failures.push({ step: 'build_image_ad', source_ad_group_id: String(sourceAdGroupId || ''), source_ad_id: String(ad.id || ''), source_asset: sourceImg, message: 'image_asset não foi re-uploadado' });
      return null;
    }
    return clean({ name: ad.name, imageAd: clean({ imageAsset: { asset: newImg } }) });
  }
  if (!ad?.responsiveDisplayAd) return null;
  const rda = ad.responsiveDisplayAd;
  const missingAssets = [];
  const remap = (items, field) => (items || []).map((it) => {
    if (!it?.asset) return null;
    const newAsset = crossAccount ? assetMap.get(it.asset) : it.asset;
    if (crossAccount && !newAsset) missingAssets.push({ field, source_asset: it.asset, source_ad_group_id: String(sourceAdGroupId || ''), source_ad_id: String(ad.id || '') });
    if (!newAsset) return null;
    return { asset: newAsset };
  }).filter(Boolean);
  const built = clean({
    name: ad.name,
    responsiveDisplayAd: clean({
      headlines: (rda.headlines || []).map((h) => h?.text ? clean({ text: h.text, pinnedField: h.pinnedField }) : null).filter(Boolean),
      longHeadline: rda.longHeadline?.text ? { text: rda.longHeadline.text } : undefined,
      descriptions: (rda.descriptions || []).map((h) => h?.text ? clean({ text: h.text, pinnedField: h.pinnedField }) : null).filter(Boolean),
      businessName: rda.businessName,
      marketingImages: remap(rda.marketingImages, 'marketing_images'),
      squareMarketingImages: remap(rda.squareMarketingImages, 'square_marketing_images'),
      logoImages: remap(rda.logoImages, 'logo_images'),
      squareLogoImages: remap(rda.squareLogoImages, 'square_logo_images'),
      youtubeVideos: remap(rda.youtubeVideos, 'youtube_videos'),
      callToActionText: rda.callToActionText,
      allowFlexibleColor: rda.allowFlexibleColor,
      accentColor: rda.accentColor,
      mainColor: rda.mainColor,
      formatSetting: rda.formatSetting,
    }),
  });
  if (missingAssets.length) debug.partial_failures.push({ step: 'build_ad_asset_mapping', errors: missingAssets });
  const r = built.responsiveDisplayAd;
  const missingFields = [];
  if (!r.headlines?.length) missingFields.push('headlines');
  if (!r.longHeadline) missingFields.push('long_headline');
  if (!r.descriptions?.length) missingFields.push('descriptions');
  if (!r.businessName) missingFields.push('business_name');
  if (!r.marketingImages?.length) missingFields.push('marketing_images');
  if (!r.squareMarketingImages?.length) missingFields.push('square_marketing_images');
  if (!r.logoImages?.length && !r.squareLogoImages?.length) missingFields.push('logo_images');
  if (missingFields.length) {
    debug.partial_failures.push({ step: 'build_responsive_display_ad', source_ad_group_id: String(sourceAdGroupId || ''), source_ad_id: String(ad.id || ''), missing_fields: missingFields });
    return null;
  }
  return built;
}

async function reuploadAssets(srcBase, srcHeaders, dstBase, dstHeaders, refs) {
  const map = new Map();
  const errors = [];
  let skipped = 0;
  const ids = refs.map((r) => r.split('/').pop()).filter(Boolean);
  const idChunks = [];
  for (let i = 0; i < ids.length; i += 50) idChunks.push(ids.slice(i, i + 50));

  const srcAssets = new Map();
  for (const ch of idChunks) {
    try {
      const rows = await searchAll(srcBase, srcHeaders, `SELECT asset.resource_name, asset.id, asset.type, asset.name, asset.image_asset.full_size.url, asset.image_asset.full_size.width_pixels, asset.image_asset.full_size.height_pixels, asset.image_asset.mime_type, asset.youtube_video_asset.youtube_video_id FROM asset WHERE asset.id IN (${ch.join(',')})`);
      for (const r of rows) srcAssets.set(String(r.asset?.id), r.asset);
    } catch (e) {
      errors.push({ step: 'read_assets', message: e.message, asset_ids: ch });
    }
  }

  for (const ref of refs) {
    const id = ref.split('/').pop();
    const asset = srcAssets.get(id);
    if (!asset) { skipped++; continue; }
    try {
      if (asset.type === 'IMAGE' && asset.imageAsset?.fullSize?.url) {
        const imgRes = await fetch(asset.imageAsset.fullSize.url);
        if (!imgRes.ok) { skipped++; errors.push({ step: 'download_image', source_asset: ref, asset_id: id, http_status: imgRes.status }); continue; }
        const buf = Buffer.from(await imgRes.arrayBuffer());
        const b64 = buf.toString('base64');
        const create = { name: asset.name || `migrated-${id}-${Date.now()}`, type: 'IMAGE', imageAsset: { data: b64 } };
        const r = await mutate(dstBase, dstHeaders, 'assets', [{ create }], `reupload_image_${id}`, [{ source_asset: ref, asset_id: id }]);
        const newRn = r.results[0]?.resourceName;
        if (newRn) map.set(ref, newRn);
        else { skipped++; errors.push(...(r.errors?.length ? r.errors : [{ step: 'upload_image', source_asset: ref, asset_id: id, message: extractError(r.partialFailureError) }])); }
      } else if (asset.type === 'YOUTUBE_VIDEO' && asset.youtubeVideoAsset?.youtubeVideoId) {
        const create = { name: asset.name || `migrated-yt-${id}-${Date.now()}`, type: 'YOUTUBE_VIDEO', youtubeVideoAsset: { youtubeVideoId: asset.youtubeVideoAsset.youtubeVideoId } };
        const r = await mutate(dstBase, dstHeaders, 'assets', [{ create }], `reupload_yt_${id}`, [{ source_asset: ref, asset_id: id }]);
        const newRn = r.results[0]?.resourceName;
        if (newRn) map.set(ref, newRn);
        else { skipped++; errors.push(...(r.errors?.length ? r.errors : [{ step: 'upload_youtube', source_asset: ref, asset_id: id }])); }
      } else if (asset.type === 'MEDIA_BUNDLE') {
        // Try the Google Ads Editor trick: media_file.media_bundle.url
        let bundleBytes = null;
        let bundleUrl;
        try {
          const mfRows = await searchAll(srcBase, srcHeaders, `SELECT media_file.id, media_file.type, media_file.name, media_file.media_bundle.url, media_file.source_url FROM media_file WHERE media_file.id = ${id}`);
          bundleUrl = mfRows[0]?.mediaFile?.mediaBundle?.url || mfRows[0]?.mediaFile?.sourceUrl;
        } catch (e) {
          errors.push({ step: 'read_media_file', source_asset: ref, asset_id: id, message: e.message });
        }
        if (bundleUrl) {
          try {
            const bRes = await fetch(bundleUrl);
            if (bRes.ok) bundleBytes = Buffer.from(await bRes.arrayBuffer());
            else errors.push({ step: 'download_media_bundle', source_asset: ref, asset_id: id, http_status: bRes.status });
          } catch (e) {
            errors.push({ step: 'download_media_bundle', source_asset: ref, asset_id: id, message: e.message });
          }
        }
        if (bundleBytes && bundleBytes.length > 0) {
          const create = { name: asset.name || `migrated-html5-${id}-${Date.now()}`, type: 'MEDIA_BUNDLE', mediaBundleAsset: { data: bundleBytes.toString('base64') } };
          const r = await mutate(dstBase, dstHeaders, 'assets', [{ create }], `reupload_bundle_${id}`, [{ source_asset: ref, asset_id: id }]);
          const newRn = r.results[0]?.resourceName;
          if (newRn) { map.set(ref, newRn); continue; }
          errors.push({ step: 'upload_media_bundle', source_asset: ref, asset_id: id, message: extractError(r.partialFailureError) });
        }
        skipped++;
        errors.push({
          step: 'html5_bundle_not_recovered',
          source_asset: ref, asset_id: id, asset_type: asset.type,
          message: bundleUrl ? 'Bundle HTML5 não pôde ser baixado/recriado. Faça upload manual.' : 'media_file sem URL do bundle. Faça upload manual.',
        });
      } else {
        skipped++;
        errors.push({ step: 'unsupported_asset', source_asset: ref, asset_id: id, asset_type: asset.type });
      }
    } catch (e) {
      errors.push({ step: 'asset_exception', source_asset: ref, asset_id: id, message: e.message });
      skipped++;
    }
  }
  return { map, skipped, errors };
}

// ============== CORE ==============

async function runMigration(a) {
  const { userId, srcAcc, dstAcc, srcCamp } = a;

  const srcToken = await getAccessToken(srcAcc.refresh_token);
  const dstToken = a.crossAccount ? await getAccessToken(dstAcc.refresh_token) : srcToken;
  const srcHeaders = buildHeaders(srcToken, srcAcc.login_customer_id);
  const dstHeaders = buildHeaders(dstToken, dstAcc.login_customer_id);
  const srcBase = `https://googleads.googleapis.com/v21/customers/${srcAcc.customer_id}`;
  const dstBase = `https://googleads.googleapis.com/v21/customers/${dstAcc.customer_id}`;
  const srcCampResource = `customers/${srcAcc.customer_id}/campaigns/${srcCamp.campaign_id}`;

  const debug = {
    source: {}, cloned: {}, skipped: {},
    steps: { campaign_created: false, ad_groups_created: false, assets_reuploaded: false, ads_created: false },
    partial_failures: [], cross_account: a.crossAccount,
  };

  const cRows = await searchAll(srcBase, srcHeaders, `SELECT campaign.id, campaign.name, campaign.advertising_channel_type, campaign.advertising_channel_sub_type, campaign.bidding_strategy_type, campaign.contains_eu_political_advertising, campaign.network_settings.target_google_search, campaign.network_settings.target_search_network, campaign.network_settings.target_content_network, campaign.network_settings.target_partner_search_network, campaign.geo_target_type_setting.positive_geo_target_type, campaign.geo_target_type_setting.negative_geo_target_type, campaign_budget.delivery_method FROM campaign WHERE campaign.id = ${srcCamp.campaign_id}`);
  const cRow = cRows[0];
  if (!cRow) return { ok: false, error: 'Campanha não encontrada no Google Ads (origem)' };

  const channelType = cRow.campaign?.advertisingChannelType || 'DISPLAY';
  if (channelType !== 'DISPLAY') return { ok: false, error: `v1 só DISPLAY (Google retornou ${channelType})` };
  const euPolitical = cRow.campaign?.containsEuPoliticalAdvertising === 'CONTAINS_EU_POLITICAL_ADVERTISING'
    ? 'CONTAINS_EU_POLITICAL_ADVERTISING' : 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING';
  const sourceNetwork = cRow.campaign?.networkSettings || {};
  const sourceGeoSetting = cRow.campaign?.geoTargetTypeSetting;

  const agRows = await searchAll(srcBase, srcHeaders, `SELECT ad_group.id, ad_group.name, ad_group.status, ad_group.type FROM ad_group WHERE ad_group.campaign = '${srcCampResource}' AND ad_group.status != 'REMOVED'`);
  if (agRows.length === 0) return { ok: false, error: 'Origem sem ad groups ativos' };
  debug.source.ad_groups = agRows.length;

  const srcAgIds = agRows.map((r) => String(r.adGroup?.id)).filter(Boolean);
  const srcAgRefs = srcAgIds.map((id) => `'customers/${srcAcc.customer_id}/adGroups/${id}'`).join(',');

  const adRows = await searchAll(srcBase, srcHeaders, `SELECT ad_group.id, ad_group_ad.status, ad_group_ad.ad.id, ad_group_ad.ad.type, ad_group_ad.ad.name, ad_group_ad.ad.responsive_display_ad.headlines, ad_group_ad.ad.responsive_display_ad.long_headline, ad_group_ad.ad.responsive_display_ad.descriptions, ad_group_ad.ad.responsive_display_ad.business_name, ad_group_ad.ad.responsive_display_ad.marketing_images, ad_group_ad.ad.responsive_display_ad.square_marketing_images, ad_group_ad.ad.responsive_display_ad.logo_images, ad_group_ad.ad.responsive_display_ad.square_logo_images, ad_group_ad.ad.responsive_display_ad.youtube_videos, ad_group_ad.ad.responsive_display_ad.call_to_action_text, ad_group_ad.ad.responsive_display_ad.allow_flexible_color, ad_group_ad.ad.responsive_display_ad.accent_color, ad_group_ad.ad.responsive_display_ad.main_color, ad_group_ad.ad.responsive_display_ad.format_setting, ad_group_ad.ad.display_upload_ad.media_bundle, ad_group_ad.ad.display_upload_ad.display_upload_product_type FROM ad_group_ad WHERE ad_group_ad.ad_group IN (${srcAgRefs}) AND ad_group_ad.status != 'REMOVED'`);
  if (adRows.length === 0) return { ok: false, error: 'Origem sem anúncios ativos' };
  debug.source.ads_total = adRows.length;

  // Pick the single best-ROI ad (last 30 days) when there are multiple.
  if (adRows.length > 1) {
    const since = new Date(); since.setUTCDate(since.getUTCDate() - 30);
    const cmRes = await pool.query(
      `SELECT ad_id, SUM(cost) AS cost, SUM(revenue_usd) AS rev
         FROM public.creative_metrics
        WHERE user_id = $1 AND campaign_id = $2 AND date >= $3
        GROUP BY ad_id`,
      [userId, String(srcCamp.campaign_id), since.toISOString().slice(0, 10)],
    );
    const byAd = new Map();
    for (const r of cmRes.rows) byAd.set(String(r.ad_id), { cost: Number(r.cost) || 0, rev: Number(r.rev) || 0 });

    let bestId = null;
    let bestRoi = -Infinity;
    for (const row of adRows) {
      const id = String(row.adGroupAd?.ad?.id || '');
      if (!id) continue;
      const m = byAd.get(id);
      if (!m || m.cost <= 0) continue;
      const roi = ((m.rev - m.cost) / m.cost) * 100;
      if (roi > bestRoi) { bestRoi = roi; bestId = id; }
    }
    if (bestId) {
      const filtered = adRows.filter((r) => String(r.adGroupAd?.ad?.id || '') === bestId);
      adRows.length = 0; adRows.push(...filtered);
      debug.source.best_ad_selected = { ad_id: bestId, roi_pct: Math.round(bestRoi * 100) / 100 };
    } else {
      const first = adRows[0];
      adRows.length = 0; adRows.push(first);
      debug.source.best_ad_selected = { fallback: 'first_ad', reason: 'sem métricas' };
    }
  }
  debug.source.ads = adRows.length;

  const campCriteriaRows = await readCampaignCriteria(srcBase, srcHeaders, srcCampResource, debug);
  debug.source.campaign_criteria = campCriteriaRows.length;
  const agCriteriaRows = await readAdGroupCriteria(srcBase, srcHeaders, srcAgRefs, debug);
  debug.source.ad_group_criteria = agCriteriaRows.length;

  const assetRefs = new Set();
  for (const r of adRows) {
    const ad = r.adGroupAd?.ad;
    const rda = ad?.responsiveDisplayAd;
    if (rda) {
      for (const list of [rda.marketingImages, rda.squareMarketingImages, rda.logoImages, rda.squareLogoImages, rda.youtubeVideos]) {
        for (const it of list || []) if (it?.asset) assetRefs.add(it.asset);
      }
    }
    const dua = ad?.displayUploadAd;
    if (dua?.mediaBundle?.asset) assetRefs.add(dua.mediaBundle.asset);
    const ia = ad?.imageAd;
    if (ia?.imageAsset?.asset) assetRefs.add(ia.imageAsset.asset);
  }
  debug.source.assets = assetRefs.size;

  const seed = Date.now();
  const stamp = new Date(seed).toISOString().slice(5, 16).replace(/[-T:]/g, '');
  const baseName = `${srcCamp.name} ${a.nameSuffix}`.slice(0, 230);
  let newName = `${baseName} ${stamp}`.slice(0, 250);
  const newBudgetMicros = Math.round(a.initialBudget * 1_000_000);
  let newCampResource = '';
  let newCampId = '';

  try {
    const budgetRes = await mutate(dstBase, dstHeaders, 'campaignBudgets', [{
      create: {
        name: `${newName} budget ${seed}`,
        amountMicros: String(newBudgetMicros),
        deliveryMethod: cRow.campaignBudget?.deliveryMethod || 'STANDARD',
        explicitlyShared: false,
      },
    }], 'budget_create');
    if (!budgetRes.results[0]?.resourceName) {
      return { ok: false, error: `budget create falhou: ${extractError(budgetRes.partialFailureError)}`, debug };
    }
    const newBudgetResource = budgetRes.results[0].resourceName;

    const today = new Date();
    const startDate = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
    const networkSettings = {
      targetGoogleSearch: sourceNetwork.targetGoogleSearch ?? false,
      targetSearchNetwork: sourceNetwork.targetSearchNetwork ?? false,
      targetContentNetwork: sourceNetwork.targetContentNetwork ?? true,
      targetPartnerSearchNetwork: sourceNetwork.targetPartnerSearchNetwork ?? false,
    };
    const campCreate = {
      name: newName,
      status: 'PAUSED',
      advertisingChannelType: channelType,
      campaignBudget: newBudgetResource,
      containsEuPoliticalAdvertising: euPolitical,
      networkSettings,
      startDate,
      maximizeConversions: {},
    };
    if (a.trackingTemplate) campCreate.trackingUrlTemplate = a.trackingTemplate;
    const DEFAULT_UTM_SUFFIX = 'utm_source=google&utm_campaign={campaignid}&utm_adgroup={adgroupid}&utm_content={creative}&utm_placement={campaignid}_{placement}';
    campCreate.finalUrlSuffix = a.finalUrlSuffix && a.finalUrlSuffix.trim().length > 0 ? a.finalUrlSuffix : DEFAULT_UTM_SUFFIX;
    if (sourceGeoSetting) {
      campCreate.geoTargetTypeSetting = {
        positiveGeoTargetType: sourceGeoSetting.positiveGeoTargetType || 'PRESENCE_OR_INTEREST',
        negativeGeoTargetType: sourceGeoSetting.negativeGeoTargetType || 'PRESENCE',
      };
    }
    let campRes = await mutate(dstBase, dstHeaders, 'campaigns', [{ create: campCreate }], 'campaign_create', [{ campaign_name: newName }]);
    if (!campRes.results[0]?.resourceName && /DUPLICATE_CAMPAIGN_NAME/i.test(JSON.stringify(campRes.partialFailureError || ''))) {
      const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
      newName = `${baseName} ${stamp}-${rand}`.slice(0, 250);
      campCreate.name = newName;
      campRes = await mutate(dstBase, dstHeaders, 'campaigns', [{ create: campCreate }], 'campaign_create_retry', [{ campaign_name: newName }]);
    }
    newCampResource = campRes.results[0]?.resourceName || '';
    newCampId = newCampResource.split('/').pop() || '';
    if (!newCampResource) return { ok: false, error: `campaign create: ${extractError(campRes.partialFailureError)}`, debug, payload: campCreate };
    debug.steps.campaign_created = true;

    // Campaign criteria
    const campCritOps = [];
    for (const row of campCriteriaRows) {
      const cc = row.campaignCriterion;
      const op = buildCriterionOp('campaign', cc, newCampResource, { skipAudiences: a.crossAccount });
      if (op) campCritOps.push(op);
      else debug.skipped[`camp_crit_${cc?.type || 'UNK'}`] = (debug.skipped[`camp_crit_${cc?.type || 'UNK'}`] || 0) + 1;
    }
    const ccr = await mutate(dstBase, dstHeaders, 'campaignCriteria', campCritOps, 'camp_crits');
    debug.cloned.campaign_criteria = ccr.created;

    // Ad groups
    const oldToNewAg = new Map();
    const agOps = agRows.map((row) => ({
      create: clean({
        name: row.adGroup.name,
        campaign: newCampResource,
        status: row.adGroup.status || 'ENABLED',
        type: row.adGroup.type || 'DISPLAY_STANDARD',
      }),
    }));
    const agContexts = agRows.map((row) => ({ source_ad_group_id: String(row.adGroup?.id), ad_group_name: row.adGroup?.name }));
    const agRes = await mutate(dstBase, dstHeaders, 'adGroups', agOps, 'ad_groups', agContexts);
    if (agRes.errors?.length) debug.partial_failures.push({ step: 'ad_groups', errors: agRes.errors });
    agRows.forEach((row, i) => {
      const rn = agRes.results[i]?.resourceName;
      if (rn) oldToNewAg.set(String(row.adGroup.id), rn);
    });
    debug.cloned.ad_groups = oldToNewAg.size;
    if (oldToNewAg.size === 0) {
      await removeCampaign(dstBase, dstHeaders, newCampResource);
      return { ok: false, error: `ad groups falharam: ${extractError(agRes.partialFailureError)}`, debug };
    }
    debug.steps.ad_groups_created = true;

    // Ad group criteria
    const agCritOps = [];
    for (const row of agCriteriaRows) {
      const newAg = oldToNewAg.get(String(row.adGroup?.id));
      if (!newAg) continue;
      const op = buildCriterionOp('adGroup', row.adGroupCriterion, newAg, { skipAudiences: a.crossAccount });
      if (op) agCritOps.push(op);
      else debug.skipped[`ag_crit_${row.adGroupCriterion?.type || 'UNK'}`] = (debug.skipped[`ag_crit_${row.adGroupCriterion?.type || 'UNK'}`] || 0) + 1;
    }
    const agCritRes = await mutate(dstBase, dstHeaders, 'adGroupCriteria', agCritOps, 'ag_crits');
    debug.cloned.ad_group_criteria = agCritRes.created;

    // Asset re-upload (cross-account only)
    const assetMap = new Map();
    if (a.crossAccount && assetRefs.size > 0) {
      const reupResult = await reuploadAssets(srcBase, srcHeaders, dstBase, dstHeaders, [...assetRefs]);
      for (const [k, v] of reupResult.map.entries()) assetMap.set(k, v);
      debug.cloned.assets_reuploaded = assetMap.size;
      debug.skipped.assets = reupResult.skipped;
      debug.asset_errors = reupResult.errors;
      debug.steps.assets_reuploaded = assetMap.size > 0 && reupResult.errors.length === 0;
      if (reupResult.errors.length > 0) debug.partial_failures.push({ step: 'assets', errors: reupResult.errors });
    }

    // Ads
    const adOps = [];
    const adContexts = [];
    const pendingAds = [];
    let adsSkipped = 0;
    for (const row of adRows) {
      const newAg = oldToNewAg.get(String(row.adGroup?.id));
      if (!newAg) { adsSkipped++; continue; }
      const ad = row.adGroupAd?.ad || {};
      const built = buildAd(ad, assetMap, a.crossAccount, debug, row.adGroup?.id);
      if (!built) { adsSkipped++; debug.skipped[`ad_${ad.type || 'UNK'}`] = (debug.skipped[`ad_${ad.type || 'UNK'}`] || 0) + 1; continue; }
      if (built.__pending) {
        pendingAds.push({
          destination_ad_group_resource: newAg,
          destination_ad_group_name: row.adGroup?.name || null,
          source_ad_id: String(ad.id || ''),
          source_ad_name: built.name || ad.name || null,
          source_ad_type: built.ad_type,
          display_upload_product_type: built.display_upload_product_type || null,
          source_bundle_asset: built.source_bundle_asset || null,
          reason: built.reason || null,
        });
        continue;
      }
      built.finalUrls = [a.finalUrl];
      delete built.finalMobileUrls;
      adOps.push({ create: { adGroup: newAg, status: row.adGroupAd?.status || 'ENABLED', ad: built } });
      adContexts.push({ source_ad_group_id: String(row.adGroup?.id), source_ad_id: String(ad.id || ''), ad_name: ad.name || null });
    }
    let adsRes = { created: 0, errors: [], partialFailureError: null };
    if (adOps.length > 0) adsRes = await mutate(dstBase, dstHeaders, 'adGroupAds', adOps, 'ads', adContexts);
    debug.cloned.ads = adsRes.created;
    debug.skipped.ads = adsSkipped;
    debug.pending_ads = pendingAds.length;
    if (adsRes.errors?.length) debug.partial_failures.push({ step: 'ads', errors: adsRes.errors });

    // Auto-resolve from html5_bundle_library (local disk)
    let autoResolved = 0;
    const stillPending = [];
    if (pendingAds.length > 0) {
      const adIds = pendingAds.map((p) => p.source_ad_id).filter(Boolean);
      const adNames = pendingAds.map((p) => p.source_ad_name).filter(Boolean);
      const libRes = await pool.query(
        `SELECT id, source_ad_id, source_ad_name, zip_storage_path, zip_filename
           FROM public.html5_bundle_library
          WHERE user_id = $1
            AND (source_ad_id = ANY($2::text[]) OR source_ad_name = ANY($3::text[]))`,
        [userId, adIds, adNames],
      );
      const byAdId = new Map();
      const byAdName = new Map();
      for (const r of libRes.rows) {
        if (r.source_ad_id) byAdId.set(r.source_ad_id, r);
        if (r.source_ad_name) byAdName.set(r.source_ad_name, r);
      }
      for (const p of pendingAds) {
        const lib = (p.source_ad_id && byAdId.get(p.source_ad_id)) || (p.source_ad_name && byAdName.get(p.source_ad_name));
        if (!lib) { stillPending.push(p); continue; }
        try {
          const full = path.isAbsolute(lib.zip_storage_path) ? lib.zip_storage_path : path.join(HTML5_DIR, lib.zip_storage_path);
          if (!fs.existsSync(full)) { stillPending.push({ ...p, reason: `${p.reason || ''} (lib: file not found)` }); continue; }
          const b64 = fs.readFileSync(full).toString('base64');
          const aR = await fetch(`${dstBase}/assets:mutate`, {
            method: 'POST', headers: dstHeaders,
            body: JSON.stringify({ operations: [{ create: { name: `${p.source_ad_name || 'html5'}-${Date.now()}`, type: 'MEDIA_BUNDLE', mediaBundleAsset: { data: b64 } } }] }),
          });
          const aJ = await aR.json();
          const newAssetRn = aJ?.results?.[0]?.resourceName;
          if (!aR.ok || !newAssetRn) { stillPending.push({ ...p, reason: `lib asset falhou: ${aJ?.error?.message || '?'}` }); continue; }
          const adR = await fetch(`${dstBase}/adGroupAds:mutate`, {
            method: 'POST', headers: dstHeaders,
            body: JSON.stringify({ operations: [{ create: {
              adGroup: p.destination_ad_group_resource,
              status: 'ENABLED',
              ad: {
                name: p.source_ad_name || `html5-${Date.now()}`,
                finalUrls: [a.finalUrl],
                ...(a.finalUrlSuffix ? { finalUrlSuffix: a.finalUrlSuffix } : {}),
                displayUploadAd: {
                  displayUploadProductType: p.display_upload_product_type || 'HTML5_UPLOAD_AD',
                  mediaBundle: { asset: newAssetRn },
                },
              },
            } }] }),
          });
          const adJ = await adR.json();
          if (!adR.ok || !adJ?.results?.[0]?.resourceName) {
            stillPending.push({ ...p, reason: `lib ad falhou: ${adJ?.error?.message || '?'}` });
            continue;
          }
          autoResolved++;
        } catch (e) {
          stillPending.push({ ...p, reason: `lib exception: ${e.message}` });
        }
      }
    }
    debug.html5_auto_resolved = autoResolved;
    debug.pending_ads = stillPending.length;

    if (stillPending.length > 0) {
      for (const p of stillPending) {
        try {
          await pool.query(
            `INSERT INTO public.migration_pending_ads
               (user_id, migration_id, destination_google_account_id,
                destination_customer_id, destination_campaign_id,
                destination_ad_group_resource, destination_ad_group_name,
                source_ad_id, source_ad_name, source_ad_type,
                display_upload_product_type, source_bundle_asset,
                final_url, final_url_suffix, reason, status)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'pending')`,
            [
              userId, a.migrationId, a.dstAcc.id, dstAcc.customer_id,
              newCampId, p.destination_ad_group_resource, p.destination_ad_group_name,
              p.source_ad_id, p.source_ad_name, p.source_ad_type,
              p.display_upload_product_type, p.source_bundle_asset,
              a.finalUrl, a.finalUrlSuffix || null, p.reason,
            ],
          );
        } catch (e) {
          debug.partial_failures.push({ step: 'persist_pending_ads', message: e.message });
        }
      }
    }
    pendingAds.length = 0; pendingAds.push(...stillPending);

    debug.steps.ads_created = adsRes.created > 0;

    await persistLocalCampaignAndFunnel({
      userId, dstSiteId: a.dstSiteId, dstGoogleAccountId: a.dstAcc.id,
      campaignId: newCampId, campaignName: newName,
      budgetMicros: newBudgetMicros, initialBudget: a.initialBudget,
    });

    const hasPartialErrors = (adsRes.errors?.length || 0) > 0 || (debug.asset_errors?.length || 0) > 0 || pendingAds.length > 0;
    const errorMsg = pendingAds.length > 0
      ? `migração concluída com ${pendingAds.length} anúncio(s) HTML5 pendente(s) — faça upload manual do ZIP`
      : hasPartialErrors ? 'migração parcial: alguns assets/ads falharam' : null;

    return {
      ok: !hasPartialErrors,
      partial: hasPartialErrors,
      error: errorMsg,
      new_campaign_id: newCampId,
      new_campaign_name: newName,
      destination_customer_id: dstAcc.customer_id,
      ad_groups_cloned: oldToNewAg.size,
      ads_cloned: adsRes.created,
      pending_ads: pendingAds.length,
      assets_reuploaded: a.crossAccount ? assetMap.size : 0,
      campaign_criteria_cloned: ccr.created,
      ad_group_criteria_cloned: agCritRes.created,
      debug,
    };
  } catch (e) {
    if (newCampResource && newCampId) {
      await persistLocalCampaignAndFunnel({
        userId, dstSiteId: a.dstSiteId, dstGoogleAccountId: a.dstAcc.id,
        campaignId: newCampId, campaignName: newName,
        budgetMicros: newBudgetMicros, initialBudget: a.initialBudget,
      }).catch(() => {});
    }
    return { ok: false, partial: !!newCampResource, new_campaign_id: newCampId || undefined, error: e.message, debug };
  }
}

// ============== HANDLER ==============

async function handler(req, res) {
  try {
    const userId = req.auth.sub;
    const body = req.body || {};
    if (!body.source_campaign_id || !body.source_google_account_id ||
        !body.destination_google_account_id || !body.destination_site_id ||
        !body.final_url) {
      return res.status(400).json({ error: 'campos obrigatórios: source_campaign_id, source_google_account_id, destination_google_account_id, destination_site_id, final_url' });
    }
    try { new URL(body.final_url); } catch { return res.status(400).json({ error: 'final_url inválida' }); }

    const [srcAccRes, dstAccRes, dstSiteRes, srcCampRes] = await Promise.all([
      pool.query(`SELECT id, customer_id, refresh_token, login_customer_id FROM public.google_accounts WHERE id = $1 AND user_id = $2 LIMIT 1`, [body.source_google_account_id, userId]),
      pool.query(`SELECT id, customer_id, refresh_token, login_customer_id FROM public.google_accounts WHERE id = $1 AND user_id = $2 LIMIT 1`, [body.destination_google_account_id, userId]),
      pool.query(`SELECT id, name, domain FROM public.sites WHERE id = $1 AND user_id = $2 LIMIT 1`, [body.destination_site_id, userId]),
      pool.query(`SELECT campaign_id, name, channel_type, google_account_id FROM public.campaigns WHERE user_id = $1 AND campaign_id = $2 LIMIT 1`, [userId, body.source_campaign_id]),
    ]);
    const srcAcc = srcAccRes.rows[0];
    const dstAcc = dstAccRes.rows[0];
    const dstSite = dstSiteRes.rows[0];
    const srcCamp = srcCampRes.rows[0];

    if (!srcAcc?.refresh_token) return res.status(400).json({ error: 'Conta origem sem refresh_token' });
    if (!dstAcc?.refresh_token) return res.status(400).json({ error: 'Conta destino sem refresh_token' });
    if (!dstSite) return res.status(404).json({ error: 'Site destino não encontrado' });
    if (!srcCamp) return res.status(404).json({ error: 'Campanha origem não encontrada no banco' });
    if (srcCamp.channel_type && srcCamp.channel_type !== 'DISPLAY') {
      return res.status(400).json({ error: `v1 suporta apenas DISPLAY (origem: ${srcCamp.channel_type})` });
    }

    const crossAccount = srcAcc.customer_id !== dstAcc.customer_id;

    let initialBudget = Number(body.initial_budget) || 0;
    if (initialBudget <= 0) {
      const fc = await pool.query(
        `SELECT initial_budget FROM public.site_funnel_config
          WHERE user_id = $1 AND site_id = $2 LIMIT 1`,
        [userId, body.destination_site_id],
      );
      initialBudget = Number(fc.rows[0]?.initial_budget) || 30;
    }

    const migRes = await pool.query(
      `INSERT INTO public.campaign_migrations
         (user_id, source_google_account_id, source_campaign_id, source_campaign_name,
          destination_site_id, destination_google_account_id, destination_domain,
          final_url, tracking_template, final_url_suffix, name_suffix,
          initial_budget, status, payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'running',$13)
       RETURNING id`,
      [
        userId, body.source_google_account_id, body.source_campaign_id, srcCamp.name,
        body.destination_site_id, body.destination_google_account_id, dstSite.domain,
        body.final_url, body.tracking_template || null, body.final_url_suffix || null,
        body.name_suffix || '[MIG]', initialBudget,
        JSON.stringify({ request: body, cross_account: crossAccount }),
      ],
    );
    const migrationId = migRes.rows[0].id;

    try {
      const result = await runMigration({
        userId, migrationId,
        srcAcc, dstAcc, srcCamp,
        dstSiteId: body.destination_site_id,
        finalUrl: body.final_url,
        trackingTemplate: body.tracking_template,
        finalUrlSuffix: body.final_url_suffix,
        nameSuffix: body.name_suffix || '[MIG]',
        initialBudget,
        crossAccount,
      });

      await pool.query(
        `UPDATE public.campaign_migrations
            SET status = $1, executed_at = now(),
                destination_campaign_id = $2, error = $3, result = $4
          WHERE id = $5`,
        [
          result.ok ? 'success' : result.partial ? 'partial' : 'failed',
          result.new_campaign_id || null,
          result.error || null,
          JSON.stringify(result),
          migrationId,
        ],
      );
      return res.json({ migration_id: migrationId, ...result });
    } catch (e) {
      const msg = e.message || String(e);
      await pool.query(
        `UPDATE public.campaign_migrations
            SET status = 'failed', executed_at = now(), error = $1
          WHERE id = $2`,
        [msg, migrationId],
      );
      return res.status(500).json({ migration_id: migrationId, ok: false, error: msg });
    }
  } catch (e) {
    console.error('[migration-execute]', e);
    res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
}

module.exports = handler;

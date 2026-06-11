// google-ads-oauth-status: reports whether the three Google Ads OAuth/API
// secrets are configured on the backend. The Settings page polls this on
// load to render the "configurado / faltando" badges and to enable the
// "Conectar Google Ads (MCC)" button.
//
// Pure env check — no DB, no side effects.

function handler(_req, res) {
  const clientId = !!process.env.GOOGLE_CLIENT_ID;
  const clientSecret = !!process.env.GOOGLE_CLIENT_SECRET;
  const devToken = !!process.env.GOOGLE_DEVELOPER_TOKEN;
  res.json({
    google_client_id: clientId,
    google_client_secret: clientSecret,
    google_ads_developer_token: devToken,
    configured: clientId && clientSecret && devToken,
  });
}

module.exports = handler;

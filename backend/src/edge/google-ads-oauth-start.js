// google-ads-oauth-start: builds the Google OAuth consent URL the frontend
// redirects the operator to. Returns { auth_url } on success, or { error }
// if the env secrets aren't configured.
//
// The frontend passes ?redirect_uri=<full callback URL> as a query param so
// the redirect uri here exactly matches the one whitelisted in Google Cloud
// Console. We forward it verbatim into the consent URL.

const SCOPE = 'https://www.googleapis.com/auth/adwords';

function handler(req, res) {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const devToken = process.env.GOOGLE_DEVELOPER_TOKEN;
  if (!clientId || !clientSecret || !devToken) {
    return res.status(500).json({
      error: 'Secrets OAuth/Ads não configurados (GOOGLE_CLIENT_ID/CLIENT_SECRET/DEVELOPER_TOKEN)',
    });
  }
  const redirectUri = req.query.redirect_uri || `${req.protocol}://${req.get('host')}/oauth/google-ads/callback`;
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
  });
  const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  res.json({ auth_url: authUrl });
}

module.exports = handler;

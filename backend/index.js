require('dotenv').config();
const express = require('express');
const cookieParser = require('cookie-parser');

const { pool } = require('./src/db');
const { attachAuth } = require('./src/auth');
const restRouter = require('./src/rest');
const gotrueRouter = require('./src/gotrue');
const functionsRouter = require('./src/functions');
const { router: teamRouter } = require('./src/edge/team');
const { startCron } = require('./src/cron');

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(cookieParser());

app.use(attachAuth);

app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.set('Access-Control-Allow-Credentials', 'true');
  res.set(
    'Access-Control-Allow-Headers',
    'authorization, content-type, apikey, prefer, range, accept, accept-profile, content-profile, x-client-info',
  );
  res.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, HEAD, OPTIONS');
  res.set('Access-Control-Expose-Headers', 'content-range, content-profile');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

app.get('/healthz', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch (e) {
    res.status(503).json({ ok: false, error: e.message });
  }
});

app.use('/rest/v1', restRouter);
app.use('/auth/v1', gotrueRouter);
app.use('/functions/v1/team', teamRouter);
app.use('/functions/v1', functionsRouter);

app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500) console.error('[backend-pg]', err);
  res.status(status).json({
    code: err.code || `${status}`,
    message: err.message || 'Internal error',
    details: err.detail || null,
    hint: err.hint || null,
  });
});

const PORT = Number(process.env.PORT || 4001);
const HOST = process.env.HOST || '127.0.0.1';
app.listen(PORT, HOST, () => {
  console.log(`[backend-pg] listening on ${HOST}:${PORT}`);
  // Schedule the daily sync only on the primary instance (PM2 instance 0 in
  // cluster mode, or always under fork mode). Without this guard a cluster
  // of N workers would fan out N redundant GAM API calls.
  if (process.env.NODE_APP_INSTANCE === undefined || process.env.NODE_APP_INSTANCE === '0') {
    startCron();
  }
});

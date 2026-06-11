// PM2 process manifest for the dashboard project.
// Single process: the Node API. The frontend is static HTML+JS+CSS in
// /home/dashboard/frontend/dist served directly by nginx — no
// separate process needed.
//
// Usage:
//   pm2 start  /home/dashboard/deploy/ecosystem.config.js
//   pm2 reload /home/dashboard/deploy/ecosystem.config.js
//   pm2 logs   dashboard-api

module.exports = {
  apps: [
    {
      name: 'dashboard-api',
      cwd: '/home/dashboard/backend',
      script: 'index.js',
      // Single fork instance is enough — the Node API is I/O bound, mostly
      // waiting on Postgres + the Google Ads / GAM upstream APIs. If load
      // grows, bump this to `cluster` with `instances: 2`.
      instances: 1,
      exec_mode: 'fork',
      // Bind to 127.0.0.1:4001 (nginx proxies here for /rest/v1, /auth/v1,
      // /functions/v1). Keep on the same port the previous backend-pg used
      // so nginx config doesn't need to change.
      env: {
        NODE_ENV: 'production',
        PORT: '4001',
        HOST: '127.0.0.1',
      },
      max_memory_restart: '512M',
      autorestart: true,
      // Don't watch — file changes are deploy-time only, not hot-reloaded.
      watch: false,
      // Restart if process dies — backoff up to 10s.
      min_uptime: '10s',
      max_restarts: 10,
    },
  ],
};

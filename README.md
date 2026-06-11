# Dashboard (dash.pushudc.top)

Self-contained dashboard project: React frontend + Node API + PostgreSQL.
Replaces the prior split between `/home/ad-genius/tracker`, `backend-pg`,
and the zombie `/tmp/JgTIX5aY/{web,backend}` processes.

## Layout

```
dashboard/
├── frontend/            React SPA (Vite + TypeScript)
│   ├── src/             Source
│   ├── dist/            Build output — nginx serves this directly
│   └── package.json
├── backend/             Node + Express + PostgreSQL API
│   ├── src/edge/        27 ported Edge Functions
│   ├── index.js         Entry — listens on 127.0.0.1:4001
│   ├── .env             JWT_SECRET, PG creds (gitignored)
│   └── package.json
├── deploy/
│   ├── ecosystem.config.js   PM2 manifest (single `dashboard-api` process)
│   └── nginx.conf            nginx config (replaces /etc/nginx/sites-available/ad-genius)
├── shared/              Shared schemas (placeholder)
└── docs/
    └── ARCHITECTURE.md  Topology + request flow
```

## How requests flow

```
                  ┌───── dash.pushudc.top (nginx + SSL via certbot) ─────┐
                  │                                                       │
GET /             │  →  frontend/dist/index.html (static)                 │
GET /assets/*     │  →  frontend/dist/assets/*   (static, gzip)           │
GET /rest/v1/*    │  →  127.0.0.1:4001 (Node API, PostgREST shim)         │
POST /auth/v1/*   │  →  127.0.0.1:4001 (Node API, GoTrue shim)            │
POST /functions/* │  →  127.0.0.1:4001 (Node API, 27 Edge Functions)      │
GET /api/*        │  →  127.0.0.1:4000 (legacy SQLite worker — zombie)    │
                  │                                                       │
                  └───────────────────────────────────────────────────────┘
```

## Build + deploy

### Frontend (Vite → static dist/)

```bash
cd /home/dashboard/frontend
npm install
npm run build           # → frontend/dist/
```

### Backend (Node)

```bash
cd /home/dashboard/backend
npm install
node index.js           # locally
# or
pm2 start /home/dashboard/deploy/ecosystem.config.js
```

### nginx

```bash
# One-time link
ln -sf /home/dashboard/deploy/nginx.conf \
       /etc/nginx/sites-enabled/dashboard
nginx -t && systemctl reload nginx
```

## Continuous sync from Lovable

Two cron jobs in `backend/src/cron.js` pull deltas from Lovable's Supabase
into our local PG. They cover every user-state table — anything Julio (or
Lovable's engine cron) creates over there appears here within minutes.

```
HOT  every  2 min   user actions:    funnel, automation, placements,
                                     scale unlock, migration, restart, expansion
COLD every 30 min   config + slow:   sites, accounts, links, rules_config,
                                     placement_status (+ history), alerts,
                                     snapshots, exchange_rates
```

State lives in `public.sync_state` keyed by `source`. The HTTP triggers for
each schedule are auth-protected:

```
POST /functions/v1/sync-lovable-hot       — runs HOT now
POST /functions/v1/sync-lovable-cold      — runs COLD now
POST /functions/v1/sync-lovable-migration — alias: migration tables only
```

Tables explicitly NOT synced from Lovable (we own them):
- `daily_metrics`, `ads_placements`, `creative_metrics`,
  `campaign_country_metrics` — our `google-ads-sync-*` crons fetch direct from Google Ads
- `gam_placement_revenue`, `gam_campaign_source_revenue`, `gam_url_revenue`,
  `site_metrics_daily` — our `gam-sync-revenue` cron fetches direct from GAM
- `team_members`, `team_site_permissions`, `sync_state`, `sync_logs` — local-only
- `placements` — legacy, replaced by `placement_status`

Auth: empty-body POST to Lovable's `/functions/v1/guest-login` returns a
session as the data owner (Julio) via the magic-link backdoor configured
server-side. No password leaves our process.

## Lovable upstream reference

**`/home/ad-genius-tracker/`** is the canonical clone of Julio's GitHub
repo (`github.com/juliopanetone2010-dot/ad-genius-tracker`). Treat it as
**read-only** — never modify files there. When Julio pushes updates,
pull there and diff against `dashboard/frontend/src` to identify what
changed in our project.

```bash
cd /home/ad-genius-tracker
git pull
diff -r src /home/dashboard/frontend/src
```

The 36 Lovable Edge Functions in `ad-genius-tracker/supabase/functions/`
are the spec for our 27 ported Node implementations in `backend/src/edge/`.

### Redundant folders (cleanup candidates)

- `/home/ad-genius-tracker-v2/` — duplicate clone of the same repo, no
  unique edits. Safe to delete.
- `/home/ad-genius/tracker/` — old working copy with our AdminTeamPanel
  / useTeamRole additions. Those are now in `dashboard/frontend/src/`.
  Safe to delete.
- `/home/ad-genius/backend-pg/` — replaced by `dashboard/backend/`.
  Delete after 24h stable operation (scheduled 2026-06-10).

# Self-Hosted & Docker Deployment Guide

## Prerequisites

- **Node.js `22.5+`** (built-in `node:sqlite` support) for bare-metal/VPS hosting, or **Docker / Docker Compose**.
- A **TLS-terminating reverse proxy** (Caddy, Nginx, or Traefik) when exposing Rikin on a public domain.

---

## 1. Configure Production Environment

Copy `.env.example` to `.env` and set your production secrets before starting:

```bash
cp .env.example .env
```

Recommended production values:

- `NODE_ENV=production` (disables `?agent=1` auth bypass and enables static production serving from `dist/`)
- `DATABASE_PATH=/data/rikin.db` (or another persistent disk path)
- `UPLOADS_DIR=/data/uploads` (keeps job photos and PDF/image attachments on persistent storage)
- `APP_URL=https://dispatch.example.com` (public HTTPS origin used in outbound review and customer email links behind a reverse proxy)
- `ADMIN_PASSWORD` and `ADMIN_PIN` (overrides the initial `admin1234` / `1234` defaults)
- `SETTINGS_ENCRYPTION_KEY` (256-bit random passphrase; generate with `openssl rand -base64 32`)

> **Important:** Keep `ALLOW_AGENT_BYPASS` unset or `false` in production so every protected API endpoint requires an authenticated session or Bearer token.

---

## 2. Option A — Deploy with Docker Compose

```bash
docker compose up -d --build
```

Verify health:

```bash
curl http://localhost:3000/api/health
# -> {"ok":true,"status":"healthy","db":"connected",...}
```

Database and uploaded attachments persist in the named `rikin_data` Docker volume (`/data`).

---

## 3. Option B — Deploy on a Node.js VPS (`systemd`)

1. Install dependencies and compile the frontend bundle:

```bash
npm install
npm run build
```

2. Run the production server:

```bash
npm start
```

3. Example `/etc/systemd/system/rikin.service`:

```ini
[Unit]
Description=Rikin
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/rikin
EnvironmentFile=/opt/rikin/.env
ExecStart=/opt/rikin/node_modules/.bin/tsx server.ts
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

---

## 4. Reverse Proxy & WebSocket Setup (HTTPS)

Rikin uses `X-Forwarded-Proto` to set `Secure; HttpOnly; SameSite=None; Partitioned` session cookies behind TLS proxies, and serves real-time dispatch/GPS updates over `/api/ws`.

### Caddy Example

```caddyfile
dispatch.example.com {
  reverse_proxy 127.0.0.1:3000
}
```

### Nginx Example

```nginx
server {
  listen 443 ssl http2;
  server_name dispatch.example.com;

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
  }
}
```

---

## 5. Backups

Because SQLite runs in WAL mode, back up the database safely using SQLite's online backup command rather than copying raw files mid-write:

```bash
sqlite3 /data/rikin.db ".backup '/backups/rikin-$(date +%F).db'"
```

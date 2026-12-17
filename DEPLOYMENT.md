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
- `APP_URL=https://ops.example.com` (public HTTPS origin used in outbound review and customer email links behind a reverse proxy)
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

## 4. Reverse Proxy, Real-Time SSE & Embedded Accounting (HTTPS)

Rikin uses `X-Forwarded-Proto` to set `Secure; HttpOnly; SameSite=None; Partitioned` session cookies behind TLS proxies, serves real-time ticket/inventory sync over Server-Sent Events (`/api/events`), and supports live GPS updates over `/api/ws`.

### Coolify + Traefik (`coolify-proxy`)

When deploying Rikin on Coolify behind the built-in Traefik proxy (`coolify-proxy`) at a domain such as `https://ops.example.com`:

1. **Predefined Network & Bigcapital Internal Resolution:**
   - Enable **Connect to Predefined Network (`coolify`)** in the Network settings of **both** the Rikin resource and the Bigcapital resource so both stacks share the `coolify` Docker network.
   - On the **Bigcapital** service, **disable Consistent Container Names** so its internal proxy container resolves cleanly at `http://bigcapital-proxy:80` from Rikin's Accounting settings (`Bigcapital Internal URL`).
2. **Real-Time SSE (`/api/events`) & Response Compression:**
   - Rikin already sends `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`, and 25-second `: ping` heartbeats.
   - Verify live streaming from your workstation using `curl -N`:
     ```bash
     curl -N -H "Cookie: rikin_session=<session>" https://ops.example.com/api/events
     ```
   - If `curl -N` stalls or buffers heartbeats until connection close, check Coolify/Traefik response compression: disable **Gzip Compression** in the Rikin resource's Coolify **Advanced** settings, or configure your Traefik compress middleware to exclude `text/event-stream`.

### Caddy Example

```caddyfile
ops.example.com {
  reverse_proxy 127.0.0.1:3000
}
```

---

## 5. Backups

Because SQLite runs in WAL mode, back up the database safely using SQLite's online backup command rather than copying raw files mid-write:

```bash
sqlite3 /data/rikin.db ".backup '/backups/rikin-$(date +%F).db'"
```

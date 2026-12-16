<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/rikin-banner-dark.jpg" />
  <img src="docs/images/rikin-banner-light.jpg" alt="Rikin — Field Service Management Platform" width="100%" />
</picture>

# Rikin — Proprietary Field Service Management Platform

**Rikin** is a self-hosted, single-tenant **Field Service Management (FSM)** platform built for operational speed across dispatch, scheduling, field execution, inventory, customer portals, invoicing, and executive analytics. Engineered on **Preact, TypeScript, Hono, WebSockets, and Node.js built-in SQLite (`node:sqlite`)**, Rikin runs as a fast, zero-external-database Node/Docker application with full control over your operational data.

> **Proprietary Software:** Rikin is **not** open-source software. All source code, assets, and documentation are **Copyright © 2026 Rikin. All Rights Reserved.** See [LICENSE](LICENSE) for full terms.

---

## Live Software Tour

All screenshots below are captured directly from the running Rikin application across desktop, dark mode, and mobile field viewports.

| Dashboard & Today's Schedule | Dispatch Board & Live Map |
| --- | --- |
| [![Dashboard](docs/images/dashboard.png)](docs/images/dashboard.png) | [![Dispatch Board](docs/images/dispatch-board.png)](docs/images/dispatch-board.png) |
| **Weekly Calendar Schedule** | **Work Order & Customer Context** |
| [![Weekly Schedule](docs/images/weekly-schedule.png)](docs/images/weekly-schedule.png) | [![Job Detail](docs/images/job-detail.png)](docs/images/job-detail.png) |
| **Operations & Financial KPIs (Dark Mode)** | **Settings, RBAC & Workspace Studio** |
| [![Analytics Dark Mode](docs/images/analytics-dark.png)](docs/images/analytics-dark.png) | [![Admin Settings](docs/images/settings-admin.png)](docs/images/settings-admin.png) |

<details>
<summary><strong>Mobile Field HUD Preview (390×844 Touch Viewport)</strong></summary>

<p align="center">
  <a href="docs/images/field-hud-mobile.png">
    <img src="docs/images/field-hud-mobile.png" alt="Rikin Mobile Field HUD" width="320" />
  </a>
</p>

</details>

---

## Core Platform Capabilities

### Dispatch, Routing & Real-Time Operations
- **Interactive Dispatch Board (`/dispatch`)** — Timeline scheduling lane per technician with unassigned queue, drag-and-drop assignment, status legends, tag filtering, stop sequencing, and route optimization.
- **Live Map & Technician GPS Tracking** — Real-time WebSocket technician location updates (`/api/ws`), 24-hour breadcrumb trails, and map visualization defaulting to **OpenStreetMap / Leaflet + Nominatim** with optional **Google Maps Platform** support.
- **Weekly Calendar & Recurring PM (`/schedule`, `/recurring`)** — Color-coded weekly schedule grid and automated recurring preventive-maintenance job generation.
- **Rapid Call Intake (`Alt + Shift + N`) & Global Search (`Ctrl/Cmd + K`)** — Keyboard-first dispatch intake drawer and instant cross-workspace search across jobs, customers, assets, and invoices.

### Field Execution & Offline Readiness
- **Field HUD (`/field`)** — Touch-first mobile technician workspace showing ordered daily stops, one-tap navigation links, job packets, barcode/QR scanning, photo capture, customer signature pads, voice notes, and status transitions.
- **Offline Field Access (`service-worker.js` + IndexedDB)** — Caches today's schedule, job packets, materials, and pricebook reads on-device when signal drops, marks read-only state clearly, and supports explicit **Clear saved data** before device handoff.
- **Equipment Lifecycle & Sites (`/assets/:id`)** — Multi-site customer locations with contacts, timezones, access/safety notes, serialized equipment registration, warranty tracking, site moves, and immutable repair history snapshots.
- **PDF Service Reports & Work Order Audits** — Generate printable/downloadable PDF service reports and inspect immutable field-level edit audit logs per job.

### CRM, Quoting, Inventory & Finance
- **Customers & Self-Service Customer Portal (`/customers/:id`, `/portal/:token`)** — Full customer directory, lifetime job and revenue context inside every ticket, and zero-login tokenized portals for quote approval, service tracking, and online invoice payment.
- **Quotes & Estimates (`/quotes`)** — Build itemized estimates with pricebook items, collect customer portal approval, and convert approved quotes straight into scheduled jobs or invoices.
- **Materials, Vans, Parts Boxes & RMA Queue (`/materials`, `/parts-queue`)** — Track stock quantities, van deductions, packed job kits (`parts_boxes`), serialized part units (`P-xxxx`) with distributor invoice provenance, purchase orders, and warranty RMA credit workflows.
- **Invoicing, Stripe Payments & Executive KPIs (`/invoices`, `/analytics`)** — Generate itemized invoices from jobs, accept online card payments via **Stripe** webhooks, and analyze period revenue, gross margin (COGS), first-time fix rate, average ticket value, wrench-vs-drive ratio, and unpaid receivables with CSV export.

### Security, Governance & Customization
- **Session Auth, RBAC & Admin Step-Up PIN** — Scoped `HttpOnly` cookie and Bearer token authentication, role presets (System Admin, Dispatcher, Technician, Warehouse, Read-Only) with per-user permission overrides, and time-boxed **Admin PIN** step-up verification for sensitive settings, user management, and secrets.
- **Encrypted Settings Vault** — Sensitive API keys and integration secrets stored in SQLite are encrypted using AES-256-GCM (`SETTINGS_ENCRYPTION_KEY`).
- **Workspace Brand Studio & Custom Fields** — White-label company name, logo, accent presets (`Swiss Cobalt`, `Field Emerald`, `Slate Ink`, `Signal Amber`, `Service Crimson`), comfortable/compact density, light/dark themes, custom fields, and entity tags.

---

## Integrations & Mobile Distribution

- **Accounting Bridge (`/accounting/*`, `Settings → Accounting`)** — Optional toggleable Bigcapital accounting reverse-proxy inside Rikin's workspace plus idempotent background sync for customers, paid invoices, payments, and vendor bills with failure logs and manual retry controls.
- **Automated Google Review Funnel (`/rate/:token`)** — Configurable post-job or post-payment review outreach with throttled persistent queue processing, sentiment gating, and a dispatcher Customer Feedback resolution drawer.
- **Unified Lifecycle Notifications (`Settings → Comms`)** — Automated Email (SMTP / Resend / webhook) and SMS (Twilio-compatible webhook) notifications across job lifecycle events plus an internal staff/customer Messages inbox (`/messages`).
- **AI Document & Invoice Ingestion** — Parse PDFs, screenshots, or dispatch notes into structured jobs/invoices using server-side **Google Gemini** (`@google/genai`), OpenAI-compatible endpoints, Ollama, or local CLI adapters.
- **Browser Dispatch Extension (`chrome-extension/`)** — Token-authenticated Chrome extension bridge for extracting intake details from external portals directly into Rikin.
- **Android Field App Hosting & QR Distribution (`Settings → Mobile App`)** — Upload and host workspace `.apk` binaries on persistent storage (`/data/mobile/rikin-locked.apk`), distribute authenticated downloads (`/api/mobile/app.apk`) via local inline SVG QR codes, and notify `RikinNativeAndroid/<version>` shells when newer builds are published.

---

## Built for Every Field Service Vertical

Rikin is 100% vertical-agnostic—configure service types, checklists, templates, pricebook items, custom fields, and tags for any field operation:

| Industry | Typical Workflows |
| --- | --- |
| **HVAC & Refrigeration** | Seasonal PM contracts, emergency no-cool dispatch, serialized equipment warranties, refrigerant/parts tracking |
| **Appliance & Commercial Equipment** | Serialized unit provenance (`P-xxxx`), distributor PO/RMA tracking, multi-site commercial accounts |
| **Plumbing & Electrical** | Rapid call intake, itemized quotes, photo documentation, on-site signature & Stripe invoice payoff |
| **Pest Control & Lawn / Landscaping** | Recurring service schedules, route sequencing, site access notes, automated post-visit review outreach |
| **Cleaning, Locksmith, Roofing & General Trades** | Multi-crew scheduling, checklists, PDF service reports, offline mobile Field HUD |

---

## Quickstart & Self-Hosted Deployment

### Prerequisites
- **Node.js `22.5+`** (required for built-in `node:sqlite`)
- **npm** (or **Docker / Docker Compose** for containerized deployment)

### Local Development

```bash
npm install
cp .env.example .env
npm run dev
```

Rikin starts both the Hono REST/WebSocket backend and Vite SPA on **`http://localhost:3000`** (`http://127.0.0.1:3000`). On first run, the schema initializes automatically in `./data/rikin.db`.

> **First-Time Login:** By default in local environments without `ADMIN_PASSWORD` / `ADMIN_PIN` overrides, an initial `admin` account is seeded (`admin1234` / PIN `1234`) and flags `must_change_password` until updated. Always set `ADMIN_PASSWORD`, `ADMIN_PIN`, and `SETTINGS_ENCRYPTION_KEY` in production.

### Production Build & Docker Compose

```bash
# Containerized production deployment (persists SQLite, uploads, and APK storage in /data)
docker compose up -d --build
```

Or run directly with Node.js:

```bash
npm install
npm run build
npm start
```

Verify server and database health:

```bash
curl http://localhost:3000/api/health
# {"ok":true,"status":"healthy","db":"connected",...}
```

For reverse proxy setup (Caddy/Nginx with WebSockets & `X-Forwarded-Proto`), environment reference, and WAL-safe backups, see **[DEPLOYMENT.md](DEPLOYMENT.md)** and **[.env.example](.env.example)**.

---

## Tech Stack & Architecture

| Layer | Technology |
| --- | --- |
| **Frontend** | Preact 10, TypeScript, Vite 6, Lucide Preact, Swiss Slate CSS design tokens |
| **Backend & API** | Hono, `@hono/zod-openapi`, `@hono/node-server`, Node.js `22.5+` |
| **Database** | Built-in `node:sqlite` (`DatabaseSync` in WAL mode with UUID primary keys) |
| **Real-Time** | Native WebSockets (`ws`) for live dispatch sync & GPS broadcasts |
| **Maps & Routing** | Leaflet + OpenStreetMap / Nominatim (default), optional Google Maps JS API |
| **Payments & Comms** | Stripe, Nodemailer (SMTP), configurable Email/SMS/Webhook hooks |
| **Utilities** | Zod validation, `qrcode`, `html5-qrcode`, `unpdf`, `@google/genai` |

### High-Level Code Structure

```text
server.ts                     # HTTP server entrypoint (Vite dev middleware or dist/ static + Hono + WS)
src/
  shared/                     # Shared RBAC permission matrix, custom field rules, mobile semver helpers
  server/
    schema.sql                # Core UUID-based SQLite DDL (jobs, customers, assets, parts, invoices, etc.)
    db.ts                     # node:sqlite connection, WAL pragmas, parameterized helpers & transactions
    index.ts                  # Hono OpenAPI router, middleware, and feature route registration
    routes/                   # Accounting proxy, Google review funnel, browser bridge, Android APK routes
    services/                 # Background workers (e.g. Bigcapital REST API sync service)
    middleware/               # Auth session, RBAC, Admin Step-Up PIN, and idempotency middleware
    lib/                      # Auth store, AES-256-GCM crypto, AI parser adapters, notifications, WS hub
  client/
    app.tsx                   # SPA shell, auth bootstrap, routing, global banners & modals
    tokens.css / styles.css   # Swiss Slate light/dark design tokens and component styling
    components/               # Dispatch, schedule, Field HUD, jobs, CRM, inventory, analytics & settings UI
    hooks/                    # App state, routing, connectivity, and WebSocket subscriptions
```

---

## Key API Domains

All protected endpoints under `/api/*` enforce authenticated sessions and granular RBAC permissions (with OpenAPI schemas exposed via `@hono/zod-openapi`).

| Domain | Representative Endpoints |
| --- | --- |
| **Health & Auth** | `GET /api/health`, `POST /api/auth/login`, `GET /api/auth/me`, `POST /api/auth/verify-admin-pin`, `GET/POST /api/admin/users` |
| **Dispatch & Schedule** | `GET /api/stats`, `GET /api/dispatch`, `GET /api/schedule`, `POST /api/technicians/:id/location`, `WS /api/ws` |
| **Jobs & Field Ops** | `GET/POST /api/jobs`, `GET/PUT/DELETE /api/jobs/:id`, `POST /api/jobs/:id/checklist`, `POST /api/jobs/:id/photos`, `POST /api/jobs/:id/invoice` |
| **CRM & Equipment** | `GET/POST /api/customers`, `GET/POST /api/customers/:id/sites`, `GET/POST /api/customers/:id/assets`, `GET /api/assets/:id/history` |
| **Inventory & Parts** | `GET/POST /api/materials`, `GET/POST /api/parts-boxes`, `GET/POST /api/part-units`, `GET/POST /api/purchase-orders` |
| **Finance & Analytics** | `GET/POST /api/quotes`, `GET/POST /api/invoices`, `GET /api/analytics/kpis`, `POST /api/stripe/webhook` |
| **Integrations & Mobile** | `GET/PUT /api/settings/accounting`, `ALL /accounting/*`, `GET/POST /api/reviews/*`, `GET /api/public/app-version`, `POST /api/settings/mobile/apk`, `GET /api/mobile/app.apk` |
| **Customer & Review Portals** | `GET /api/portal/:token`, `GET /api/public/reviews/:token` |

---

## Testing & Verification

```bash
# Run full automated integration & unit test suite
npm test

# TypeScript static typecheck
npm run lint

# Production frontend bundle check
npm run build
```

All tests create isolated temporary SQLite databases and clean up automatically after execution.

---

## License

**Proprietary Software — Copyright © 2026 Rikin. All Rights Reserved.**

Unauthorized copying, modification, distribution, sublicensing, hosting, or commercial use of this software, via any medium, is strictly prohibited without prior written permission from Rikin. See **[LICENSE](LICENSE)** for the full proprietary license notice.

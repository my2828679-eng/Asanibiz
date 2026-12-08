# AsaniBiz — Cloudflare Production Deployment & Migration Guide

This guide covers deploying **AsaniBiz** to **Cloudflare Workers**, **Cloudflare D1 (SQLite)**, **Cloudflare R2 Object Storage**, and **Cloudflare Workers AI** while preserving existing business data from local SQLite (`data/asanibiz.sqlite`).

---

## 1. Architecture Overview

| Layer | Local / Preview (`server.ts`) | Cloudflare Production (`src/worker/index.ts`) |
| --- | --- | --- |
| **Compute** | Node.js + Express + Vite (`port 3000`) | Cloudflare Workers (`[assets]` serving `./dist`) |
| **Database** | SQLite (`data/asanibiz.sqlite`) | Cloudflare D1 (`DB` binding, 35 tables + migrations) |
| **Object Storage** | `LocalR2CompatibleStorage` (`data/r2_objects/`) | Cloudflare R2 (`DOCUMENTS_BUCKET` binding) |
| **AI Inference** | Remote Workers AI REST (`CLOUDFLARE_ACCOUNT_ID` + `CLOUDFLARE_API_TOKEN`) or deterministic local engine | Native `env.AI` binding (`[ai]`) — zero external keys needed |
| **Authentication** | Signed HMAC-SHA256 sessions + PBKDF2-SHA256 shop PINs | Identical WebCrypto HMAC-SHA256 + `auth_sessions` in D1 |

---

## 2. Prerequisites

1. **Node.js 22+** and **npm** installed.
2. **Wrangler CLI** authenticated against your Cloudflare account:
   ```bash
   npx wrangler login
   npx wrangler whoami
   ```
3. Verify local migrations and database schema integrity before touching production:
   ```bash
   npm run db:verify-migrations
   ```

---

## 3. Provision Cloudflare D1 & Apply Migrations

**Important:** the `database_id` currently present in `wrangler.toml` is an intentional placeholder. A real Cloudflare D1 database ID is account-specific and cannot be guessed. Create the database first, then replace the placeholder with the exact ID returned by Wrangler. Also create both R2 buckets listed in `wrangler.toml` before deploying.

Do not push `data/asanibiz.sqlite`, `data/backups/`, or generated D1 exports to a public GitHub repository. These files contain private shop data. The archive retains them locally, and `.gitignore` excludes them from future commits.

1. Create the D1 database:
   ```bash
   npx wrangler d1 create asanibiz-db
   ```
2. Copy the returned `database_id` into `/wrangler.toml` under `[[d1_databases]]`:
   ```toml
   [[d1_databases]]
   binding = "DB"
   database_name = "asanibiz-db"
   database_id = "<YOUR_D1_DATABASE_ID>"
   migrations_dir = "migrations"
   ```
3. Apply forward-only migrations to staging/remote D1:
   - `0001_initial_schema.sql` — 29 core AsaniBiz accounting, inventory, khata, staff, transport, and telemetry tables
   - `0002_auth_sessions_and_sync.sql` — `auth_sessions` and `offline_sync_receipts`
   - `0003_document_attachments_and_dedup.sql` — `document_attachments`, `backups_metadata`, and duplicate-invoice indexes
   - `0004_referrals_and_ai_usage.sql` — referral attribution/events and per-business AI usage logs
   - `0005_proactive_business_alerts.sql` — tenant-scoped proactive alert inbox for scheduled Business X-Ray monitoring
   - `0006_ai_action_audit.sql` — per-business approval/denial/execution audit history for AI Munshi actions
   - `0007_ai_conversation_memory.sql` — bounded, tenant-scoped AI Munshi conversation summary, recent turns, and explicitly saved shop facts

   ```bash
   # Test against local D1 emulator first
   npx wrangler d1 migrations apply asanibiz-db --local

   # Apply to remote production D1
   npx wrangler d1 migrations apply asanibiz-db --remote
   ```

---

## 4. Safe Data Migration from Local SQLite (`data/asanibiz.sqlite`) to D1

Never overwrite or delete existing shop records without a verified backup:

1. **Create a separate binary SQLite backup** first:
   ```bash
   npx tsx scripts/d1-migrate-tool.ts backup
   ```
2. **Create the D1-compatible logical export**:
   ```bash
   npx tsx scripts/d1-migrate-tool.ts export-d1
   ```
   The binary snapshot and SQL export are written under `data/backups/`. The SQL dump is ordered to respect foreign-key parent/child dependencies.
3. **Import into Cloudflare D1**:
   ```bash
   npx wrangler d1 execute asanibiz-db --remote --file=./data/backups/<d1_data_export-file>.sql
   ```
4. **Verify row counts** in D1 match SQLite (`businesses`, `customers`, `suppliers`, `products`, `sales`, `purchases`, `khata_transactions`, `financial_transactions`).

---

## 5. Provision Cloudflare R2 Bucket

1. Create the production and preview R2 buckets referenced in `/wrangler.toml`:
   ```bash
   npx wrangler r2 bucket create asanibiz-documents
   npx wrangler r2 bucket create asanibiz-documents-preview
   ```
2. R2 stores all files isolated by strict business key prefixes:
   - `<businessId>/documents/*` — Paperclip bills, receipts, PDFs, stock lists
   - `<businessId>/logos/*` — Shop header/bill logos
   - `<businessId>/products/*` — Product photos
   - `<businessId>/backups/*` — SHA-256 verified JSON backups & pre-restore safety snapshots

---

## 6. Configure Production Secrets

Production refuses default development fallbacks for session signing and admin login. Set both required secrets via Wrangler (never commit secrets into `wrangler.toml` or `.env`):

```bash
# Generate a strong 32+ byte random signing secret
npx wrangler secret put AUTH_SESSION_SECRET

# Strong admin password/access key for Platform Admin Portal (/api/admin/login)
npx wrangler secret put ADMIN_ACCESS_KEY
```

Confirm `ADMIN_EMAIL` in `/wrangler.toml` (`[vars]`) matches your administrator email.

*(Workers AI runs directly through `[ai] binding = "AI"` in production — no `CLOUDFLARE_API_TOKEN` secret is required inside the Worker.)*

---

## 7. Build & Deploy

1. Run full pre-deploy verification locally:
   ```bash
   npm run build
   npx tsx scripts/d1-migrate-tool.ts verify-mig
   npx tsx src/server/platform/test-step2-apis.ts
   npx tsx src/server/platform/test-phase-a-compat.ts
   npx tsx src/server/platform/test-phase-b-ai.ts
   npx tsx src/server/platform/test-production-readiness.ts
   ```
2. Optional local Wrangler staging smoke test:
   ```bash
   npx wrangler dev
   ```
3. Deploy Worker + static PWA assets (`./dist`) to Cloudflare:
   ```bash
   npx wrangler deploy
   ```

---

## 8. Post-Deploy Verification Checklist

1. `GET https://<your-worker-domain>/api/health` returns `{ "status": "ok", "runtime": "cloudflare-worker", "d1Configured": true, "r2Configured": true, "workersAIConfigured": true }`.
2. Unauthenticated `GET /api/products` fails closed with `401`.
3. Opening the app bootstraps `/api/auth/session` (or prompts for Shop Security PIN if set).
4. Uploading an invoice via **AI Munshi Paperclip**:
   - Original file is stored in R2 and visible in preview
   - Extracted line items/parties match existing D1 records
   - No ledger/stock changes occur until **Confirm & Save** (`userApproved: true`)
   - Re-submitting the same file or invoice triggers the `409` duplicate warning
5. **Settings -> Cloud Backup (R2)** exports a SHA-256 snapshot and lists it cleanly.
6. Mobile PWA install banner/instructions work on Android Chrome and iOS Safari, and offline IndexedDB operations sync via `/api/sync/batch` once online.

---

## 9. Backup & Rollback Procedure

- **Before every restore or major schema change**, export a backup via **Settings -> Cloud Backup (R2)** (`GET /api/backups/export?saveToR2=true`).
- Every atomic restore (`POST /api/backups/restore`) automatically saves a **Pre-Restore Safety Snapshot** to R2 before replacing records, and validates the SHA-256 checksum (`400` on tampering) and business ID (`403` on cross-tenant mismatch).
- For D1 full-database rollback, restore from the pre-migration SQLite/D1 export snapshot via `wrangler d1 time-travel restore asanibiz-db --timestamp=<ISO_TIMESTAMP>`.


## Proactive Business X-Ray monitoring

The Worker includes an hourly Cron Trigger (`0 * * * *`). After applying migration `0005_proactive_business_alerts.sql`, it checks each business using deterministic database rules (low stock, large customer balances, unsettled salesman cash, expiry/wastage alerts, supplier payables, and daily closing reminders). Active findings are stored per business in `business_alert_events`; resolved findings are closed automatically. The app displays unread counts on the AI Munshi entry points and refreshes the badge every five minutes while the app is open. The `/api/ai-munshi/notifications` endpoint returns the authenticated business's active inbox, and `/api/ai-munshi/notifications/acknowledge` marks an alert as acknowledged.

This monitor is read-only and does not call an LLM or execute financial actions. It is designed to keep routine monitoring at zero LLM-token cost. The AI Munshi's Action Agent must still require explicit user confirmation before any mutation. Missing approval is denied by default, and each denied/succeeded/failed action is recorded in `ai_action_audit_logs`; authenticated businesses can review recent entries at `/api/ai-munshi/action-history`.

## AI Munshi agent patterns (adapted to the existing TypeScript / Cloudflare stack)

The five patterns from [KDnuggets — 5 Useful Python Scripts for Building Your First AI Agent](https://www.kdnuggets.com/5-useful-python-scripts-for-building-your-first-ai-agent) are being adapted to the existing app rather than adding a separate Python runtime or heavyweight agent framework:

1. **ReAct / tool-use loop:** Business X-Ray runs a bounded, allow-listed, read-only tool sequence (`business_summary`, `smart_alerts`, `inventory_snapshot`) and records observations. It cannot evaluate arbitrary code or write business records.
2. **Type-safe agent output:** `sanitizeActionProposal` accepts only known action types, validates fields and positive numeric values, and forces confirmation for financial or external-send actions.
3. **Planner-executor:** `parseMultiStepCommand` accepts at most five planned segments; oversized plans are rejected instead of partially executed; unsupported segments are not auto-executed. Existing deterministic multi-step POS routing prepares a draft only. Automatic model-driven re-planning after a failed step is not yet enabled; ambiguous steps must be clarified rather than guessed.
4. **Memory manager:** AI Munshi stores up to 8 recent turns, a 1,200-character extractive rolling summary, and up to 20 explicitly saved shop facts in tenant-scoped D1/SQLite memory. Only keyword-relevant summary/facts are added to the prompt. Use `/remember ...` or `yaad rakho ...` to save a shop-specific fact. Updates use atomic upserts and require no LLM call.
5. **Human-in-the-loop gatekeeper:** Every financial write, staff advance, and external WhatsApp share requires an owner-role session plus explicit confirmation. Action endpoints fail closed when `userApproved` is missing or false, use the proposal message ID as an idempotency key to avoid duplicate transactions after network retries, and audit processing/denied/succeeded/failed outcomes in `ai_action_audit_logs`. No always-allow bypass is provided.

Routine checks use database rules and do not consume LLM tokens. The model is reserved for requests that need language reasoning or synthesis.

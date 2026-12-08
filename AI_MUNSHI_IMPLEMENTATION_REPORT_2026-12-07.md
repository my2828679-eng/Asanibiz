# AsaniBiz — AI Munshi Integration & Cloudflare Readiness Report

Date: 2026-12-07
Base source: `asanibiz-nov-17-2026-1-56-48-pm(1).zip`

## Changes made

1. Kept the existing React/Vite application, Worker runtime, D1 migrations, R2 integration, AI Munshi, Qwen provider, referral services, and local SQLite database. No rebuild/replacement project was created.
2. Removed fake/demo admin businesses, payment records, referrals, AI usage rows, and activity rows from the AdminContext defaults. Existing cached demo business/payment rows are filtered out when loaded.
3. Removed the Admin UI's Demo Data toggle. Admin listing now hides demo businesses by default.
4. Removed fabricated current-store contact details, city, trial/renewal dates, AI request/token counts, and reward points. Missing values are left empty/zero instead of being presented as real data.
5. Removed hard-coded fake monthly registration and alert counts from Admin statistics.
6. Updated project metadata and added `db:verify-migrations` script.
7. Replaced the generic Google AI Studio README with AsaniBiz-specific local/deployment guidance.
8. Corrected deployment documentation: migration command is `export-d1`; binary backup is a separate `backup` command; documented migration 0004 and the correct export folder.
9. Added Git ignore rules for local SQLite databases, backups, R2 local objects, and generated migration exports to reduce the risk of exposing private shop data in GitHub.

## Verification performed

- Original SQLite `PRAGMA integrity_check`: `ok`.
- Original SQLite foreign-key check: 0 errors.
- Original SQLite: 33 tables and 1,572 total rows.
- Applied all four migration files to a fresh SQLite database: successful.
- Replayed the source data into the migrated schema: successful.
- Compared row counts for every source table: no mismatches.
- Migrated target database integrity: `ok`.
- Migrated target foreign-key check: 0 errors.
- TypeScript/TSX syntax parsing: no parse errors across `src`, `scripts`, `server.ts`, and `vite.config.ts`.

## Remaining account-specific / environment steps

These cannot be completed without access to the owner's Cloudflare account:

1. Replace the placeholder `database_id` in `wrangler.toml` with the real ID returned by `npx wrangler d1 create asanibiz-db`.
2. Create the production and preview R2 buckets named in `wrangler.toml`.
3. Set `AUTH_SESSION_SECRET` and `ADMIN_ACCESS_KEY` using `wrangler secret put`.
4. Apply migrations to the real D1 database, import the generated SQL export, and verify production row counts.
5. Build and deploy from the owner's Termux/GitHub environment.

## Build limitation during this review

`npm install` did not complete in this environment (dependency download timed out). Therefore `npm run build`, full TypeScript type-checking with project dependencies, Wrangler staging, and production deployment have **not** been certified here. The syntax and SQLite migration/data replay checks above did pass. Do not treat this archive as already deployed or as having passed a full production build.

## Important data note

The source `data/asanibiz.sqlite` and its included backups were retained in the archive. The new `.gitignore` rules prevent them from being added to future Git commits, but do not delete them from this local archive. Keep a separate backup before migration or restore.


## AI Munshi implementation update (2026-12-07)

- Added an authenticated read-only `/api/ai-munshi/business-xray` endpoint in both Cloudflare Worker and Express preview runtimes. The Worker X-Ray combines live summaries with smart alerts and deterministic checks for below-cost pricing, thin margins, stock-ledger mismatches, 30-day dead stock, falling 7-day gross margin, rising net customer credit, and capital tied up in stock plus receivables. It makes no LLM call.
- Added a mobile-friendly X-Ray action in the existing AI Munshi drawer. It returns sales, customer credit exposure, cash, and prioritized findings in the same chat thread.
- Added migration `0005_proactive_business_alerts.sql` and matching Node preview schema initialization for a tenant-scoped persistent alert inbox.
- Added migration `0006_ai_action_audit.sql` and matching Node preview schema initialization for AI action approvals, denials, and outcomes.
- Added migration `0007_ai_conversation_memory.sql` and matching Node preview schema initialization for bounded per-business conversation memory, rolling summaries, and explicitly saved shop facts.
- Added a bounded memory manager with 8 recent turns, a 1,200-character rolling summary, and up to 20 explicitly saved shop facts (`/remember ...` or `yaad rakho ...`). Relevant memory only is injected into chat context; summary and fact updates are deterministic and use no LLM tokens.
- Added an hourly Cloudflare Cron Trigger and scheduled monitor. It checks low stock, high customer balances, unsettled salesman cash, supplier payables, daily closing, below-cost pricing, stock-ledger mismatches, dead stock, and rising net customer credit. It upserts active alerts, closes resolved alerts, and preserves acknowledgement while an issue remains active; a reappearing resolved issue becomes unread again.
- Added authenticated notification-list and acknowledgement endpoints, with unread badges in the mobile BottomNav, Navbar, Sidebar, and dashboard. While the app is open, the badge refreshes every five minutes; Cloudflare Cron stores the background findings hourly. Native push notifications while the app is fully closed are not implemented yet; the unread alerts appear when the merchant next opens the app.
- Explicit safety boundary: scheduled monitoring is read-only; it never changes stock, khata, payments, expenses, or cash. The existing UI now sends approved financial writes through the authenticated server Action Agent (udhaar, receipts, expenses, stock adjustments, supplier payments, account transfers, and staff advances); WhatsApp share approval is audited before the share composer opens. Action execution is owner-role-only and fails closed (missing `userApproved` defaults to false), uses the proposal message ID as an idempotency key to prevent duplicate writes after retries, logs denied/processing/succeeded/failed outcomes, and exposes an owner-authenticated action-history endpoint. A UI-side double-submit guard prevents rapid duplicate confirmation taps.
- Validation completed: Phase A compatibility tests passed; Phase B AI/Worker tests passed, including Business X-Ray, scheduled alert creation/resolution/reopening, notification acknowledgement, persistent memory recall, denied and approved actions, idempotent retry without duplicate expense rows, and a cash-to-bank transfer. TypeScript/TSX transpile syntax checks passed for all changed Worker, UI, DB, service, and Express files. All seven migrations applied to a fresh SQLite database; integrity check `ok`, foreign-key errors `0`. Node preview schema initialization created all new tables. Direct Node Action Agent tests passed for cash-to-bank transfer, supplier payment, staff advance, and insufficient-balance rejection. X-Ray SQL checks passed against synthetic business records.
- Not yet certified: full `npm run build`, dependency-backed type-check, the Express-dependent Step 2 API suite, D1 staging, Cron execution in the real Cloudflare account, and live deployment. `npm install --ignore-scripts` again timed out because dependencies were unavailable; Phase A and Phase B tests ran successfully using Node’s TypeScript transform support.

## AI Munshi document retention and automatic backup update (2026-12-08)

- Added migration `0008_document_text_retention_and_image_cleanup.sql` with durable `extracted_text`, extraction completion timestamp, and source-image deletion timestamp fields on `document_attachments`.
- Document extraction now asks the vision model to transcribe all legible text into `rawText`; the full returned transcription is persisted in D1 alongside the structured extracted fields. The existing review payload still carries a short snippet for preview.
- Original scanned images are deleted from R2 only after the merchant explicitly approves and commits the corresponding accounting entry, and only when a useful transcription (at least 20 characters) is present. The original R2 key remains as audit metadata and `r2_deleted_at` records successful deletion. If R2 deletion fails, the image is retained. Logos and product photos are excluded. Unapproved, failed, or incomplete scans are retained.
- Added the document attachment records to business backup/restore snapshots so extracted OCR text and document metadata are included in business backups.
- Extended the existing hourly Worker Cron: proactive monitoring still runs hourly; an independent guard creates at most one automatic R2 business snapshot per 24 hours for each business. Per-business failures are logged without stopping backups for other businesses.
- Updated the authenticated documents listing to expose the saved transcription and image-deletion timestamp to the existing client.

### Verification in this environment

- New migration 0008 applied after migrations 0001–0007 to a fresh in-memory SQLite database: PASS.
- SQLite integrity check: `ok`; foreign-key check: 0 errors.
- TypeScript syntax transpilation for `src/platform/documentService.ts`, `src/worker/index.ts`, and `server.ts`: PASS.

### Not certified / remaining deployment work

- Full dependency-backed `npm run build` and semantic TypeScript type-check were not run because this archive has no installed dependencies/lockfile in the working environment.
- No live Cloudflare D1/R2 account is connected here. The placeholder D1 ID remains unchanged; migration 0008 and Cron behavior must be applied/verified against the real account after its D1 ID and R2 binding are configured.
- Automatic backups are currently retained in R2 without an automatic expiry/deletion policy. This avoids deleting historical backup copies, but storage usage should be reviewed as merchant count grows.
- OCR transcription quality depends on the configured vision model and legibility of the uploaded image; the system intentionally keeps the source image when the transcription is too short or deletion fails.

## UI and no-R2 receipt OCR update (2026-12-08)

- Receipt scanner single and batch flows no longer make background uploads of receipt photos to R2. The image is submitted to the Worker for in-memory vision processing; the OCR transcription and parsed fields are saved in D1 as a document record using a `no-r2/` metadata sentinel, not an R2 object. The image itself is not retained in R2. Product photos and business logos retain their existing storage flow.
- AI Munshi document attachments from gallery/camera are also processed without writing scanned image bytes to R2. Their OCR text and metadata remain in D1. Non-image documents and assets continue to use the existing R2 flow.
- Receipt vision extraction now requests and returns a full `rawText` transcription. Transcriptions are persisted with the receipt record when usable text is returned; low-quality/offline fallback does not fabricate a transcription.
- The merchant dashboard no longer renders the Package & Account card. Settings is emphasized in the desktop sidebar and moved near the top of the mobile navigation, with a dedicated prominent sidebar shortcut.
- Replaced the landing-page hero's emblem/photo showcase with a lightweight light-blue-to-dark-blue CSS panel; removed the unused hero emblem image assets.
- Validation after these changes: TypeScript/TSX syntax transpilation passed for all eight changed source files. Migrations 0001–0008 applied to fresh in-memory SQLite; integrity check `ok`; foreign-key check `0` errors. Full `npm run build` remains unverified because `npm install` timed out in this environment.
- Important: receipt scan images are transiently present in request/processing memory only; OCR text is the retained record. The document-review card now offers a browser Print / Save as PDF action for its extracted transcription. A dedicated historical saved-documents browser with one-click PDF retrieval still needs a full end-to-end UI test/implementation.

- The AI Munshi document-review card includes a Print / Save as PDF action for the extracted text. The browser print dialog can save the transcription as PDF; this is not a server-side PDF renderer.

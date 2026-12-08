-- ============================================================================
-- AsaniBiz Cloudflare D1 Migration 0002: Auth Sessions, Sync Idempotency & Backups
-- Forward-only migration adding session security, offline sync receipts, and backup registry.
-- ============================================================================

-- 30. Authenticated Business & Admin Sessions (HMAC-SHA256 verified + server-side revocable)
CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('owner', 'manager', 'cashier', 'staff', 'admin')),
  pin_protected INTEGER NOT NULL DEFAULT 0,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_biz ON auth_sessions(business_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_token ON auth_sessions(token_hash);

-- 31. Dedicated Offline Sync Receipts (prevents duplicate offline queue replays)
CREATE TABLE IF NOT EXISTS offline_sync_receipts (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  operation_type TEXT NOT NULL,
  entity_id TEXT,
  result_json TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(business_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_offline_sync_biz ON offline_sync_receipts(business_id, created_at);

-- 32. Cloud Backup Archive Registry (tracks D1/SQLite snapshots stored in Cloudflare R2)
CREATE TABLE IF NOT EXISTS backups_metadata (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  r2_key TEXT NOT NULL UNIQUE,
  sha256_hash TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0),
  record_counts_json TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'Owner',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_backups_biz ON backups_metadata(business_id, created_at);
CREATE INDEX IF NOT EXISTS idx_cash_reconcil_biz_date ON cash_reconciliations(business_id, date);
CREATE INDEX IF NOT EXISTS idx_purchases_sup_inv ON purchases(business_id, supplier_invoice_no);

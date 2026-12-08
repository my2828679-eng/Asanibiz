-- Audit trail for AI Munshi action proposals, approvals, denials, and execution outcomes.
CREATE TABLE IF NOT EXISTS ai_action_audit_logs (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  action_type TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  approved INTEGER NOT NULL DEFAULT 0 CHECK (approved IN (0, 1)),
  idempotency_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('processing', 'denied', 'succeeded', 'failed')),
  result_message TEXT,
  result_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_action_audit_business
  ON ai_action_audit_logs(business_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_action_audit_idempotency
  ON ai_action_audit_logs(business_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

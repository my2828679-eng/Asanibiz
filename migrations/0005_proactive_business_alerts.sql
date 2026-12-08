-- Additive, tenant-scoped inbox for proactive Business X-Ray alerts.
CREATE TABLE IF NOT EXISTS business_alert_events (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  alert_key TEXT NOT NULL,
  alert_type TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('high', 'medium', 'info')),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  recommended_action TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  resolved_at TEXT,
  acknowledged_at TEXT,
  UNIQUE (business_id, alert_key)
);
CREATE INDEX IF NOT EXISTS idx_business_alert_events_inbox
  ON business_alert_events(business_id, resolved_at, acknowledged_at, severity, last_seen_at);

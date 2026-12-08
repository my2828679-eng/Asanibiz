-- Tenant-scoped bounded memory for AI Munshi; stores only a short summary and recent turns.
CREATE TABLE IF NOT EXISTS ai_conversation_memory (
  business_id TEXT PRIMARY KEY REFERENCES businesses(id) ON DELETE CASCADE,
  rolling_summary TEXT NOT NULL DEFAULT '',
  recent_turns_json TEXT NOT NULL DEFAULT '[]',
  long_term_facts_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

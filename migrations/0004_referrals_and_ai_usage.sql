-- ============================================================================
-- Migration 0004: Real Referral Program & Per-Business AI Usage Logs
-- ============================================================================

CREATE TABLE IF NOT EXISTS business_referrals (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL UNIQUE,
  referral_code TEXT NOT NULL UNIQUE,
  referred_by_code TEXT,
  total_referred INTEGER DEFAULT 0,
  converted_paid INTEGER DEFAULT 0,
  reward_credits_pkr INTEGER DEFAULT 0,
  status TEXT DEFAULT 'active',
  created_at TEXT NOT NULL,
  FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS referral_events (
  id TEXT PRIMARY KEY,
  referrer_business_id TEXT NOT NULL,
  referred_business_id TEXT NOT NULL UNIQUE,
  subscription_status TEXT DEFAULT 'free',
  reward_status TEXT DEFAULT 'pending',
  reward_amount_pkr INTEGER DEFAULT 500,
  created_at TEXT NOT NULL,
  approved_at TEXT,
  FOREIGN KEY (referrer_business_id) REFERENCES businesses(id) ON DELETE CASCADE,
  FOREIGN KEY (referred_business_id) REFERENCES businesses(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ai_usage_logs (
  id TEXT PRIMARY KEY,
  business_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_tokens INTEGER DEFAULT 0,
  completion_tokens INTEGER DEFAULT 0,
  cost_pkr REAL DEFAULT 0,
  created_at TEXT NOT NULL,
  FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_business_referrals_code ON business_referrals(referral_code);
CREATE INDEX IF NOT EXISTS idx_referral_events_referrer ON referral_events(referrer_business_id);
CREATE INDEX IF NOT EXISTS idx_ai_usage_logs_biz ON ai_usage_logs(business_id);

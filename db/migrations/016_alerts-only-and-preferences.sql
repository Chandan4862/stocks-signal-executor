-- Alerts-only onboarding mode, user instrument preferences,
-- durable per-user alert delivery deduplication, and global alert cap.

-- UP

-- 1. User mode & alert opt-in flag
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'EXECUTION'
    CHECK (mode IN ('EXECUTION', 'ALERTS_ONLY')),
  ADD COLUMN IF NOT EXISTS alerts_enabled BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_users_alerts_active
  ON users (status, alerts_enabled)
  WHERE status = 'ACTIVE' AND alerts_enabled = TRUE;

-- 2. Per-user instrument preferences (matches normalized recos.instrument_type)
CREATE TABLE IF NOT EXISTS user_instrument_preferences (
  user_id         BIGINT NOT NULL REFERENCES users(id),
  instrument_type TEXT NOT NULL,
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, instrument_type)
);

CREATE INDEX IF NOT EXISTS idx_user_instrument_prefs_user
  ON user_instrument_preferences (user_id)
  WHERE enabled = TRUE;

-- 3. Durable per-user alert deduplication & daily cap ledger
CREATE TABLE IF NOT EXISTS user_alert_deliveries (
  user_id             BIGINT NOT NULL REFERENCES users(id),
  reco_id             BIGINT NOT NULL,
  delivery_date       DATE NOT NULL,         -- IST YYYY-MM-DD (used for daily cap)
  status              TEXT NOT NULL CHECK (status IN ('RESERVED', 'SENT', 'FAILED')),
  instrument_type     TEXT,
  symbol              TEXT,
  telegram_message_id BIGINT,
  skip_reason         TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at             TIMESTAMPTZ,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, reco_id)
);

CREATE INDEX IF NOT EXISTS idx_user_alert_deliveries_user_date
  ON user_alert_deliveries (user_id, delivery_date, status);

CREATE INDEX IF NOT EXISTS idx_user_alert_deliveries_reco_id
  ON user_alert_deliveries (reco_id);

-- 4. Seed global default alert limit (admin-controlled, hidden from USER_CONFIG_KEYS)
INSERT INTO app_config (key, value)
VALUES ('max_daily_alerts', '5')
ON CONFLICT (key) DO NOTHING;

-- DOWN
-- DELETE FROM app_config WHERE key = 'max_daily_alerts';
-- DROP INDEX IF EXISTS idx_user_alert_deliveries_reco_id;
-- DROP INDEX IF EXISTS idx_user_alert_deliveries_user_date;
-- DROP TABLE IF EXISTS user_alert_deliveries;
-- DROP INDEX IF EXISTS idx_user_instrument_prefs_user;
-- DROP TABLE IF EXISTS user_instrument_preferences;
-- DROP INDEX IF EXISTS idx_users_alerts_active;
-- ALTER TABLE users DROP COLUMN IF EXISTS alerts_enabled;
-- ALTER TABLE users DROP COLUMN IF EXISTS mode;

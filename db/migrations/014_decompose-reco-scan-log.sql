-- Decompose reco_scan_log into:
--   1. recos             (global unique recommendations, no user_id)
--   2. user_reco_results (per-user evaluation outcome, unique per user_id + reco_id)

-- UP

CREATE TABLE IF NOT EXISTS recos (
  reco_id       BIGINT PRIMARY KEY,
  symbol        TEXT,
  reco          JSONB,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_recos_first_seen_at ON recos (first_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_recos_symbol ON recos (symbol);

CREATE TABLE IF NOT EXISTS user_reco_results (
  user_id     BIGINT NOT NULL REFERENCES users(id),
  reco_id     BIGINT NOT NULL,
  outcome     TEXT NOT NULL CHECK (outcome IN ('PLACED', 'SKIPPED', 'ERROR')),
  skip_reason TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, reco_id)
);

CREATE INDEX IF NOT EXISTS idx_user_reco_results_reco_id ON user_reco_results (reco_id);
CREATE INDEX IF NOT EXISTS idx_user_reco_results_updated_at ON user_reco_results (user_id, updated_at DESC);

-- Backfill unique global recos (latest non-null payload per reco_id)
INSERT INTO recos (reco_id, symbol, reco, first_seen_at, last_seen_at)
SELECT DISTINCT ON (reco_id)
  reco_id,
  NULLIF(UPPER(symbol), ''),
  reco,
  MIN(scanned_at) OVER (PARTITION BY reco_id),
  MAX(scanned_at) OVER (PARTITION BY reco_id)
FROM reco_scan_log
ORDER BY reco_id, (reco IS NULL) ASC, scanned_at DESC
ON CONFLICT (reco_id) DO NOTHING;

-- Backfill per-user outcomes (preserve PLACED if later scans logged SKIPPED)
INSERT INTO user_reco_results (user_id, reco_id, outcome, skip_reason, created_at, updated_at)
SELECT DISTINCT ON (user_id, reco_id)
  user_id,
  reco_id,
  outcome,
  skip_reason,
  MIN(scanned_at) OVER (PARTITION BY user_id, reco_id),
  MAX(scanned_at) OVER (PARTITION BY user_id, reco_id)
FROM reco_scan_log
ORDER BY user_id, reco_id, (outcome = 'PLACED') DESC, scanned_at DESC
ON CONFLICT (user_id, reco_id) DO NOTHING;

DROP INDEX IF EXISTS idx_reco_scan_user;
DROP INDEX IF EXISTS idx_reco_scan_log_scanned_at;
DROP TABLE IF EXISTS reco_scan_log;

-- DOWN
-- CREATE TABLE IF NOT EXISTS reco_scan_log (
--   id BIGSERIAL PRIMARY KEY,
--   reco_id BIGINT NOT NULL,
--   symbol TEXT,
--   outcome TEXT NOT NULL,
--   skip_reason TEXT,
--   entry_price NUMERIC(12,2),
--   quantity INTEGER,
--   reco JSONB,
--   scanned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
--   user_id BIGINT NOT NULL REFERENCES users(id)
-- );
-- CREATE INDEX IF NOT EXISTS idx_reco_scan_log_scanned_at ON reco_scan_log (scanned_at);
-- CREATE INDEX IF NOT EXISTS idx_reco_scan_user ON reco_scan_log (user_id, scanned_at DESC);
-- INSERT INTO reco_scan_log (reco_id, symbol, outcome, skip_reason, reco, scanned_at, user_id)
-- SELECT ur.reco_id, r.symbol, ur.outcome, ur.skip_reason, r.reco, ur.updated_at, ur.user_id
-- FROM user_reco_results ur
-- LEFT JOIN recos r ON r.reco_id = ur.reco_id;
-- DROP INDEX IF EXISTS idx_user_reco_results_updated_at;
-- DROP INDEX IF EXISTS idx_user_reco_results_reco_id;
-- DROP TABLE IF EXISTS user_reco_results;
-- DROP INDEX IF EXISTS idx_recos_symbol;
-- DROP INDEX IF EXISTS idx_recos_first_seen_at;
-- DROP TABLE IF EXISTS recos;

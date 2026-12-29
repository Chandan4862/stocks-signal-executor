-- Add instrument_type column to recos (e.g. 'cash', 'options', or other API values).

-- UP

ALTER TABLE recos ADD COLUMN IF NOT EXISTS instrument_type TEXT;

UPDATE recos
SET instrument_type = NULLIF(LOWER(TRIM(reco->>'instrument_type')), '')
WHERE instrument_type IS NULL
  AND reco IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_recos_instrument_type ON recos (instrument_type);

-- DOWN
-- DROP INDEX IF EXISTS idx_recos_instrument_type;
-- ALTER TABLE recos DROP COLUMN IF EXISTS instrument_type;

-- Multi-broker: open broker selection, child order id, composite trades PK.
-- Allowed broker values are validated in application code / BrokerRegistry.

-- UP

ALTER TABLE users ADD COLUMN IF NOT EXISTS broker TEXT NOT NULL DEFAULT 'dhan';
ALTER TABLE users ADD COLUMN IF NOT EXISTS broker_account_id TEXT;

UPDATE users
SET broker_account_id = dhan_client_id
WHERE broker_account_id IS NULL AND dhan_client_id IS NOT NULL;

-- Keep inserts that omit user_id working for seed/test paths
ALTER TABLE trades ALTER COLUMN user_id SET DEFAULT 1;
ALTER TABLE idempotency ALTER COLUMN user_id SET DEFAULT 1;

ALTER TABLE trades ADD COLUMN IF NOT EXISTS broker_child_order_id TEXT;

-- trades.id is the signal id. Two users must be able to store the same signal.
ALTER TABLE trades DROP CONSTRAINT IF EXISTS trades_pkey;
ALTER TABLE trades ADD PRIMARY KEY (id, user_id);

-- DOWN
-- ALTER TABLE trades DROP CONSTRAINT IF EXISTS trades_pkey;
-- ALTER TABLE trades ADD PRIMARY KEY (id);
-- ALTER TABLE trades DROP COLUMN IF EXISTS broker_child_order_id;
-- ALTER TABLE users DROP COLUMN IF EXISTS broker_account_id;
-- ALTER TABLE users DROP COLUMN IF EXISTS broker;

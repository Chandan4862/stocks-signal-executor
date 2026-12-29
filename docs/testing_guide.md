# Manual Testing Guide — Trade Lifecycle

## Prerequisites

| Component   | Status                           | Command to verify                                                 |
| ----------- | -------------------------------- | ----------------------------------------------------------------- |
| Mock server | Running on `:4000`               | `curl http://localhost:4000/health`                               |
| App         | Running                          | `docker compose logs stock_app` or `npm run dev:watch`            |
| Worker      | Running                          | `docker compose logs stock_worker` or `ts-node src/workerMain.ts` |
| Instruments | Loaded                           | `SELECT COUNT(*) FROM instrument_list_nse_eq`                     |
| Test user   | `ACTIVE`, `trading_enabled=true` | DB check                                                          |
| Token       | `token:{userId}` exists          | `redcli GET token:{userId}`                                       |

Onboard in Telegram: `/register` → `/setup_broker <id>` → `/setup_totp <pin> <secret>` → `/enable`. `/setup_totp` generates a token into Redis. Migration `009` seeds user id `1`; the first real Telegram user is typically id `2`. Replace `2` below with your `users.id`.

Workers skip Dhan work when `ip:status:{userId}` is missing or `ordersAllowed` is false. After `/enable`, confirm `/ip_status` shows orders allowed. Mock IP defaults must match for `PRIMARY_MATCH` or `SECONDARY_MATCH`.

```bash
alias redcli='docker exec stocks-executor-redis redis-cli'
alias dbcli='docker exec stocks-executor-postgres psql -U postgres -d stocks_executor_dev -c'
```

---

## Phase 1: `/trade` — Place Entry Orders

### What it does

1. Fetches active signals from the mock server (`GET /api/active-trades`)
2. Validates max trades, capital, instrument lookup
3. Places a Forever (GTT) BUY (`POST /v2/forever/orders`)
4. Creates the trade as `AWAITING_ENTRY`

### Step 1A: Reset mock server state

```bash
curl -X POST http://localhost:4000/admin/reset
curl -X POST http://localhost:4000/admin/signals/reset
```

### Step 1B: Verify 3 active signals exist

```bash
curl -s http://localhost:4000/admin/signals | python3 -m json.tool | head -5
# RELIANCE (1001), INFY (1002), TCS (1003)
```

### Step 1C: Clear old rows for the test user

```bash
dbcli "DELETE FROM user_reco_results WHERE user_id = 2;"
dbcli "DELETE FROM idempotency WHERE user_id = 2;"
dbcli "DELETE FROM trades WHERE user_id = 2;"
```

### Step 1D: Send `/trade`

**Expected response:**

```
🔄 Fetching signals and enqueuing trade jobs...
✅ Enqueued 3 trade execution job(s) for 3 signal(s).
Worker will process shortly.
```

### Step 1E: Verify

```bash
dbcli "SELECT id, symbol, state, entry_price, buy_order_id, security_id FROM trades WHERE user_id = 2;"
curl -s http://localhost:4000/v2/forever/orders | python3 -m json.tool
redcli ZRANGE "bull:trade-execution:completed" 0 -1
dbcli "SELECT r.reco_id, r.symbol, r.instrument_type, ur.outcome, ur.skip_reason FROM user_reco_results ur LEFT JOIN recos r ON r.reco_id = ur.reco_id WHERE ur.user_id = 2;"
```

**Expected DB state:**

| symbol   | state          | buy_order_id |
| -------- | -------------- | ------------ |
| RELIANCE | AWAITING_ENTRY | 100001       |
| INFY     | AWAITING_ENTRY | 100002       |
| TCS      | AWAITING_ENTRY | 100003       |

> Order IDs start at 100001 after a mock reset.

If jobs skip, check worker logs for missing token, IP gate, or instrument lookup. Run `npm run script:fetch-instruments` against the same Postgres if `instrument_list_nse_eq` is empty.

---

## Phase 2: `/monitor` — Pending Entries

### What it does

1. Loads `AWAITING_ENTRY` trades with `buy_order_id`
2. Checks `GET /v2/forever/orders` for `TRIGGERED`
3. If triggered, checks the child order in `GET /v2/orders` and marks `ENTERED`

### Step 2A: Trigger RELIANCE's forever order

```bash
curl -s http://localhost:4000/v2/forever/orders | python3 -c "import sys,json; d=json.load(sys.stdin); [print(f'{o[\"orderId\"]} {o[\"tradingSymbol\"]} {o[\"orderStatus\"]}') for o in d]"

curl -X POST http://localhost:4000/admin/trigger-forever/100001
```

**Expected response:**

```json
{ "triggered": true, "foreverOrderId": "100001", "regularOrderId": "100002" }
```

This creates a TRADED child order and a holding. Mock `lastTradedPrice` is about 2% above the trigger, which is still inside RELIANCE's target/SL band.

### Step 2B: Send `/monitor`

**Expected response:**

```
✅ Monitor jobs enqueued (pending + entered). Worker will process shortly.
```

### Step 2C: Verify RELIANCE is ENTERED

```bash
dbcli "SELECT id, symbol, state, entry_price, quantity, entered_at, security_id FROM trades WHERE user_id = 2;"
```

| symbol   | state          |
| -------- | -------------- |
| RELIANCE | ENTERED        |
| INFY     | AWAITING_ENTRY |
| TCS      | AWAITING_ENTRY |

---

## Phase 3: `/monitor` — Target / SL Exit

### What it does

1. Loads `ENTERED` trades
2. Fetches `GET /v2/holdings`
3. Compares `lastTradedPrice` with target / SL
4. Market SELL on breach

> `monitorEnteredTrades` skips same-day entries (CNC T+1). Backdate `entered_at` before testing exits.

### Step 3A: Backdate the ENTERED trade

```bash
dbcli "UPDATE trades SET entered_at = NOW() - INTERVAL '1 day' WHERE symbol = 'RELIANCE' AND user_id = 2;"
```

### Step 3B: Set holding LTP

```bash
dbcli "SELECT symbol, target, sl_trigger, security_id FROM trades WHERE symbol = 'RELIANCE' AND user_id = 2;"
```

RELIANCE mock signal: target `2650`, SL `2380`. Use the trade's `security_id` (resolved from `instrument_list_nse_eq`, not the signal `sc_id`).

```bash
curl -X POST http://localhost:4000/admin/holding-ltp \
  -H 'Content-Type: application/json' \
  -d '{"securityId": "<security_id from trades>", "lastTradedPrice": 2700}'
```

For a stop-loss exit, set LTP at or below `sl_trigger`.

### Step 3C: Send `/monitor` again

### Step 3D: Verify SELL

```bash
dbcli "SELECT id, symbol, state, sell_order_id, exited_at FROM trades WHERE symbol = 'RELIANCE' AND user_id = 2;"
dbcli "SELECT * FROM pnl_records WHERE user_id = 2;"
curl -s http://localhost:4000/v2/orders | python3 -c "import sys,json; d=json.load(sys.stdin); [print(f'{o[\"orderId\"]} {o[\"transactionType\"]} {o[\"tradingSymbol\"]} {o[\"orderStatus\"]}') for o in d]"
```

Trade should be `CLOSED` with a PnL row and a mock SELL order.

---

## Phase 4: `/closedtrades` — Analyst Close

### What it does

1. Fetches `GET /api/closed-trades`
2. Matches `reco_id` (fallback: symbol)
3. `AWAITING_ENTRY` → cancel Forever BUY → `CLOSED`
4. `ENTERED` → Market SELL → `CLOSED_BY_ANALYST`

### Step 4A: Close INFY

```bash
curl -X POST http://localhost:4000/admin/signals/close/1002
```

### Step 4B: Optional ENTERED path

Trigger INFY, `/monitor`, then:

```bash
dbcli "UPDATE trades SET entered_at = NOW() - INTERVAL '1 day' WHERE symbol = 'INFY' AND user_id = 2;"
```

Leave INFY as `AWAITING_ENTRY` to test the cancel path.

### Step 4C: Send `/closedtrades`

**Expected response:**

```
🔄 Fetching closed trade signals...
✅ Found 2 closed signal(s). Reconciliation job enqueued.
Worker will cancel SL orders and exit positions.
```

Count is 2 because default closed signals include HDFCBANK plus INFY. The reply text still mentions SL orders; the worker cancels the Forever BUY or market-sells.

### Step 4D: Verify

```bash
dbcli "SELECT id, symbol, state, sell_order_id FROM trades WHERE symbol = 'INFY' AND user_id = 2;"
```

---

## Phase 5: `/reconcile` — Position Reconciliation

- **Path A:** `AWAITING_ENTRY` + holding → `ENTERED`
- **Path B:** `ENTERED` + no holding → `CLOSED`
- **Path C:** `AWAITING_ENTRY` + no holding + forever gone → `CANCELLED`
- **Path D:** `ENTERED` + holding + stale `sell_order_id` → clear `sell_order_id` and notify

### Step 5A: Path B

Trigger TCS, `/monitor` to `ENTERED`, then:

```bash
curl -X POST http://localhost:4000/admin/reset
dbcli "UPDATE trades SET entered_at = NOW() - INTERVAL '1 day' WHERE symbol = 'TCS' AND user_id = 2 AND state = 'ENTERED';"
```

Path B skips same-day `entered_at`.

### Step 5B: Send `/reconcile`

```
✅ Reconciliation job enqueued. Worker will cross-check your holdings.
```

### Step 5C: Verify

```bash
dbcli "SELECT id, symbol, state, exited_at FROM trades WHERE symbol = 'TCS' AND user_id = 2;"
```

Expected Telegram notice:

```
⚠️ Position Reconciled
Symbol: TCS
Was ENTERED locally but no Dhan holding found.
Marked CLOSED (likely manual exit from Dhan app).
```

---

## Instrument lookup

The app resolves `security_id` from `instrument_list_nse_eq` by symbol. Mock signal `sc_id` is not the Dhan id. After `/trade`, read `trades.security_id` before calling `/admin/holding-ltp`.

| Symbol   | Mock entry | Target | SL   |
| -------- | ---------- | ------ | ---- |
| RELIANCE | 2460       | 2650   | 2380 |
| INFY     | 1470–1500  | 1620   | 1420 |
| TCS      | 3750       | 4100   | 3580 |

---

## Redis Inspection Commands

```bash
redcli LRANGE "bull:trade-execution:wait" 0 -1
redcli LRANGE "bull:trade-execution:active" 0 -1
redcli ZRANGE "bull:trade-execution:completed" 0 -1
redcli ZRANGE "bull:trade-execution:failed" 0 -1

# Other queues: trade-monitor, trade-reconciliation, notification, token-renewal, ip-sync

redcli HGETALL "bull:trade-execution:<jobId>"
redcli GET "token:2"
redcli TTL "token:2"
redcli GET "ip:status:2"
```

---

## Phase 6: IP Whitelisting

`/enable` runs an inline IP sync. Workers call `assertOrdersAllowed` before trade, monitor, and reconcile work. A cache hit with `"ordersAllowed": true` skips the extra Dhan IP call.

### Step 6A: `/ip_status`

If nothing has been synced:

```
📡 IP Whitelist Status

No IP whitelist data yet.
Run /ip_sync to perform initial sync with Dhan.
```

### Step 6B: `/ip_sync`

```
🔄 IP sync job enqueued.
Worker will check and fix your IP whitelist shortly.
```

### Step 6C: Verify

```bash
dbcli "SELECT user_id, primary_ip, detected_ip, ip_match_status, orders_allowed FROM ip_whitelist WHERE user_id = 2;"
```

`/ip_status` should show `Orders Allowed: ✅ Yes` and `PRIMARY_MATCH` or `SECONDARY_MATCH`.

### Step 6D: `/ip_whitelist_all`

Send from `TELEGRAM_ADMIN_CHAT_ID`.

```
✅ Enqueued 1 IP sync job(s) for active users.
Worker will process each user's IP whitelist.
```

### Step 6E: Cache

```bash
redcli GET "ip:status:2"
```

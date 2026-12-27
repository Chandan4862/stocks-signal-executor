# Trade Logic — Forever Entry, Holdings-Based SELL

Entries are broker GTT/Forever BUY orders. Exits are regular Market SELL orders decided from holdings last traded price. There is no OCO / Forever stop-loss order on the position. Trade services talk to `BrokerPort`; Dhan and Groww adapters normalize order status to `PENDING | TRIGGERED | FILLED | REJECTED | CANCELLED | EXPIRED`.

> [!IMPORTANT]
> **Same-day entries will not auto-sell.** CNC holdings appear after T+1 settlement. `monitorEnteredTrades` and Path B reconciliation skip trades whose `entered_at` is today.

> [!IMPORTANT]
> **`sell_order_id`** on `trades` is the atomic sell guard (S1).

---

## Flow

Schedule is owned by `src/services/scheduler.ts`.

```
Token renewal (08:00 IST)
  └─ GENERATE_TOTP jobs for users with stored credentials

Trade scan (09:20 IST)
  └─ Fetch active signals → enqueue trade-execution per user × signal
      → Forever BUY → AWAITING_ENTRY

Pending monitor (10:00–14:00 IST)
  └─ AWAITING_ENTRY trades
      ├─ Forever TRIGGERED + child TRADED → markEntered
      ├─ TRIGGERED + child REJECTED/CANCELLED → CANCELLED
      ├─ No forever order → check /orders for TRADED child (S5 recovery)
      ├─ CANCELLED/EXPIRED → CANCELLED
      └─ PENDING → wait

Entered monitor (11:00–15:00 IST)
  └─ ENTERED trades (skip same-day)
      ├─ /holdings match by tradingSymbol
      │   ├─ lastTradedPrice >= target OR <= sl → atomic sell guard → Market SELL
      │   │   ├─ Success → record PnL → CLOSED
      │   │   └─ Failure → log + notify, stay ENTERED (retry next tick)
      │   └─ Inside range → persist LTP, do nothing
      └─ No holding → do nothing (reconciliation handles)

Closed trades (14:30 IST)
  └─ Match by reco_id (fallback: symbol)
      ├─ AWAITING_ENTRY → cancel Forever BUY → CLOSED
      └─ ENTERED → atomic sell guard → Market SELL → CLOSED_BY_ANALYST

Reconciliation (16:00 IST)
  ├─ Path A: AWAITING_ENTRY + holding → markEntered
  ├─ Path B: ENTERED + no holding → CLOSED
  ├─ Path C: AWAITING_ENTRY + no holding + forever gone → CANCELLED
  └─ Path D: ENTERED + holding + sell_order_id set
      → clear sell_order_id, notify user, retry on next monitor tick
```

Manual Telegram commands enqueue the same work for the calling user: `/trade`, `/monitor`, `/closedtrades`, `/reconcile`.

Workers call `IpWhitelistService.assertOrdersAllowed` before Dhan order/holdings work. `/enable` also runs an inline IP sync.

---

## Safeguards

| #   | Safeguard            | How                                                                                                     |
| --- | -------------------- | ------------------------------------------------------------------------------------------------------- |
| S1  | Atomic sell guard    | `UPDATE trades SET sell_order_id=$1 WHERE id=$2 AND sell_order_id IS NULL RETURNING id` — 0 rows = skip |
| S3  | Pre-sell persistence | Write `sell_order_id='pending_{id}'` before the API call, update on success, clear on failure           |
| S4  | Symbol fallback      | `processClosedTrades`: if `reco_id` match fails, try `symbol` + active state                            |
| S5  | Startup recovery     | `monitorPendingEntries`: if no forever order, check `/orders` for TRADED child by `algoId`              |

Idempotency for entries is Postgres: `idempotency (user_id, action_key)` with `buy:{signalId}`.

---

## Scheduler constants

From `Scheduler` in `src/services/scheduler.ts`:

- Token renewal: `08:00`
- Market check: `09:00`
- Trade scan: `09:20`
- Pending entries: `10:00`, `11:00`, `12:00`, `13:00`, `14:00`
- Entered trades: `11:00`, `12:00`, `13:00`, `14:00`, `15:00`
- Closed trades: `14:30`
- Reconciliation: `16:00`

---

## Verification

```bash
npx vitest run tests/tradeSync.test.ts
npx vitest run tests/processClosedTrades.test.ts
npx vitest run tests/integration/stateMachine.test.ts
npx vitest run tests/integration/capitalGuards.test.ts
```

Manual lifecycle checks: [testing_guide.md](testing_guide.md).

## State Machine

```
TradeEntryService.runBuyAndInitialSl
        │
        ▼
 AWAITING_ENTRY
        │
        ├─ monitorPendingEntries → ENTERED (TRIGGERED+TRADED)
        ├─ monitorPendingEntries → CANCELLED (TRIGGERED+REJECTED / forever CANCELLED)
        ├─ monitorPendingEntries → ENTERED (S5 child recovery)
        ├─ processClosedTrades → CLOSED (analyst closed, cancel Forever BUY)
        ├─ reconcilePositions A → ENTERED (holding found)
        └─ reconcilePositions C → CANCELLED (stale, no holding)

 ENTERED
        │
        ├─ monitorEnteredTrades → CLOSED (target/SL via holdings LTP)
        ├─ processClosedTrades → CLOSED_BY_ANALYST
        ├─ reconcilePositions B → CLOSED (no holding)
        └─ reconcilePositions D → clear sell_order_id, stay ENTERED

 CLOSED / CLOSED_BY_ANALYST / CANCELLED  (terminal)
```

# Application Lifecycle Flowchart

## Architecture Overview

```mermaid
graph TB
    subgraph Docker["Docker Compose Environment"]
        subgraph App["App Container (stock_app)"]
            IDX["index.ts — Bootstrap"]
            TG["TelegramService"]
            SCH["Scheduler"]
            PB["PostbackService (optional)"]
        end

        subgraph Workers["Worker Container (stock_worker)"]
            WM["workerMain.ts — Bootstrap"]
            TEW["TradeExecutionWorker"]
            MON["MonitorWorker"]
            RCN["ReconciliationWorker"]
            NOT["NotificationWorker"]
            TRW["TokenRenewalWorker"]
            IPW["IpSyncWorker"]
        end

        subgraph Infra["Infrastructure"]
            PG["PostgreSQL"]
            RD["Redis"]
            MQ["BullMQ Queues"]
        end

        subgraph Mock["Mock Server (stock_mock, dev only)"]
            DHAN["Dhan API Mock"]
            SIG["Signal API Mock"]
        end
    end

    IDX --> PG
    IDX --> RD
    IDX --> MQ
    SCH -->|enqueue jobs| MQ
    MQ --> TEW
    MQ --> MON
    MQ --> RCN
    MQ --> NOT
    MQ --> TRW
    MQ --> IPW
    TEW --> DHAN
    MON --> DHAN
    RCN --> DHAN
    IPW --> DHAN
    SCH --> SIG
    TEW --> PG
    TRW --> RD
    PB --> PG
```

---

## Phase 1: Application Startup

### App Process (`src/index.ts`)

1. `loadConfig()` — Zod-validate env (`PG_*`, `REDIS_*`, `TELEGRAM_*`, `MASTER_ENCRYPTION_KEY`, optional Dhan / postback).
2. `StateStore` — `pg.Pool` max 30, verify connectivity.
3. `getRedis(config)` — ioredis singleton (`maxRetriesPerRequest: null` for BullMQ).
4. `createQueues(redis)` — 7 queues: `signal-fanout`, `trade-execution`, `trade-monitor`, `trade-reconciliation`, `notification`, `token-renewal`, `ip-sync`.
5. `TelegramService` + `AuditLogService` (audit enqueues notifications).
6. `ConfigService.load()` — global `app_config` cache.
7. Multi-tenant: `UserRepository`, `CredentialVault`, `UserService`.
8. Telegram handlers: `UserResolverMiddleware`, onboarding, trading, config, IP.
9. `Scheduler.start()` — IST timers, enqueue-only.
10. `telegram.launch()` — Telegraf long polling.
11. If `POSTBACK_PORT` is set, start `PostbackService` (`POST /webhook/dhan`, `GET /health`).
12. SIGINT / SIGTERM: stop scheduler, postback, queues, bot, Postgres, Redis.

`signal-fanout` is created and unused. The scheduler enqueues `trade-execution` directly.

### Worker Process (`src/workerMain.ts`)

1. `loadConfig()`
2. `pg.Pool` max 30
3. Seven Redis connections: one per worker plus one for the notification queue used by DLQ alerts
4. Start 6 workers:

| Worker          | Queue                  | Concurrency | Limiter |
| --------------- | ---------------------- | ----------- | ------- |
| Trade execution | `trade-execution`      | 5           | 5 / s   |
| Monitor         | `trade-monitor`        | 5           | 5 / s   |
| Reconciliation  | `trade-reconciliation` | 5           | 5 / s   |
| Notification    | `notification`         | 5           | 10 / s  |
| Token renewal   | `token-renewal`        | 2           | 2 / s   |
| IP sync         | `ip-sync`              | 2           | 2 / s   |

---

## Phase 2: Scheduler — Daily Cadence

| Time (IST)  | Event              | Queue                  | Action                                          |
| ----------- | ------------------ | ---------------------- | ----------------------------------------------- |
| 08:00       | Token renewal      | `token-renewal`        | TOTP generate for users with stored credentials |
| 09:00       | Market check       | none                   | `HolidayService` sets `marketClosedToday`       |
| 09:20       | Trade scan         | `trade-execution`      | Fetch active signals, fan out per user × signal |
| 10:00–14:00 | Pending monitor    | `trade-monitor`        | Forever BUY trigger / fill                      |
| 11:00–15:00 | Entered monitor    | `trade-monitor`        | Holdings LTP vs target / SL                     |
| 14:30       | Closed trades      | `trade-reconciliation` | Cancel Forever BUY or market-sell               |
| 16:00       | Position reconcile | `trade-reconciliation` | Holdings vs local DB                            |

Trading jobs skip when `marketClosedToday` is true. Token renewal still runs at 08:00.

---

## Phase 3: Trade Execution

```mermaid
sequenceDiagram
    participant SCH as Scheduler
    participant API as Signal API
    participant MQ as BullMQ
    participant TEW as TradeExecutionWorker
    participant DB as PostgreSQL
    participant RD as Redis
    participant DHAN as Dhan API

    SCH->>API: GET active trades
    SCH->>DB: getActiveUsers()
    loop User × Signal
        SCH->>RD: EXISTS token:{userId}
        SCH->>MQ: trade-execution {userId, signal}
    end
    MQ->>TEW: job
    TEW->>DB: load user
    TEW->>RD: GET token:{userId}
    TEW->>DHAN: IP whitelist gate
    TEW->>DHAN: POST /v2/forever/orders BUY LIMIT
    TEW->>DB: INSERT trades state=AWAITING_ENTRY
```

### Trade entry detail

```
enqueueTradeEntry()
├── Skip if marketClosedToday
├── TradeSyncService.fetchActiveTrades()
├── UserRepository.getActiveUsers()
└── For each user with token:{userId}:
    └── For each signal:
        └── jobId = exec-{userId}-{signalId}-{YYYY-MM-DD}

TradeExecutionWorker
├── Skip if user not ACTIVE / trading disabled / no client id / no token
├── IpWhitelistService.assertOrdersAllowed()
├── ConfigService.loadForUser(userId)
└── TradeEntryService.runBuyAndInitialSl()
    ├── Cash instruments only
    ├── Idempotency: buy:{signalId} + user_id
    ├── Capital guards: max_active_trades, per_trade_capital, max_trade_capital
    ├── Resolve security_id from instrument_list_nse_eq
    ├── Quantity from per_trade_capital / entry price
    ├── SL trigger from signal stoploss_price, else TSL initial % (stored, not placed as an order)
    ├── DhanService.placeForeverOrder(BUY, LIMIT, CNC, NSE_EQ)
    └── INSERT/UPSERT trades state=AWAITING_ENTRY, buy_order_id=forever order id
```

---

## Phase 4: Trade Monitoring

### Pending entries (10:00–14:00)

```
TradeMonitorService.monitorPendingEntries()
├── SELECT AWAITING_ENTRY trades with buy_order_id
├── GET /v2/forever/orders and GET /v2/orders
└── For each trade:
    ├── Forever TRIGGERED → child order by algoId
    │   ├── TRADED → markEntered
    │   ├── REJECTED / CANCELLED → CANCELLED
    │   └── missing child → wait
    ├── Forever CANCELLED / EXPIRED → CANCELLED
    ├── Forever PENDING → wait
    └── Forever missing → S5: TRADED child in /orders → markEntered
```

### Entered trades (11:00–15:00)

```
TradeMonitorService.monitorEnteredTrades()
├── SELECT ENTERED trades
├── Skip entered_at = today (T+1 CNC)
├── Skip if sell_order_id already set
├── GET /v2/holdings, match tradingSymbol
├── Persist lastTradedPrice to trades.ltp
└── If LTP >= target or LTP <= sl_trigger:
    └── TradeHelpers.placeSellAndClose() → Market SELL → CLOSED + pnl_records
```

No Forever SL order is modified or cancelled on this path.

---

## Phase 5: Closed Signals and Reconciliation

### Closed trades (14:30)

```
processClosedTrades()
├── Match reco_id, fallback symbol + active state (S4)
├── AWAITING_ENTRY → cancel Forever BUY → CLOSED
└── ENTERED → atomic sell guard → Market SELL → CLOSED_BY_ANALYST
```

### Position reconciliation (16:00)

```
reconcilePositions()
├── Path A: AWAITING_ENTRY + holding → markEntered
├── Path B: ENTERED + no holding (after T+1) → CLOSED + notify
├── Path C: AWAITING_ENTRY + no holding + forever not PENDING → CANCELLED
└── Path D: ENTERED + holding + sell_order_id set
    → clear sell_order_id, notify, retry on next monitor
```

---

## Complete Daily Timeline

```
08:00  TokenRenewalWorker     TOTP → Redis token:{userId} (24h)
09:00  Scheduler              holiday/weekend flag
09:20  Scheduler              active signals → trade-execution jobs
       TradeExecutionWorker   Forever BUY → AWAITING_ENTRY
10:00  MonitorWorker          pending Forever fills
11:00  MonitorWorker          pending + entered (LTP exits)
12:00  ... repeat ...
13:00  ... repeat ...
14:00  pending monitor last slot; entered monitor continues
14:30  ReconciliationWorker   closed signals
15:00  entered monitor last slot
16:00  ReconciliationWorker   holdings vs DB
```

---

## Trade State Machine

```mermaid
stateDiagram-v2
    [*] --> AWAITING_ENTRY: Forever BUY placed
    AWAITING_ENTRY --> ENTERED: Forever triggered + child TRADED
    AWAITING_ENTRY --> CANCELLED: rejected / cancelled / stale
    AWAITING_ENTRY --> CLOSED: analyst closed, Forever BUY cancelled
    ENTERED --> CLOSED: target or SL via holdings LTP
    ENTERED --> CLOSED_BY_ANALYST: analyst closed, market sell
    ENTERED --> CLOSED: reconcile Path B, no holding
    CANCELLED --> [*]
    CLOSED --> [*]
    CLOSED_BY_ANALYST --> [*]
```

## API used

```
TradeExecutionWorker
  GET /ip/getIP
  POST /forever/orders          → AWAITING_ENTRY

MonitorWorker PENDING
  GET /ip/getIP
  GET /forever/orders
  GET /orders                   → ENTERED | CANCELLED | wait

MonitorWorker ENTERED
  GET /ip/getIP
  GET /holdings
  POST /orders (SELL)           → CLOSED

ReconciliationWorker CLOSED_TRADES
  DELETE /forever/orders/{id}   → CLOSED
  POST /orders (SELL)           → CLOSED_BY_ANALYST

ReconciliationWorker POSITION_RECONCILE
  GET /holdings
  GET /forever/orders
  GET /orders                   → ENTERED | CANCELLED | CLOSED | stay
```

---

## Key Design Decisions

| Aspect                 | Decision                          | Rationale                                         |
| ---------------------- | --------------------------------- | ------------------------------------------------- |
| App vs worker          | Separate processes                | Telegram + timers stay light; workers do Dhan I/O |
| Enqueue-only scheduler | Scheduler does not place orders   | Per-user credentials live on workers              |
| Forever BUY entry      | No market buy at scan time        | Wait for the signal trigger                       |
| Holdings exits         | Market SELL from LTP              | CNC T+1; no OCO on the position                   |
| Token in Redis         | 24h TTL, TOTP at 08:00            | Workers read `token:{userId}`                     |
| Job ids                | `exec-{userId}-{signalId}-{date}` | Same signal × user × day is not re-enqueued       |
| IP whitelist           | Gate + `/ip_*` commands           | Dhan requires a matching outbound IP              |

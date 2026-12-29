# Multi-Tenant Architecture — Current Implementation

This document describes the **running** multi-tenant design in this repository. It replaces the earlier single-user bot. Items that exist only as unused schema or unused modules are called out at the end.

## 1. Architecture Overview

**Modular monolith with process separation.** One VM runs:

| Container        | Role                                                             | Scaling               |
| ---------------- | ---------------------------------------------------------------- | --------------------- |
| `stock_app`      | Telegram bot + enqueue-only scheduler + optional postback server | 1 instance            |
| `stock_worker`   | BullMQ workers                                                   | Intended 1–N replicas |
| Postgres + Redis | Persistence and queues                                           | 1 each                |

```mermaid
graph TB
    subgraph "Docker Compose"
        subgraph "stock_app"
            TG_BOT["Telegram Bot (long poll)"]
            SCHEDULER["Scheduler (IST timers → enqueue)"]
            POSTBACK["Postback Server (optional)"]
        end

        subgraph "stock_worker"
            W_TRADE["Trade Execution"]
            W_MONITOR["Monitor"]
            W_RECON["Reconciliation"]
            W_NOTIF["Notification"]
            W_TOKEN["Token Renewal"]
            W_IP["IP Sync"]
        end

        PG[("PostgreSQL 16")]
        REDIS[("Redis 7")]
    end

    ANALYST["Signal API"]
    DHAN["Dhan API v2"]
    TELEGRAM["Telegram API"]

    TG_BOT <-->|long-poll| TELEGRAM
    SCHEDULER -->|enqueue| REDIS
    SCHEDULER -->|fetch signals| ANALYST
    POSTBACK --> PG
    W_TRADE --> DHAN
    W_MONITOR --> DHAN
    W_RECON --> DHAN
    W_IP --> DHAN
    W_TOKEN --> DHAN
    W_NOTIF --> TELEGRAM
    W_TRADE --> PG
    W_MONITOR --> PG
    W_RECON --> PG
```

### Signal → execution → notification

1. Scheduler fetches active signals once (`TradeSyncService.fetchActiveTrades`).
2. Loads users with `status='ACTIVE'` and `trading_enabled=true`.
3. Skips users with no Redis token `token:{userId}`.
4. Enqueues one `trade-execution` job per user × signal. Job id: `exec-{userId}-{signalId}-{YYYY-MM-DD}`.
5. Worker loads the user, checks IP whitelist, places a Forever BUY, inserts `AWAITING_ENTRY`.
6. Notifications go through the `notification` queue (10 msg/s).

The `signal-fanout` queue is created and unused. Fan-out happens in `Scheduler.enqueueTradeEntry`.

---

## 2. Module Map

```
src/
├── config/                 # Zod schema + env loader
├── enums/                  # TradeState, LifecycleEvents, …
├── models/
├── utils/retry.ts
├── modules/
│   ├── user/               # userService, userRepository
│   ├── auth/credentialVault.ts
│   └── broker/brokerInterface.ts   # defined, not implemented by DhanService
├── queues/                 # queueRegistry, jobs
├── workers/
│   ├── tradeExecutionWorker.ts
│   ├── monitorWorker.ts
│   ├── reconciliationWorker.ts
│   ├── notificationWorker.ts
│   ├── tokenRenewalWorker.ts
│   └── ipSyncWorker.ts
├── telegram/
│   ├── handlers/           # onboarding, trading, config, ip
│   └── middleware/userResolver.ts
├── services/               # trade lifecycle, Dhan, scheduler, IP, audit, …
├── scripts/fetchInstruments.ts
├── index.ts                # app bootstrap
└── workerMain.ts           # worker bootstrap
```

Trade services stayed in `src/services/` (`tradeEntryService`, `tradeMonitorService`, `tradeReconciliationService`, `tradeHelpers`). Token generation lives in `tokenRenewalWorker`, not a `TokenService` class.

---

## 3. Queues and Rate Limits

| Queue                  | Trigger                                    | Limiter | Concurrency | Attempts     |
| ---------------------- | ------------------------------------------ | ------- | ----------- | ------------ |
| `trade-execution`      | Scheduler 09:20 / `/trade`                 | 5 / s   | 5           | 3, exp 1s    |
| `trade-monitor`        | 10:00–15:00 / `/monitor`                   | 5 / s   | 5           | 3, exp 1s    |
| `trade-reconciliation` | 14:30, 16:00 / manual                      | 5 / s   | 5           | 3, exp 2s    |
| `notification`         | Audit + workers                            | 10 / s  | 5           | 5, exp 2s    |
| `token-renewal`        | 08:00                                      | 2 / s   | 2           | 3, exp 5s    |
| `ip-sync`              | `/enable`, `/ip_sync`, `/ip_whitelist_all` | 2 / s   | 2           | 3, exp 5s    |
| `signal-fanout`        | unused                                     | —       | —           | 3, exp 500ms |

Job payloads always include `userId`, `traceId`, `enqueuedAt`. See `src/queues/jobs.ts`.

Failed trade-execution jobs enqueue a Telegram alert after attempts are exhausted. There is no separate DLQ queue, circuit breaker, or Bull Board.

---

## 4. Data Model

Shared schema with `user_id` on tenant tables.

### Tables

| Table                       | Role                                                                                    |
| --------------------------- | --------------------------------------------------------------------------------------- |
| `users`                     | Tenant: Telegram chat id, Dhan client id, encrypted PIN/TOTP, status, `trading_enabled` |
| `user_config`               | Per-user trading overrides                                                              |
| `app_config`                | Global trading defaults                                                                 |
| `trades`                    | One row per signal id; `user_id` column; PK is still `id`                               |
| `idempotency`               | PK `(user_id, action_key)`                                                              |
| `recos`                     | Global unique analyst recommendations (no `user_id`)                                    |
| `user_reco_results`         | Per-user reco outcomes and skip reasons; PK `(user_id, reco_id)`                        |
| `pnl_records`               | Realized PnL                                                                            |
| `postback_log`              | Dhan webhook payloads                                                                   |
| `instrument_list_nse_eq`    | Global instrument catalog                                                               |
| `market_holidays`           | NSE holidays                                                                            |
| `ip_whitelist`              | Per-user Dhan IP slots and `orders_allowed`                                             |
| `user_signal_subscriptions` | Created in migration 010; unused by application code                                    |

`token_store` is dropped in migration 010. Tokens live only in Redis.

**Constraint:** `trades.id` is the signal id and remains the sole primary key. Two users cannot store the same signal id as separate rows until the PK becomes `(id, user_id)`.

Schema source of truth: `db/migrations/` (`001`–`011`). `db/schema.sql` is a stale snapshot.

---

## 5. Redis Usage

| Role        | Key                                               | TTL                                                                |
| ----------- | ------------------------------------------------- | ------------------------------------------------------------------ |
| BullMQ      | `bull:*`                                          | Managed by BullMQ                                                  |
| Dhan token  | `token:{userId}`                                  | 24h                                                                |
| User cache  | `user:{telegramChatId}`                           | 1h (`UserService`; Telegram middleware currently queries Postgres) |
| IP status   | `ip:status:{userId}`                              | 4h                                                                 |
| IP set lock | `ip:setL ock:{userId}` (space in the current key) | 60s                                                                |

Entry idempotency is Postgres, not Redis.

---

## 6. Scheduler

Enqueue-only. Cadence (`src/services/scheduler.ts`):

| IST         | Work                                                                 |
| ----------- | -------------------------------------------------------------------- |
| 08:00       | `token-renewal` `GENERATE_TOTP` for users with encrypted credentials |
| 09:00       | `HolidayService.isMarketClosed()` (weekend or `market_holidays`)     |
| 09:20       | Active scan → `trade-execution`                                      |
| 10:00–14:00 | `PENDING_ENTRIES` monitor jobs                                       |
| 11:00–15:00 | `ENTERED_TRADES` monitor jobs                                        |
| 14:30       | Closed scan → `CLOSED_TRADES` reconciliation jobs                    |
| 16:00       | `POSITION_RECONCILE` jobs                                            |

If the 09:00 check marks the day closed, trade/monitor/closed-scan jobs are skipped. Reconciliation at 16:00 still enqueues.

---

## 7. Telegram Commands

User resolution: `UserResolverMiddleware` maps `telegram_chat_id` → `users`. Unregistered chats may only use `/start` and `/register`.

| Command                      | Auth            | Handler                           |
| ---------------------------- | --------------- | --------------------------------- |
| `/start`                     | Public          | Welcome / command list            |
| `/register`                  | Public          | Create user                       |
| `/setup_broker <client_id>`  | Onboarding      | Store Dhan client id              |
| `/setup_totp <pin> <secret>` | Onboarding      | Encrypt PIN + TOTP                |
| `/enable`                    | Active user     | `trading_enabled=true` + IP sync  |
| `/disable`                   | Active user     | Pause new entries                 |
| `/status`                    | Active user     | Token, TOTP, trade count, capital |
| `/trade`                     | Trading enabled | Manual entry scan for this user   |
| `/monitor`                   | Trading enabled | Manual pending + entered monitor  |
| `/closedtrades`              | Trading enabled | Manual closed-signal scan         |
| `/reconcile`                 | Trading enabled | Manual holdings reconcile         |
| `/config`                    | Active user     | View / set / reset `user_config`  |
| `/ip_status`                 | Registered      | Show IP whitelist state           |
| `/ip_sync`                   | Registered      | Enqueue IP sync for caller        |
| `/ip_whitelist_all`          | Admin chat      | Bulk IP sync                      |

`/positions` and `/pnl` are mentioned in onboarding replies and are not registered.

Onboarding: `/start` → `/register` → `/setup_broker` → `/setup_totp` → `/enable`.

---

## 8. Security

- `CredentialVault`: AES-256-GCM, KEK = PBKDF2(`MASTER_ENCRYPTION_KEY`, `user:{userId}`, 100000, SHA-256)
- Tokens only in Redis
- Workers build a `DhanService` per job with that user's token
- Trade queries filter by `user_id`
- IP gate: `assertOrdersAllowed` before trade, monitor, and reconcile work

---

## 9. Production Compose

See `docker-compose.prod.yml`:

- App: migrate + `node dist/index.js`
- Worker: `node dist/workerMain.js`
- Postgres 16, Redis 7 with AOF

---

## 10. Failure Handling (implemented)

| Scenario                | Behavior                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------- |
| Missing / expired token | Job skipped; 08:00 TOTP renewal for users with credentials                         |
| Dhan 429                | `DhanService` retries with delay                                                   |
| Worker job failure      | BullMQ retries per queue defaults; trade-execution exhaustion sends a notification |
| IP not whitelisted      | `IpBlockedError`; orders blocked until sync succeeds                               |
| Sell failure            | `sell_order_id` cleared; Path D / next monitor retries                             |
| Redis restart           | AOF enabled in Compose; tokens may need TOTP regeneration                          |

---

## 11. Present in schema or design, not wired in code

| Item                                    | Status                                       |
| --------------------------------------- | -------------------------------------------- |
| `signal-fanout` queue                   | Created, never consumed                      |
| `BrokerInterface`                       | Defined; `DhanService` does not implement it |
| `user_signal_subscriptions`             | Table exists; unused                         |
| Composite `trades` PK `(id, user_id)`   | Not migrated                                 |
| `/positions`, `/pnl`, `/token`          | Not registered                               |
| Circuit breaker, DLQ queue, Bull Board  | Not implemented                              |
| Redis user cache in Telegram middleware | Middleware hits Postgres directly            |

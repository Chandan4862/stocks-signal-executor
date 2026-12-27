# stocks-signal-executor

Multi-tenant NSE equity trading executor. The app reads analyst signals, places broker GTT/Forever BUY orders, monitors holdings, and talks to users over Telegram. Supported brokers: Dhan and Groww.

## Architecture

Two Node.js processes share Postgres and Redis:

| Process | Entry               | Role                                                       |
| ------- | ------------------- | ---------------------------------------------------------- |
| App     | `src/index.ts`      | Telegram bot, IST scheduler, optional Dhan postback server |
| Worker  | `src/workerMain.ts` | BullMQ workers that call Dhan and update trade state       |

The scheduler only enqueues jobs. Workers execute trades with each user's Dhan token.

```
Signal API → Scheduler (app) → BullMQ / Redis → Workers → Dhan API
                                      ↓
                               Notification worker → Telegram
                                      ↓
                                   Postgres
```

Local Docker Compose also starts a mock of Dhan and the signal APIs.

## Trade lifecycle

States: `AWAITING_ENTRY` → `ENTERED` → `CLOSED` / `CLOSED_BY_ANALYST` / `CANCELLED`.

1. **Entry** — Forever LIMIT BUY. Trade is stored as `AWAITING_ENTRY`.
2. **Pending monitor** — Forever order `TRIGGERED` and child order `TRADED` → `ENTERED`.
3. **Entered monitor** — After T+1, compare holdings `lastTradedPrice` with target / stop. Market SELL on breach.
4. **Analyst close** — Cancel the Forever BUY, or market-sell an entered position.
5. **Reconcile** — Match local trades against Dhan holdings.

Same-day CNC entries are skipped by the entered-trade monitor because holdings appear after settlement.

## Daily schedule (IST, weekdays)

| Time        | Action                                     |
| ----------- | ------------------------------------------ |
| 08:00       | Token renewal (TOTP) for active users      |
| 09:00       | Weekend / holiday check                    |
| 09:20       | Active-signal scan and per-user entry jobs |
| 10:00–14:00 | Pending-entry monitor                      |
| 11:00–15:00 | Entered-trade monitor                      |
| 14:30       | Closed-signal scan                         |
| 16:00       | Position reconciliation                    |

Weekends and dates in `market_holidays` skip trading jobs.

## Prerequisites

- Node.js 20+
- Docker and Docker Compose
- Telegram bot token
- Dhan account (or the bundled mock server)

## Quick start (Docker Compose)

```bash
cp .env.example .env
# Edit .env: TELEGRAM_BOT_TOKEN, TELEGRAM_LOGGER_CHAT_ID, MASTER_ENCRYPTION_KEY
docker compose up -d --build
docker compose logs -f stock_app stock_worker
```

Dev Compose starts:

- `stock_app` — migrations, then `npm run dev:watch`
- `stock_worker` — `ts-node src/workerMain.ts` with nodemon
- `stock_postgres` — host port `7432`
- `stock_redis` — host port `6379`
- `stock_mock` — host port `4000`

Compose overrides feed URLs and Dhan base URLs to the mock server.

## Local processes (without app containers)

```bash
npm ci
cp .env.example .env
docker compose up -d stock_postgres stock_redis stock_mock
npm run migrate:up
npm run script:fetch-instruments
npm run dev:watch
# second terminal
npx nodemon --exec "npx ts-node src/workerMain.ts" --ext ts --watch src
```

`npm run migrate:up` needs `DATABASE_URL`.

## Telegram onboarding

1. `/start`
2. `/register`
3. `/setup_broker dhan <client_id>` or `/setup_broker groww`
4. Dhan: `/setup_totp <pin> <totp_secret>` · Groww: `/setup_totp <api_key> <totp_secret>`
5. `/enable`

Switch brokers with `/switch_broker <dhan|groww>` after `/disable` and with no open trades.

Registered commands:

| Command                   | Purpose                                            |
| ------------------------- | -------------------------------------------------- |
| `/status`                 | Token, TOTP, active trades, deployed capital       |
| `/enable` / `/disable`    | Turn auto-trading on or off                        |
| `/trade`                  | Enqueue entry jobs for the caller                  |
| `/monitor`                | Enqueue pending + entered monitor jobs             |
| `/closedtrades`           | Enqueue closed-signal handling                     |
| `/reconcile`              | Enqueue holdings reconciliation                    |
| `/config`                 | View or override per-user trading limits           |
| `/ip_status` / `/ip_sync` | Dhan IP whitelist status and sync                  |
| `/ip_whitelist_all`       | Admin-only bulk IP sync (`TELEGRAM_ADMIN_CHAT_ID`) |

Tokens are stored in Redis as `token:{userId}` with a 24-hour TTL. TOTP credentials are encrypted in `users.dhan_credentials_enc`.

## Configuration

`src/config/index.ts` loads infrastructure settings from the environment. Required keys:

- `ACTIVE_TRADES_URL`, `CLOSED_TRADES_URL`
- `PG_HOST`, `PG_DATABASE`, `PG_USER`, `PG_PASSWORD`
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_LOGGER_CHAT_ID`
- `TELEGRAM_ADMIN_CHAT_ID` (admin command chat; falls back to `TELEGRAM_LOGGER_CHAT_ID`)
- `MASTER_ENCRYPTION_KEY` (32+ characters)

Redis defaults to `localhost:6379`. Trading limits default from `app_config`:

| Key                     | Default |
| ----------------------- | ------- |
| `max_trade_capital`     | 25000   |
| `per_trade_capital`     | 2000    |
| `max_active_trades`     | 10      |
| `tsl_increment_rs`      | 2       |
| `tsl_initial_sl_pct`    | 3       |
| `tsl_trailing_step_pct` | 1       |

Users override these with `/config`. `tsl_initial_sl_pct` is used when a signal has no stop price. Entered trades exit from holdings LTP, not from a live trailing-stop order.

## npm scripts

| Script                             | Purpose                                |
| ---------------------------------- | -------------------------------------- |
| `npm run dev:watch`                | App with nodemon                       |
| `npm run start:worker`             | Compiled worker (`dist/workerMain.js`) |
| `npm run build`                    | TypeScript compile to `dist/`          |
| `npm run migrate:up`               | Apply `db/migrations`                  |
| `npm run script:fetch-instruments` | Load NSE EQ instruments into Postgres  |
| `npm run test:run`                 | Vitest once                            |
| `npm run typecheck`                | `tsc --noEmit`                         |

## Database

Apply migrations in `db/migrations/`. That directory is the schema source of truth. `db/schema.sql` is an older single-user snapshot and is not applied by Compose.

## Production

```bash
docker compose -f docker-compose.prod.yml up -d --build
```

See [DOCKER.md](DOCKER.md) and [deployment-plan.md](deployment-plan.md).

## Further reading

- [docs/application_flowchart.md](docs/application_flowchart.md) — startup, schedule, and trade flows
- [docs/business_logic.md](docs/business_logic.md) — state machine and safeguards
- [docs/implementation_plan.md](docs/implementation_plan.md) — current multi-tenant architecture
- [docs/testing_guide.md](docs/testing_guide.md) — manual mock-server test plan
- [docs/bull_mq_cmd.md](docs/bull_mq_cmd.md) — Redis / BullMQ inspection
- [mock-server/README.md](mock-server/README.md) — mock Dhan and signal APIs

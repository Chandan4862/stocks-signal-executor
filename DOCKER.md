# Docker — Stocks Signal Executor

Docker Compose runs the app, worker, Postgres, and Redis. Dev Compose also starts the mock Dhan / signal server.

## Prerequisites

- Docker Engine and Docker Compose
- A `.env` file copied from `.env.example`

## Files

| File                      | Purpose                                               |
| ------------------------- | ----------------------------------------------------- |
| `Dockerfile`              | Multi-stage build: compile TypeScript, run JS         |
| `docker-compose.yml`      | Dev stack with hot reload and mock server             |
| `docker-compose.prod.yml` | Production stack                                      |
| `.env`                    | Secrets and feed URLs (`env_file` for app and worker) |
| `.dockerignore`           | Keeps the build context small                         |

## Dev setup

1. Create `.env`:

```bash
cp .env.example .env
```

Set at least `TELEGRAM_BOT_TOKEN`, `TELEGRAM_LOGGER_CHAT_ID`, and `MASTER_ENCRYPTION_KEY`. Compose overrides Postgres/Redis hosts, feed URLs, and Dhan base URLs for the mock server.

2. Build and start:

```bash
docker compose build
docker compose up -d
```

3. Logs:

```bash
docker compose logs -f stock_app stock_worker
```

4. Stop:

```bash
docker compose down
# Wipe volumes as well:
docker compose down -v
```

## Dev services

| Service          | Container                  | Notes                                                    |
| ---------------- | -------------------------- | -------------------------------------------------------- |
| `stock_app`      | `stocks-executor-app`      | Builder image, `npm run migrate:up && npm run dev:watch` |
| `stock_worker`   | `stocks-executor-worker`   | `nodemon` + `ts-node src/workerMain.ts`                  |
| `stock_postgres` | `stocks-executor-postgres` | `postgres:16-alpine`, host port `${PG_PORT:-7432}`       |
| `stock_redis`    | `stocks-executor-redis`    | `redis:7-alpine`, AOF enabled                            |
| `stock_mock`     | `stocks-executor-mock`     | Mock Dhan + signals on port `4000`                       |

Schema is applied by `node-pg-migrate` from `db/migrations/`. Postgres does **not** load `db/schema.sql` on first boot.

App and worker read `.env`, then Compose `environment:` overrides (`PG_HOST=stock_postgres`, `REDIS_HOST=stock_redis`, mock URLs).

## Production

```bash
docker compose -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.prod.yml logs -f stock_app
```

Production differences:

- Runner image, `node dist/index.js` and `node dist/workerMain.js`
- App runs migrations before start
- No mock server; Dhan and signal URLs come from `.env`
- Postgres host port defaults to `5432`
- Redis `maxmemory 1gb` with `allkeys-lru`

`MASTER_ENCRYPTION_KEY` is required in production Compose interpolation.

## Environment variables

Required by `loadConfig()`:

- `ACTIVE_TRADES_URL`, `CLOSED_TRADES_URL`
- `PG_HOST`, `PG_DATABASE`, `PG_USER`, `PG_PASSWORD`
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_LOGGER_CHAT_ID`
- `MASTER_ENCRYPTION_KEY`

Also used:

- `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD`, `REDIS_DB`
- `PG_PORT` (defaults to `5432` in the app; Compose sets `5432` inside the network)
- `TELEGRAM_ADMIN_CHAT_ID`
- `DHAN_API_BASE_URL`, `DHAN_AUTH_BASE_URL` (dev Compose points these at the mock)
- `POSTBACK_PORT` (optional webhook server)
- `DATABASE_URL` (migrations)

Trading limits are **not** env vars. They live in `app_config` / `user_config`.

## Health checks

- Postgres: `pg_isready`
- Redis: `redis-cli ping`
- Mock: `GET /health`
- App waits for healthy Postgres and Redis (and mock, in dev)

## Useful commands

```bash
# Postgres
docker exec -it stocks-executor-postgres psql -U postgres -d stocks_executor_dev

# Redis
docker exec -it stocks-executor-redis redis-cli KEYS "*"

# Rebuild app after dependency changes
docker compose build stock_app && docker compose up -d stock_app
```

## Tests

```bash
docker compose up -d stock_postgres stock_redis
docker run --rm -it \
  -v "$PWD":/app \
  -w /app \
  -e PG_HOST=host.docker.internal \
  -e PG_PORT=7432 \
  node:20-alpine \
  sh -lc "npm ci && npm run test:run"
```

Integration tests expect Postgres on host port `7432` by default (`tests/integration/helpers.ts`). Unit tests stub Dhan and do not need Redis.

The production Dockerfile does not copy `tests/`. Use the ephemeral Node container above, or run `npm run test:run` on the host.

## Notes

- Dhan requests send `access-token: <token>`. Tokens live in Redis as `token:{userId}`.
- Users onboard with `/setup_totp <pin> <totp_secret>`. The 08:00 IST job regenerates tokens.
- Postgres is the system of record. Redis holds BullMQ state, tokens, user cache, and IP status cache.

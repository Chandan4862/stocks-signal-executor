# Deployment Plan — stocks-signal-executor

## The Problem

The app is a **long-running Node.js service** with two processes:

- **App** (`src/index.ts`) — Telegram bot (Telegraf long polling) and IST scheduler
- **Worker** (`src/workerMain.ts`) — BullMQ consumers that call Dhan and update trades

It needs:

- Persistent **Postgres** (users, trades, audit logs, PnL, config, IP whitelist)
- Persistent **Redis** (BullMQ, Dhan tokens, caches)
- Outbound HTTP to Dhan API and Active/Closed Trades APIs
- Continuous runtime through market hours, plus Telegram commands outside those hours

---

## Why Cloudflare Workers/D1 Won't Work (Free Tier)

> [!CAUTION]
> **Cloudflare Workers free tier is incompatible with this application.**

| Constraint             | Workers Free Tier         | App Needs                                       |
| ---------------------- | ------------------------- | ----------------------------------------------- |
| CPU time per request   | **10 ms**                 | Long-running bot + workers                      |
| Execution model        | Short-lived, event-driven | Persistent processes                            |
| Database               | D1 (SQLite)               | Postgres with JSONB, `BIGSERIAL`, `TIMESTAMPTZ` |
| WebSockets / long-poll | Limited                   | Telegram `telegraf` long polling                |
| Cron minimum           | 1 min (paid only)         | IST timers at specific market times             |

**Cloudflare Containers** ($5/mo minimum, paid plan required) could technically work but violates the zero-cost constraint. Disks are also ephemeral.

---

## Recommended Architecture: Oracle Cloud Free Tier + Docker

> [!IMPORTANT]
> This architecture matches the current runtime: app + worker + Postgres + Redis on one VM, with a reserved public IP for Dhan IP whitelisting.

```mermaid
graph TB
    subgraph "Oracle Cloud (Always Free)"
        subgraph "Docker Compose"
            APP["stock_app<br/>Telegram + Scheduler"]
            WRK["stock_worker<br/>BullMQ workers"]
            PG["PostgreSQL 16"]
            RD["Redis 7"]
        end
        DISK["Block Storage<br/>200GB free"]
    end

    DHAN["Dhan API"]
    TELE["Telegram API"]
    TRADES["Active/Closed<br/>Trades API"]

    APP --> PG
    APP --> RD
    WRK --> PG
    WRK --> RD
    APP -->|enqueue| RD
    WRK -->|outbound| DHAN
    APP -->|outbound| TELE
    WRK -->|outbound| TELE
    APP -->|outbound| TRADES
    PG --> DISK
    RD --> DISK
```

### Why Oracle Cloud Free Tier?

| Resource         | Oracle Always Free    | Cost |
| ---------------- | --------------------- | ---- |
| ARM A1 VM        | **4 OCPU, 24 GB RAM** | $0   |
| Boot volume      | 200 GB total          | $0   |
| Static Public IP | 1 Reserved Public IP  | $0   |
| Outbound data    | 10 TB/month           | $0   |
| Availability     | **No time limit**     | $0   |

> [!NOTE]
> Oracle may reclaim **idle** instances. The Telegram bot and scheduler keep the process active. Dhan also requires a stable outbound IP for order APIs.

---

## Static IP Options (Free)

| Provider                       | Free Static IP?                                | Notes                             |
| ------------------------------ | ---------------------------------------------- | --------------------------------- |
| **Oracle Cloud** (recommended) | Yes, 1 Reserved Public IP                      | Best option — free, no expiry     |
| **GCP** (e2-micro)             | Free only while attached to a running instance | 1GB RAM; IP charges if VM stopped |
| **AWS** (t2.micro)             | No, IPv4 charges after 12 months               | Extra cost                        |

**Recommendation**: Use **Oracle Cloud's Reserved Public IP**. Dhan IP whitelist slots can be changed only once every 7 days.

---

## Data Persistence Strategy

> [!IMPORTANT]
> Named Docker volumes keep Postgres and Redis data across container restarts.

### Docker Volumes on Persistent Block Storage

```yaml
# docker-compose.prod.yml
volumes:
  postgres-data:
    driver: local
  redis-data:
    driver: local
```

### Backup Strategy

| Layer              | Method                                                  | Frequency    |
| ------------------ | ------------------------------------------------------- | ------------ |
| **Postgres**       | `scripts/backup.sh` (`pg_dump` + gzip, 7-day retention) | Daily 20:00  |
| **Docker volumes** | Oracle block storage snapshots                          | Weekly       |
| **Schema**         | Version-controlled in `db/migrations/`                  | Every commit |

`scripts/backup.sh` dumps `stocks_executor` from container `stocks-executor-postgres`, keeps 7 days, then commits and pushes the `backups/` directory.

```bash
# Installed by scripts/setup.sh or scripts/setup-cron.sh
0 20 * * * /home/ubuntu/stocks-signal-executor/scripts/backup.sh
```

### If You Delete the Oracle VM

> [!WARNING]
> Deleting the ARM A1 instance destroys Docker volumes unless the boot volume is preserved.

1. **Preserve boot volume** — When terminating, uncheck "Permanently delete the attached boot volume".
2. **Off-VM backup** — Copy `pg_dump` files locally:
   ```bash
   scp -i ~/.ssh/oracle_key ubuntu@<VM_IP>:~/stocks-signal-executor/backups/db-*.sql.gz ~/local-backups/
   ```

---

## Docker

Production uses `docker-compose.prod.yml`. Dev uses `docker-compose.yml` (builder image, mock server, bind mounts).

### Production Compose (current)

- `stock_app` — migrate, then `node dist/index.js` (1 replica)
- `stock_worker` — `node dist/workerMain.js` (`deploy.replicas: 2`)
- `stock_postgres` / `stock_redis`
- No mock server
- `.env` via `env_file`

`stock_worker` currently sets `container_name: stocks-executor-worker`. Docker Compose cannot scale a service that has a fixed container name. Remove `container_name` before relying on `replicas: 2`.

`ROLE` and `POLLING_INTERVAL_MS` are set in Compose and unused by `loadConfig()`.

---

## Do You Need Terraform / Ansible?

| Tool               | Need Now?    | When to Add                             |
| ------------------ | ------------ | --------------------------------------- |
| **Terraform**      | Not yet      | Recreate VM + networking from code      |
| **Ansible**        | Not yet      | More than one server                    |
| **Docker Compose** | Already have | Sufficient for single-server deployment |

`scripts/setup.sh` installs Git, Docker, clones the repo, and installs the backup cron on Ubuntu 22.04/24.04.

---

## Deployment Steps (Manual, One-Time)

### 1. Provision Oracle Cloud VM

```bash
# Sign up at https://cloud.oracle.com (free tier)
# Create ARM A1 instance: 2 OCPU, 12 GB RAM
# Select Ubuntu 22.04 or 24.04 ARM image
# Reserve a Public IP and attach it
```

### 2. Setup the VM

```bash
ssh -i ~/.ssh/oracle_key ubuntu@<YOUR_STATIC_IP>

curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER

git clone <your-repo-url> ~/stocks-signal-executor
cd ~/stocks-signal-executor

cp .env.example .env
nano .env
```

Fill `TELEGRAM_BOT_TOKEN`, `TELEGRAM_LOGGER_CHAT_ID`, `MASTER_ENCRYPTION_KEY`, signal URLs, and Postgres credentials. Production talks to real Dhan (`DHAN_API_BASE_URL` unset).

### 3. Deploy

```bash
docker compose -f docker-compose.prod.yml up -d --build

docker compose -f docker-compose.prod.yml logs -f stock_app stock_worker
```

Later deploys:

```bash
bash scripts/deploy.sh
```

After first boot, load instruments if the table is empty:

```bash
docker compose -f docker-compose.prod.yml exec stock_app \
  npx ts-node src/scripts/fetchInstruments.ts
```

The production image does not include `ts-node`. Run the fetch from a builder container, or add instruments before switching to the runner-only image.

### 4. Setup Daily Backups

```bash
sudo bash scripts/setup-cron.sh
```

---

## Cost Summary

| Service              | Usage             | Cost         |
| -------------------- | ----------------- | ------------ |
| Oracle Cloud ARM VM  | 4 OCPU, 24 GB RAM | **$0**       |
| Oracle Block Storage | 200 GB            | **$0**       |
| Oracle Static IP     | 1 Reserved        | **$0**       |
| Oracle Egress        | 10 TB/mo          | **$0**       |
| **Total**            |                   | **$0/month** |

---

## Summary of Recommendations

| Question                   | Answer                                                       |
| -------------------------- | ------------------------------------------------------------ |
| Use Cloudflare Workers/D1? | **No** — incompatible with long-running processes + Postgres |
| Use Docker?                | **Yes** — `docker-compose.prod.yml` is the production path   |
| Need Terraform?            | **Not yet**                                                  |
| Need Ansible?              | **Not yet** — `scripts/setup.sh` covers one VM               |
| Where to host?             | **Oracle Cloud Always Free** (ARM A1)                        |
| Static IP?                 | **Oracle Reserved Public IP** (needed for Dhan whitelist)    |
| Data persistence?          | **Docker volumes** + daily `scripts/backup.sh`               |

## One-time setup script

```bash
curl -fsSL https://raw.githubusercontent.com/Chandan4862/stocks-signal-executor/main/scripts/setup.sh -o setup.sh
sudo bash setup.sh
```

Then copy `.env`, start `docker-compose.prod.yml`, and confirm Telegram onboarding.

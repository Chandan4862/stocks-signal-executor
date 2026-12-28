/*
  MonitorWorker: Processes trade monitoring jobs from the trade-monitor queue.

  Two phases:
  - PENDING_ENTRIES: Check if Forever BUY orders triggered → mark ENTERED
  - ENTERED_TRADES: Check holdings LTP → sell if target/SL hit

  Both phases run the existing TradeMonitorService logic UNCHANGED.
  Rate limited: 5 req/s global via BullMQ limiter.
*/

import { Worker, type Job } from "bullmq";
import type Redis from "ioredis";
import type { Pool } from "pg";
import type { AppConfig } from "../config/schema";
import type { TradeMonitorJob, NotificationJob } from "../queues/jobs";
import { QUEUE_NAMES } from "../queues/queueRegistry";
import { TradeMonitorService } from "../services/tradeMonitorService";
import { AuditLogService } from "../services/auditLogService";
import { IpWhitelistService } from "../services/ipWhitelistService";
import { StateStore } from "../services/stateStore";
import { UserRepository } from "../modules/user/userRepository";
import { BrokerRegistry } from "../modules/broker/brokerRegistry";

import type { Queue } from "bullmq";
import { jobLogContext, logError, logInfo, logWarn, runWithLogContext } from "../services/logger";

export function createMonitorWorker(
  connection: Redis,
  cfg: AppConfig,
  pool: Pool,
  notificationQueue: Queue<NotificationJob>,
): Worker<TradeMonitorJob> {
  const worker = new Worker<TradeMonitorJob>(
    QUEUE_NAMES.TRADE_MONITOR,
    async (job: Job<TradeMonitorJob>) =>
      runWithLogContext(jobLogContext(job), async () => {
        const { userId, phase } = job.data;
        logInfo(`JOB_START queue=trade-monitor phase=${phase}`);

        // 1. Load user
        const userRepo = new UserRepository(pool);
        const user = await userRepo.findById(userId);
        if (!user || user.status !== "ACTIVE" || !user.trading_enabled) {
          logWarn("SKIP_TRADE reason=user_inactive");
          return { skipped: true, reason: "User not active" };
        }

        const ready = BrokerRegistry.isReady(user);
        if (!ready.ok) {
          logWarn(`SKIP_TRADE reason=${ready.reason}`);
          return { skipped: true, reason: ready.reason };
        }

        // 2. Get token
        const token = await connection.get(`token:${userId}`);
        if (!token) {
          logWarn("SKIP_TRADE reason=no_valid_token");
          return { skipped: true, reason: "No valid token" };
        }

        // 3. Create user-scoped services
        const audit = new AuditLogService(notificationQueue, userId);
        return runWithLogContext({ broker: BrokerRegistry.resolveBrokerCode(user) }, async () => {
          const broker = BrokerRegistry.forUser({ user, token, audit, cfg, pool });

          if (BrokerRegistry.resolveBrokerCode(user) === "dhan") {
            const baseUrl = process.env.DHAN_API_BASE_URL
              ? `${process.env.DHAN_API_BASE_URL}/v2`
              : "https://api.dhan.co/v2";
            const ipService = new IpWhitelistService(pool, connection, audit);
            await ipService.assertOrdersAllowed(userId, token, baseUrl);
          }

          const store = new StateStore(cfg);
          (store as any).pool = pool;

          const monitorService = new TradeMonitorService(cfg);

          // 4. Run the appropriate phase with userId for tenant isolation
          if (phase === "PENDING_ENTRIES") {
            await monitorService.monitorPendingEntries(store, broker, audit, userId);
          } else if (phase === "ENTERED_TRADES") {
            await monitorService.monitorEnteredTrades(store, broker, audit, userId);
          }

          logInfo(`JOB_DONE queue=trade-monitor phase=${phase}`);
          return { success: true, userId, phase };
        });
      }),
    {
      connection,
      concurrency: 5,
      limiter: {
        max: 5,
        duration: 1000,
      },
      stalledInterval: 30000,
      maxStalledCount: 2,
    },
  );

  worker.on("failed", (job, err) => {
    runWithLogContext(job ? jobLogContext(job) : {}, () => {
      logError(
        `[MonitorWorker] Job ${job?.id} failed (attempt ${job?.attemptsMade}):`,
        err?.message,
      );
    });
  });

  return worker;
}

/*
  ReconciliationWorker: Processes reconciliation jobs.

  Two phases:
  - CLOSED_TRADES: Analyst closed signals → cancel/sell matching trades
  - POSITION_RECONCILE: Holdings vs local state reconciliation (4 paths)

  Runs the existing TradeReconciliationService logic UNCHANGED.
  Rate limited: 5 req/s global via BullMQ limiter.
*/

import { Worker, type Job } from "bullmq";
import type Redis from "ioredis";
import type { Pool } from "pg";
import type { AppConfig } from "../config/schema";
import type { ReconciliationJob, NotificationJob } from "../queues/jobs";
import { QUEUE_NAMES } from "../queues/queueRegistry";
import { TradeReconciliationService } from "../services/tradeReconciliationService";
import { AuditLogService } from "../services/auditLogService";
import { IpWhitelistService } from "../services/ipWhitelistService";
import { StateStore } from "../services/stateStore";
import { UserRepository } from "../modules/user/userRepository";
import { BrokerRegistry } from "../modules/broker/brokerRegistry";
import type { ClosedTrade } from "../models/closedTrade";

import type { Queue } from "bullmq";
import { jobLogContext, logError, logInfo, logWarn, runWithLogContext } from "../services/logger";

export function createReconciliationWorker(
  connection: Redis,
  cfg: AppConfig,
  pool: Pool,
  notificationQueue: Queue<NotificationJob>,
): Worker<ReconciliationJob> {
  const worker = new Worker<ReconciliationJob>(
    QUEUE_NAMES.TRADE_RECONCILIATION,
    async (job: Job<ReconciliationJob>) =>
      runWithLogContext(jobLogContext(job), async () => {
        const { userId, phase, closedSignals } = job.data;
        logInfo(`JOB_START queue=trade-reconciliation phase=${phase}`);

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

          const reconService = new TradeReconciliationService(cfg);

          // 4. Run the appropriate phase with userId for tenant isolation
          if (phase === "CLOSED_TRADES" && closedSignals) {
            await reconService.processClosedTrades(
              store,
              broker,
              audit,
              closedSignals as ClosedTrade[],
              userId,
            );
          } else if (phase === "POSITION_RECONCILE") {
            await reconService.reconcilePositions(store, broker, audit, userId);
          }

          logInfo(`JOB_DONE queue=trade-reconciliation phase=${phase}`);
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
      logError(`[ReconWorker] Job ${job?.id} failed (attempt ${job?.attemptsMade}):`, err?.message);
    });
  });

  return worker;
}

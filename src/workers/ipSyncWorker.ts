/*
  IpSyncWorker: Processes IP whitelist sync/fix jobs from the ip-sync queue.

  Job types:
  - IP_SYNC: Proactive sync (from /enable or /ip_whitelist_all)
  - IP_FIX: Reactive fix when workers detect ordersAllowed=false

  Rate limited: 2 req/s. Concurrency: 2.
*/

import { Worker, Queue, type Job } from "bullmq";
import type Redis from "ioredis";
import type { Pool } from "pg";
import type { AppConfig } from "../config/schema";
import type { IpSyncJob, NotificationJob } from "../queues/jobs";
import { QUEUE_NAMES } from "../queues/queueRegistry";
import { IpWhitelistService } from "../services/ipWhitelistService";
import { AuditLogService } from "../services/auditLogService";
import { UserRepository } from "../modules/user/userRepository";
import { jobLogContext, logError, logInfo, logWarn, runWithLogContext } from "../services/logger";

function getDhanBaseUrl(cfg: AppConfig): string {
  return process.env.DHAN_API_BASE_URL
    ? `${process.env.DHAN_API_BASE_URL}/v2`
    : "https://api.dhan.co/v2";
}

export function createIpSyncWorker(
  connection: Redis,
  cfg: AppConfig,
  pool: Pool,
  notificationQueue: Queue<NotificationJob>,
): Worker<IpSyncJob> {
  const worker = new Worker<IpSyncJob>(
    QUEUE_NAMES.IP_SYNC,
    async (job: Job<IpSyncJob>) =>
      runWithLogContext({ ...jobLogContext(job), broker: "dhan" }, async () => {
        const { userId, action } = job.data;
        logInfo(`JOB_START queue=ip-sync action=${action}`);

        const userRepo = new UserRepository(pool);
        const user = await userRepo.findById(userId);
        if (!user || user.status !== "ACTIVE") {
          logWarn("SKIP_TRADE reason=user_inactive");
          return { skipped: true, reason: "User not active" };
        }
        if (String(user.broker || "dhan") !== "dhan") {
          logWarn("SKIP_TRADE reason=ip_sync_dhan_only");
          return { skipped: true, reason: "IP sync is Dhan-only" };
        }
        if (!user.dhan_client_id) {
          logWarn("SKIP_TRADE reason=no_dhan_client_id");
          return { skipped: true, reason: "No Dhan client ID" };
        }

        const token = await connection.get(`token:${userId}`);
        if (!token) {
          logWarn("SKIP_TRADE reason=no_valid_token");
          return { skipped: true, reason: "No valid token available" };
        }

        const audit = new AuditLogService(notificationQueue, userId);
        const ipService = new IpWhitelistService(pool, connection, audit);
        const baseUrl = getDhanBaseUrl(cfg);

        const result = await ipService.syncUserIp(userId, user.dhan_client_id, token, baseUrl);

        // Alert on failure: Ops Group gets the page, user gets the account impact
        if (!result.ordersAllowed && result.action === "BLOCKED") {
          await audit.notify(
            `🚫 Orders blocked\n` +
              `IP whitelist could not be updated.\n` +
              `${result.error ?? "Unknown error"}\n` +
              `Run /ip_status or /ip_sync after this is resolved.`,
          );
          try {
            await notificationQueue.add("ip-alert", {
              userId,
              traceId: job.data.traceId,
              enqueuedAt: new Date().toISOString(),
              text:
                `🚨 IP Whitelist BLOCKED\n` +
                `User: ${user.display_name ?? user.telegram_username ?? `#${userId}`}\n` +
                `Client: ${user.dhan_client_id}\n` +
                `Action: ${action}\n` +
                `Error: ${result.error ?? "Unknown"}\n` +
                `Orders are blocked until IP is resolved.`,
              channel: "ops",
            });
          } catch {
            // Don't let notification failure propagate
          }
        }

        logInfo(`JOB_DONE queue=ip-sync action=${action}`);
        return result;
      }),
    {
      connection,
      concurrency: 2,
      limiter: { max: 2, duration: 1000 },
    },
  );

  worker.on("failed", (job, err) => {
    runWithLogContext(job ? jobLogContext(job) : {}, () => {
      logError(`[IpSyncWorker] Job ${job?.id} failed (attempt ${job?.attemptsMade}):`, err.message);
    });
  });

  return worker;
}

/*
  TokenRenewalWorker: Handles token renewal/generation jobs.

  Actions:
  - PROACTIVE_RENEW: Renew existing token when the session adapter supports it
  - GENERATE_TOTP: Ensure a session via BrokerSession.ensureSession
  - VALIDATE: Validate current token is still working

  Rate limited: 2 req/s global via BullMQ limiter.
*/

import { Worker, type Job, type Queue } from "bullmq";
import type Redis from "ioredis";
import type { Pool } from "pg";
import type { AppConfig } from "../config/schema";
import type { NotificationJob, TokenRenewalJob } from "../queues/jobs";
import { QUEUE_NAMES } from "../queues/queueRegistry";
import { UserRepository } from "../modules/user/userRepository";
import { CredentialVault } from "../modules/auth/credentialVault";
import { BrokerRegistry } from "../modules/broker/brokerRegistry";
import { jobLogContext, logError, logInfo, logWarn, runWithLogContext } from "../services/logger";

const TOKEN_TTL = 86400; // 24 hours

async function alertTokenFailure(
  notificationQueue: Queue<NotificationJob> | undefined,
  userId: number,
  reason: string,
): Promise<void> {
  if (!notificationQueue) return;
  try {
    await notificationQueue.add("token-alert", {
      userId,
      text:
        `🚨 Token renewal failed\n` +
        `User: #${userId}\n` +
        `Error: ${reason}\n` +
        `Trading jobs for this user will skip until a token is available.`,
      channel: "ops",
      traceId: `token-${userId}-${Date.now()}`,
      enqueuedAt: new Date().toISOString(),
    });
  } catch {
    // Don't let notification failure propagate
  }
}

function ttlSeconds(expiresAt?: Date): number {
  if (!expiresAt) return TOKEN_TTL;
  const seconds = Math.floor((expiresAt.getTime() - Date.now()) / 1000);
  return seconds > 60 ? seconds : TOKEN_TTL;
}

export function createTokenRenewalWorker(
  connection: Redis,
  cfg: AppConfig,
  pool: Pool,
  notificationQueue?: Queue<NotificationJob>,
): Worker<TokenRenewalJob> {
  const vault = new CredentialVault(cfg.masterEncryptionKey);

  const worker = new Worker<TokenRenewalJob>(
    QUEUE_NAMES.TOKEN_RENEWAL,
    async (job: Job<TokenRenewalJob>) =>
      runWithLogContext(jobLogContext(job), async () => {
        const { userId, action } = job.data;
        logInfo(`JOB_START queue=token-renewal action=${action}`);
        const userRepo = new UserRepository(pool);
        const user = await userRepo.findById(userId);
        if (!user) {
          logWarn("SKIP_TRADE reason=user_not_found");
          return { skipped: true, reason: "User not found" };
        }

        const session = BrokerRegistry.sessionFor(user, vault);

        if (action === "VALIDATE") {
          const token = await connection.get(`token:${userId}`);
          if (!token) {
            return { valid: false, reason: "No token in Redis" };
          }
          const valid = await session.validateSession(token);
          return valid ? { valid: true } : { valid: false, reason: "Token validation failed" };
        }

        if (action === "GENERATE_TOTP") {
          const result = await session.ensureSession(user);
          if (result.status === "user_action_required") {
            await alertTokenFailure(notificationQueue, userId, result.hint);
            return { skipped: true, reason: result.hint, action: result.action };
          }

          await connection.set(`token:${userId}`, result.token, "EX", ttlSeconds(result.expiresAt));
          logInfo(
            `[TokenWorker] Generated token for user ${userId} via ${session.sessionMode}` +
              ` (expires: ${result.expiresAt?.toISOString() ?? "~24h"})`,
          );
          return { success: true, expiryTime: result.expiresAt?.toISOString() };
        }

        if (action === "PROACTIVE_RENEW") {
          const currentToken = await connection.get(`token:${userId}`);
          if (!currentToken) {
            return { skipped: true, reason: "No current token to renew" };
          }

          try {
            if (!session.renewSession) {
              const result = await session.ensureSession(user);
              if (result.status !== "ready") {
                await alertTokenFailure(notificationQueue, userId, result.hint);
                return { error: true, reason: result.hint };
              }
              await connection.set(
                `token:${userId}`,
                result.token,
                "EX",
                ttlSeconds(result.expiresAt),
              );
              return { success: true, expiryTime: result.expiresAt?.toISOString() };
            }

            const result = await session.renewSession(currentToken, user);
            if (result.status !== "ready") {
              await alertTokenFailure(notificationQueue, userId, result.hint);
              return { error: true, reason: result.hint };
            }
            await connection.set(
              `token:${userId}`,
              result.token,
              "EX",
              ttlSeconds(result.expiresAt),
            );
            return { success: true, expiryTime: result.expiresAt?.toISOString() };
          } catch (err: any) {
            await alertTokenFailure(notificationQueue, userId, `Renewal failed: ${err?.message}`);
            return { error: true, reason: `Renewal failed: ${err?.message}`, fallbackNeeded: true };
          }
        }

        return { skipped: true, reason: `Unknown action: ${action}` };
      }),
    {
      connection,
      concurrency: 2,
      limiter: {
        max: 2,
        duration: 1000,
      },
    },
  );

  worker.on("failed", (job, err) => {
    runWithLogContext(job ? jobLogContext(job) : {}, () => {
      logError(`[TokenWorker] Job ${job?.id} failed (attempt ${job?.attemptsMade}):`, err.message);
      if (job && err && job.attemptsMade >= (job.opts.attempts ?? 3)) {
        void alertTokenFailure(notificationQueue, job.data.userId, err.message);
      }
    });
  });

  return worker;
}

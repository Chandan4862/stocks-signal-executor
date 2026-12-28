/*
  NotificationWorker: Sole Telegram sender — all notifications flow through this worker.

  Channel routing:
    "logger" → loggerChatId (Logger Group: audits, diagnostics)
    "ops"    → opsChatId (Ops Group: actionable admin alerts)
    "user"   → per-user telegram_chat_id (User DM)

  Rate limited: 10 msg/s global via BullMQ limiter.
*/

import { Worker, type Job } from "bullmq";
import type Redis from "ioredis";
import type { Pool } from "pg";
import type { NotificationJob } from "../queues/jobs";
import { QUEUE_NAMES } from "../queues/queueRegistry";
import { UserRepository } from "../modules/user/userRepository";
import { jobLogContext, logError, logInfo, runWithLogContext } from "../services/logger";

export interface TelegramSender {
  sendMessage(chatId: string, text: string, parseMode?: string): Promise<void>;
}

export function createNotificationWorker(
  connection: Redis,
  pool: Pool,
  telegramSender: TelegramSender,
  loggerChatId: string,
  opsChatId?: string,
): Worker<NotificationJob> {
  const worker = new Worker<NotificationJob>(
    QUEUE_NAMES.NOTIFICATION,
    async (job: Job<NotificationJob>) =>
      runWithLogContext(jobLogContext(job), async () => {
        const { userId, chatId, text, parseMode, channel } = job.data;

        // Resolve chatId: explicit override wins
        let targetChatId = chatId;

        if (!targetChatId) {
          switch (channel) {
            case "logger":
              targetChatId = loggerChatId;
              break;

            case "ops":
              targetChatId = opsChatId || loggerChatId;
              break;

            case "user":
            default:
              if (userId) {
                const userRepo = new UserRepository(pool);
                const user = await userRepo.findById(userId);
                targetChatId = user?.telegram_chat_id ?? loggerChatId;
              } else {
                targetChatId = loggerChatId;
              }
          }
        }

        if (!targetChatId) {
          throw new Error(`No chat ID resolvable for notification job ${job.id}`);
        }
        await telegramSender.sendMessage(targetChatId, text, parseMode);
        logInfo(`NOTIFY_SENT channel=${channel}`);

        return { sent: true, chatId: targetChatId, channel };
      }),
    {
      connection,
      concurrency: 5,
      limiter: {
        max: 10,
        duration: 1000, // 10 msg/s global
      },
    },
  );

  worker.on("failed", (job, err) => {
    runWithLogContext(job ? jobLogContext(job) : {}, () => {
      logError(`[NotifWorker] Job ${job?.id} failed (attempt ${job?.attemptsMade}):`, err.message);
    });
  });

  return worker;
}

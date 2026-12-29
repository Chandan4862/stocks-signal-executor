/*
 AuditLogService: lifecycle event logging plus Telegram notification enqueue.

 Routing matrix:
   DEBUG    → app/worker log only
   INFO     → app/worker log
   WARN     → app/worker log
   ERROR    → app/worker log + notification queue (→ Logger Group)
   CRITICAL → app/worker log + notification queue (→ Logger Group)

 Notifications are enqueued to BullMQ (never sent directly).
 The NotificationWorker is the sole Telegram sender.
*/

import type { Queue } from "bullmq";
import { LifecycleEvents, LogLevel } from "../enums/trade";
import type { NotificationJob } from "../queues/jobs";
import { getLogContext, logError, writeAuditEvent, type AuditLevel } from "./logger";

const LEVEL_LABELS: Record<LogLevel, string> = {
  [LogLevel.DEBUG]: "DEBUG",
  [LogLevel.INFO]: "INFO",
  [LogLevel.WARN]: "WARN",
  [LogLevel.ERROR]: "ERROR",
  [LogLevel.CRITICAL]: "CRITICAL",
};

const LEVEL_EMOJI: Record<LogLevel, string> = {
  [LogLevel.DEBUG]: "🔍",
  [LogLevel.INFO]: "ℹ️",
  [LogLevel.WARN]: "⚠️",
  [LogLevel.ERROR]: "❌",
  [LogLevel.CRITICAL]: "🔴",
};

export class AuditLogService {
  private notifQueue: Queue<NotificationJob> | null;
  private userId: number | null;

  constructor(notifQueue?: Queue<NotificationJob> | null, userId?: number | null) {
    this.notifQueue = notifQueue ?? null;
    this.userId = userId ?? null;
  }

  /** Create a user-scoped copy of this service. */
  forUser(userId: number): AuditLogService {
    return new AuditLogService(this.notifQueue, userId);
  }

  /* ------------------------------------------------------------------ */
  /*  Main API                                                           */
  /* ------------------------------------------------------------------ */

  /**
   * Record an event with a specific log level.
   *
   * Routing:
   *   DEBUG    → app/worker log only
   *   INFO     → app/worker log
   *   WARN     → app/worker log
   *   ERROR    → app/worker log + notification queue
   *   CRITICAL → app/worker log + notification queue
   */
  async record(
    event: LifecycleEvents,
    payload: Record<string, any>,
    level: LogLevel = LogLevel.INFO,
  ): Promise<void> {
    const tradeId = payload.id ?? payload.tradeId ?? null;
    const label = LEVEL_LABELS[level] as AuditLevel;
    const context = getLogContext();

    writeAuditEvent({
      level: label,
      event,
      userId: this.userId ?? context.userId ?? null,
      tradeId,
      payload,
    });

    // Enqueue ERROR/CRITICAL diagnostics to the Logger Group
    if (this.notifQueue && level >= LogLevel.ERROR) {
      try {
        const emoji = LEVEL_EMOJI[level];
        const msg = this.formatTelegramMessage(emoji, label, event, payload);
        await this.notifQueue.add("audit-alert", {
          userId: this.userId ?? 0,
          text: msg,
          channel: "logger",
          traceId: payload.traceId ?? context.traceId ?? `audit-${Date.now()}`,
          enqueuedAt: new Date().toISOString(),
        });
      } catch (err: any) {
        // Queue failure should never break the main flow
        logError("AuditLogService: Queue write failed:", err?.message);
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Convenience methods                                                */
  /* ------------------------------------------------------------------ */

  async debug(event: LifecycleEvents, payload: Record<string, any>): Promise<void> {
    return this.record(event, payload, LogLevel.DEBUG);
  }

  async info(event: LifecycleEvents, payload: Record<string, any>): Promise<void> {
    return this.record(event, payload, LogLevel.INFO);
  }

  async warn(event: LifecycleEvents, payload: Record<string, any>): Promise<void> {
    return this.record(event, payload, LogLevel.WARN);
  }

  async error(event: LifecycleEvents, payload: Record<string, any>): Promise<void> {
    return this.record(event, payload, LogLevel.ERROR);
  }

  async critical(event: LifecycleEvents, payload: Record<string, any>): Promise<void> {
    return this.record(event, payload, LogLevel.CRITICAL);
  }

  /* ------------------------------------------------------------------ */
  /*  Trade notification (per-user → telegram_chat_id from DB)           */
  /* ------------------------------------------------------------------ */

  /**
   * Enqueue a trade notification for this user.
   * Uses 'user' channel → NotificationWorker resolves the user's
   * personal telegram_chat_id from the database.
   */
  async notify(text: string, parseMode?: "MarkdownV2" | "HTML"): Promise<void> {
    await this.enqueue("trade-alert", "user", text, parseMode);
  }

  /**
   * Enqueue an actionable operator alert to the Ops Group.
   */
  async notifyOps(text: string): Promise<void> {
    await this.enqueue("ops-alert", "ops", text);
  }

  /**
   * Enqueue a system/audit notice to the Logger Group.
   */
  async notifyLogger(text: string, parseMode?: "MarkdownV2" | "HTML"): Promise<void> {
    await this.enqueue("logger-alert", "logger", text, parseMode);
  }

  private async enqueue(
    jobName: string,
    channel: NotificationJob["channel"],
    text: string,
    parseMode?: "MarkdownV2" | "HTML",
  ): Promise<void> {
    if (!this.notifQueue) return;
    try {
      const context = getLogContext();
      await this.notifQueue.add(jobName, {
        userId: this.userId ?? 0,
        text,
        parseMode,
        channel,
        traceId: context.traceId ?? `${channel}-${Date.now()}`,
        enqueuedAt: new Date().toISOString(),
      });
    } catch {
      // Queue failure should never break the main flow
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Internal                                                           */
  /* ------------------------------------------------------------------ */

  private formatTelegramMessage(
    emoji: string,
    label: string,
    event: string,
    payload: Record<string, any>,
  ): string {
    const lines: string[] = [];

    // Header
    lines.push(`${emoji} ${label}: ${event}`);

    // Trade ID
    if (payload.id) lines.push(`📋 Trade: #${payload.id}`);

    // Action / source (which code path triggered this)
    if (payload.action) lines.push(`📍 Action: ${payload.action}`);

    // Error message
    const errorMsg = payload.error || payload.message || payload.reason;
    if (errorMsg) lines.push(`💬 ${errorMsg}`);

    // HTTP details
    if (payload.httpStatus) lines.push(`🌐 HTTP ${payload.httpStatus}`);

    // Dhan-specific error code + message
    if (payload.dhanErrorCode) {
      const dhanLine = payload.dhanMessage
        ? `⚡ ${payload.dhanErrorCode}: ${payload.dhanMessage}`
        : `⚡ ${payload.dhanErrorCode}`;
      lines.push(dhanLine);
    } else if (payload.dhanMessage) {
      lines.push(`⚡ Dhan: ${payload.dhanMessage}`);
    }

    // Request URL (from interceptor-logged calls)
    if (payload.url) lines.push(`🔗 URL: ${payload.url}`);
    if (payload.method) lines.push(`📤 Method: ${payload.method}`);

    // Truncated request body (useful for debugging what was sent)
    if (payload.requestBody) {
      const body = this.truncateJson(payload.requestBody, 300);
      lines.push(`📦 Request: ${body}`);
    }

    // Truncated response body (useful for debugging what came back)
    if (payload.responseBody) {
      const body = this.truncateJson(payload.responseBody, 300);
      lines.push(`📥 Response: ${body}`);
    }

    return lines.join("\n");
  }

  /** Truncate a JSON-serializable value to maxLen characters for Telegram readability. */
  private truncateJson(value: any, maxLen: number): string {
    try {
      const str = typeof value === "string" ? value : JSON.stringify(value);
      return str.length > maxLen ? str.slice(0, maxLen) + "…" : str;
    } catch {
      return String(value).slice(0, maxLen);
    }
  }
}

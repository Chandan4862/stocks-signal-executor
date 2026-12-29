/*
  IpHandler: Telegram command & menu handlers for IP whitelisting management.

  Per-user commands:
    /ip_status — View current IP whitelist state
    /ip_sync   — Trigger manual IP sync for yourself

  Admin commands:
    /ip_whitelist_all — Enqueue IP sync jobs for ALL active users
*/

import { Markup } from "telegraf";
import type { Queue } from "bullmq";
import type { Pool } from "pg";
import type Redis from "ioredis";
import type { UserContext } from "../middleware/userResolver";
import { IpWhitelistService } from "../../services/ipWhitelistService";
import { AuditLogService } from "../../services/auditLogService";
import { UserRepository } from "../../modules/user/userRepository";
import type { IpSyncJob } from "../../queues/jobs";
import { makeJobId, todayKey } from "../../queues/jobs";
import { QUEUE_NAMES } from "../../queues/queueRegistry";
import { CALLBACKS, buildBackToMenuMarkup, buildUpgradeToExecutionMarkup } from "../ui/menus";
import { escapeHtml, formatBrokerName, friendlyErrorMessage } from "../ui/messageFormatter";

export class IpHandler {
  constructor(
    private pool: Pool,
    private redis: Redis,
    private queues: Map<string, Queue>,
    private opsChatId?: string,
    private adminUserId?: string,
  ) {}

  /** /ip_status — Show IP whitelist state for the calling user */
  async handleIpStatus(ctx: UserContext, edit = false): Promise<void> {
    const user = ctx.state.user;
    if (!user) return;

    if (user.mode === "ALERTS_ONLY") {
      await this.render(
        ctx,
        `ℹ️ <b>IP Whitelist</b>\n\nNo broker is connected in Alerts Only mode — IP whitelisting isn't needed.`,
        buildUpgradeToExecutionMarkup(),
        edit,
      );
      return;
    }

    if (String(user.broker || "dhan") !== "dhan") {
      await this.handleIpGuide(ctx, edit);
      return;
    }

    if (!user.dhan_client_id) {
      await this.render(
        ctx,
        `<b>IP Whitelist</b> (Dhan)\n\nConnect your Dhan account first from /start.`,
        buildBackToMenuMarkup(),
        edit,
      );
      return;
    }

    const audit = new AuditLogService(null, user.id);
    const ipService = new IpWhitelistService(this.pool, this.redis, audit);
    const dbState = await ipService.getDbStatus(user.id);

    const buttons = Markup.inlineKeyboard([
      [
        Markup.button.callback("🔄 Refresh", CALLBACKS.IP_STATUS),
        Markup.button.callback("🔁 Sync IP", CALLBACKS.IP_SYNC),
      ],
      [Markup.button.callback("← Back to Menu", CALLBACKS.MAIN_MENU)],
    ]).reply_markup;

    if (!dbState) {
      await this.render(
        ctx,
        `<b>IP Whitelist</b> (Dhan)\n\n` +
          `No IP whitelist status yet.\n` +
          `Tap <b>Sync IP</b> below to set it up.`,
        buttons,
        edit,
      );
      return;
    }

    const lines: string[] = [
      `<b>IP Whitelist</b> (Dhan • ${dbState.orders_allowed ? "✅ Ready" : "🚫 Action Needed"})\n`,
      `Orders Allowed: ${dbState.orders_allowed ? "✅ Yes" : "🚫 No"}`,
      `Server IP: <code>${escapeHtml(dbState.detected_ip ?? "—")}</code>`,
      `Primary IP: <code>${escapeHtml(dbState.primary_ip ?? "—")}</code>`,
      `Secondary IP: <code>${escapeHtml(dbState.secondary_ip ?? "—")}</code>`,
      ``,
      `Primary Slot: ${dbState.modify_date_primary ? `available after ${escapeHtml(dbState.modify_date_primary)}` : "available now"}`,
      `Secondary Slot: ${dbState.modify_date_secondary ? `available after ${escapeHtml(dbState.modify_date_secondary)}` : "available now"}`,
      ``,
      `Last Checked: ${
        dbState.last_synced_at
          ? new Date(dbState.last_synced_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })
          : "Never"
      }`,
    ];

    if (dbState.sync_error) {
      lines.push(`\n⚠️ ${escapeHtml(friendlyErrorMessage(dbState.sync_error))}`);
    }

    await this.render(ctx, lines.join("\n"), buttons, edit);
  }

  /** Friendly guide for non-Dhan brokers (Groww, etc.) */
  async handleIpGuide(ctx: UserContext, edit = false): Promise<void> {
    const user = ctx.state.user;
    const brokerName = escapeHtml(formatBrokerName(user?.broker || "your broker"));
    await this.render(
      ctx,
      `<b>IP Whitelist Guide</b> (${brokerName})\n\n` +
        `Automatic IP sync is currently supported for Dhan only.\n` +
        `For ${brokerName}, whitelist this server's static IP on your broker's API dashboard.`,
      buildBackToMenuMarkup(),
      edit,
    );
  }

  /** /ip_sync — Trigger manual IP sync for the calling user */
  async handleIpSync(ctx: UserContext, fromCallback = false): Promise<void> {
    const user = ctx.state.user;
    if (!user) return;

    if (user.mode === "ALERTS_ONLY") {
      await this.render(
        ctx,
        `ℹ️ <b>IP Whitelist</b>\n\nNo broker is connected in Alerts Only mode — IP whitelisting isn't needed.`,
        buildUpgradeToExecutionMarkup(),
        fromCallback,
      );
      return;
    }

    if (String(user.broker || "dhan") !== "dhan") {
      await this.handleIpGuide(ctx, fromCallback);
      return;
    }

    if (!user.dhan_client_id) {
      await this.render(
        ctx,
        "❌ Connect your Dhan account first from /start.",
        buildBackToMenuMarkup(),
        fromCallback,
      );
      return;
    }

    const token = await this.redis.get(`token:${user.id}`);
    if (!token) {
      await this.render(
        ctx,
        "❌ No active session found. Reconnect your broker from /start.",
        buildBackToMenuMarkup(),
        fromCallback,
      );
      return;
    }

    const ipSyncQueue = this.queues.get(QUEUE_NAMES.IP_SYNC);
    if (!ipSyncQueue) {
      await this.render(
        ctx,
        "❌ IP sync is temporarily unavailable. Please try again shortly.",
        buildBackToMenuMarkup(),
        fromCallback,
      );
      return;
    }

    const jobId = makeJobId(["ip-sync", user.id, todayKey(), "manual", Date.now()]);
    await ipSyncQueue.add(
      "ip-sync",
      {
        userId: user.id,
        action: "IP_SYNC",
        dhanClientId: user.dhan_client_id,
        traceId: `manual-ip-sync-${user.id}-${Date.now()}`,
        enqueuedAt: new Date().toISOString(),
      } as IpSyncJob,
      { jobId },
    );

    const buttons = Markup.inlineKeyboard([
      [Markup.button.callback("🔄 Check Status", CALLBACKS.IP_STATUS)],
      [Markup.button.callback("← Back to Menu", CALLBACKS.MAIN_MENU)],
    ]).reply_markup;

    await this.render(
      ctx,
      `🔄 <b>Updating IP Whitelist</b> (Dhan)\n\nWe're syncing your server IP now. Check back in a few seconds.`,
      buttons,
      fromCallback,
    );
  }

  /** /ip_whitelist_all — Admin: enqueue IP sync jobs for ALL active users */
  async handleIpWhitelistAll(ctx: UserContext): Promise<void> {
    const chatId = ctx.chat?.id?.toString();
    const fromId = ctx.from?.id != null ? String(ctx.from.id) : "";
    const inOpsGroup = Boolean(this.opsChatId && chatId === this.opsChatId);
    const isAdminUser = Boolean(this.adminUserId && fromId === this.adminUserId);

    if (this.opsChatId) {
      if (!inOpsGroup || (this.adminUserId && !isAdminUser)) {
        await ctx.reply("❌ This command is admin-only. Send it from the Ops Group.");
        return;
      }
    } else if (!isAdminUser) {
      await ctx.reply("❌ This command is admin-only.");
      return;
    }

    const ipSyncQueue = this.queues.get(QUEUE_NAMES.IP_SYNC);
    if (!ipSyncQueue) {
      await ctx.reply("❌ IP sync queue not available.");
      return;
    }

    const userRepo = new UserRepository(this.pool);
    const users = await userRepo.getActiveUsers();

    const traceId = `admin-ip-whitelist-all-${Date.now()}`;
    let enqueued = 0;

    for (const user of users) {
      if (!user.dhan_client_id) continue;

      const hasToken = await this.redis.exists(`token:${user.id}`);
      if (!hasToken) continue;

      const jobId = makeJobId(["ip-sync", user.id, todayKey(), "admin", Date.now()]);
      await ipSyncQueue.add(
        "ip-sync",
        {
          userId: user.id,
          action: "IP_SYNC",
          dhanClientId: user.dhan_client_id,
          traceId,
          enqueuedAt: new Date().toISOString(),
        } as IpSyncJob,
        { jobId },
      );
      enqueued++;
    }

    await ctx.reply(
      `✅ Enqueued ${enqueued} IP sync job(s) for active users.\n` +
        `Worker will process each user's IP whitelist.`,
    );
  }

  private async render(
    ctx: UserContext,
    text: string,
    replyMarkup: any,
    edit: boolean,
  ): Promise<void> {
    if (edit) {
      try {
        await ctx.answerCbQuery();
      } catch {}
      try {
        await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: replyMarkup });
        return;
      } catch {
        // Fallback to reply if message can't be edited
      }
    }
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: replyMarkup });
  }
}

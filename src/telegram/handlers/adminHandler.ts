/*
  AdminHandler: Ops-group admin commands and inline menus.

  Authorization matches IpHandler.handleIpWhitelistAll():
    - When opsChatId is configured, must be sent in opsChatId (and by adminUserId if set)
    - Otherwise must be sent by adminUserId

  Commands:
    /alert_limit                              — open interactive dashboard
    /alert_limit default <n>                  — set global max_daily_alerts (0 = unlimited)
    /alert_limit <id|@username|chat_id> <n>   — set per-user max_daily_alerts override
    /alert_limit <id|@username|chat_id> reset — clear per-user override
    /renew_tokens [id1,id2,...]               — check status & enqueue token-renewal jobs
*/

import type { Pool } from "pg";
import type Redis from "ioredis";
import type { Queue } from "bullmq";
import type { UserContext } from "../middleware/userResolver";
import { UserRepository, type UserRow } from "../../modules/user/userRepository";
import { ConfigService } from "../../services/configService";
import { AlertDispatchService } from "../../services/alertDispatchService";
import { makeJobId, todayKey, type TokenRenewalJob } from "../../queues/jobs";
import { QUEUE_NAMES } from "../../queues/queueRegistry";
import {
  CALLBACKS,
  buildAdminAlertLimitEditScreen,
  buildAdminAlertLimitsMenu,
  type AdminAlertLimitUserItem,
  type RenderedScreen,
} from "../ui/menus";
import { escapeHtml } from "../ui/messageFormatter";

const ALERT_LIMIT_KEY = "max_daily_alerts";
const TELEGRAM_MAX_LEN = 3800;

function formatLimitLabel(val: number): string {
  return val === 0 ? "Unlimited" : `${val}/day`;
}

function parseUserIds(raw: string): { ids: number[]; invalid: string[] } {
  const ids: number[] = [];
  const invalid: string[] = [];
  const seen = new Set<number>();

  if (!raw.trim()) return { ids, invalid };

  for (const token of raw.split(/[,\s]+/).filter(Boolean)) {
    if (!/^\d+$/.test(token)) {
      invalid.push(token);
      continue;
    }
    const id = Number(token);
    if (!Number.isSafeInteger(id) || id <= 0) {
      invalid.push(token);
      continue;
    }
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return { ids, invalid };
}

function formatTtl(seconds: number): string {
  if (seconds <= 0) return "missing/expired";
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (hours > 0) return `valid (${hours}h ${mins}m left)`;
  if (mins > 0) return `valid (${mins}m left)`;
  return `valid (${seconds}s left)`;
}

export class AdminHandler {
  private userRepo: UserRepository;
  private alertDispatch: AlertDispatchService;

  constructor(
    private pool: Pool,
    private opsChatId?: string,
    private adminUserId?: string,
    private redis?: Redis,
    private queues?: Map<string, Queue>,
  ) {
    this.userRepo = new UserRepository(pool);
    this.alertDispatch = new AlertDispatchService(pool);
  }

  /** /renew_tokens [id1,id2,...] — Check broker token status & enqueue token-renewal jobs */
  async handleRenewTokens(ctx: UserContext): Promise<void> {
    if (!this.isAuthorized(ctx)) {
      await ctx.reply("❌ This command is admin-only. Send it from the Ops Group.");
      return;
    }

    const tokenQueue = this.queues?.get(QUEUE_NAMES.TOKEN_RENEWAL);
    if (!tokenQueue || !this.redis) {
      await ctx.reply("❌ Token renewal queue or Redis is unavailable.");
      return;
    }

    const rawText = (ctx.message as any)?.text ?? "";
    const argText = rawText.replace(/^\/\S+(@\S+)?/, "").trim();
    const { ids, invalid } = parseUserIds(argText);

    let targets: UserRow[] = [];
    const missingIds: number[] = [];

    if (!argText) {
      // Strictly match the 08:00 IST cron eligibility (status = 'ACTIVE' AND trading_enabled = TRUE)
      targets = await this.userRepo.getActiveUsers();
    } else {
      for (const id of ids) {
        const user = await this.userRepo.findById(id);
        if (!user) missingIds.push(id);
        else targets.push(user);
      }
    }

    const lines: string[] = [];
    const traceId = `admin-token-renew-${Date.now()}`;
    const dateKey = todayKey();
    const ts = Date.now();
    let queued = 0;
    let skipped = 0;

    for (const user of targets) {
      const label = escapeHtml(this.formatUserLabel(user));
      const ttl = await this.redis.ttl(`token:${user.id}`);
      const statusText = ttl > 0 ? `Token ${formatTtl(ttl)}` : "Token missing/expired";

      if (user.mode === "ALERTS_ONLY") {
        skipped++;
        lines.push(`⏭ <b>#${user.id}</b> ${label} — Skipped (Alerts Only mode)`);
        continue;
      }

      if (!user.dhan_credentials_enc) {
        skipped++;
        lines.push(
          `⏭ <b>#${user.id}</b> ${label} — ${statusText} · Skipped (no saved credentials)`,
        );
        continue;
      }

      const jobId = makeJobId(["token-renew", user.id, dateKey, "admin", ts]);
      await tokenQueue.add(
        "admin-renew",
        {
          userId: user.id,
          action: "GENERATE_TOTP",
          traceId,
          enqueuedAt: new Date().toISOString(),
        } as TokenRenewalJob,
        { jobId },
      );
      queued++;
      const icon = ttl > 0 ? "✅" : "⚠️";
      lines.push(
        `${icon} <b>#${user.id}</b> ${label} — ${statusText}\n` +
          `   Job: <code>${escapeHtml(jobId)}</code>`,
      );
    }

    for (const id of missingIds) {
      lines.push(`❌ <b>#${id}</b> — User not found`);
    }
    if (invalid.length > 0) {
      lines.push(`❌ Invalid ID(s): <code>${escapeHtml(invalid.join(", "))}</code>`);
    }

    const parts: string[] = [`${queued} queued`];
    if (skipped > 0) parts.push(`${skipped} skipped`);
    if (missingIds.length > 0) parts.push(`${missingIds.length} not found`);
    if (invalid.length > 0) parts.push(`${invalid.length} invalid`);

    const header = `<b>Token Renewal</b> (${parts.join(" · ")})`;
    if (lines.length === 0) {
      await ctx.reply(`${header}\n\n<i>No eligible active users found.</i>`, {
        parse_mode: "HTML",
      });
      return;
    }

    await this.replyChunked(ctx, header, lines);
  }

  private async replyChunked(ctx: UserContext, header: string, lines: string[]): Promise<void> {
    let chunk = `${header}\n`;
    for (const line of lines) {
      const next = `${chunk}\n${line}`;
      if (next.length > TELEGRAM_MAX_LEN) {
        await ctx.reply(chunk, { parse_mode: "HTML" });
        chunk = `${header} (cont.)\n\n${line}`;
      } else {
        chunk = next;
      }
    }
    await ctx.reply(chunk, { parse_mode: "HTML" });
  }

  /** /alert_limit — View or update daily alert limits */
  async handleAlertLimit(ctx: UserContext): Promise<void> {
    if (!this.isAuthorized(ctx)) {
      await ctx.reply("❌ This command is admin-only. Send it from the Ops Group.");
      return;
    }

    const text = (ctx.message as any)?.text ?? "";
    const args = text.split(/\s+/).slice(1);

    if (args.length === 0) {
      const screen = await this.renderDashboard();
      await ctx.reply(screen.text, {
        parse_mode: screen.parseMode,
        reply_markup: screen.replyMarkup,
      });
      return;
    }

    if (args.length === 2) {
      const targetArg = args[0];
      const valueArg = args[1].toLowerCase();
      const configSvc = new ConfigService(this.pool);
      await configSvc.load();

      if (targetArg.toLowerCase() === "default") {
        const result = await configSvc.set(ALERT_LIMIT_KEY, valueArg);
        const notice = result.ok
          ? `✅ Global default updated to <b>${formatLimitLabel(Number(valueArg))}</b>.`
          : `⚠️ ${escapeHtml(result.message)}`;
        const screen = await this.renderDashboard(notice);
        await ctx.reply(screen.text, {
          parse_mode: screen.parseMode,
          reply_markup: screen.replyMarkup,
        });
        return;
      }

      const targetUser = await this.userRepo.findByIdentifier(targetArg);
      if (!targetUser) {
        const screen = await this.renderDashboard(
          `⚠️ User <code>${escapeHtml(targetArg)}</code> not found.`,
        );
        await ctx.reply(screen.text, {
          parse_mode: screen.parseMode,
          reply_markup: screen.replyMarkup,
        });
        return;
      }

      if (valueArg === "reset") {
        await configSvc.resetForUser(targetUser.id, ALERT_LIMIT_KEY);
        const screen = await this.renderDashboard(
          `↺ Reset alert limit for <b>#${targetUser.id}</b> to global default.`,
        );
        await ctx.reply(screen.text, {
          parse_mode: screen.parseMode,
          reply_markup: screen.replyMarkup,
        });
        return;
      }

      const result = await configSvc.setForUser(targetUser.id, ALERT_LIMIT_KEY, valueArg);
      const notice = result.ok
        ? `✅ Alert limit for <b>#${targetUser.id}</b> updated to <b>${formatLimitLabel(Number(valueArg))}</b>.`
        : `⚠️ ${escapeHtml(result.message)}`;
      const screen = await this.renderDashboard(notice);
      await ctx.reply(screen.text, {
        parse_mode: screen.parseMode,
        reply_markup: screen.replyMarkup,
      });
      return;
    }

    const screen = await this.renderDashboard(
      `ℹ️ Usage: <code>/alert_limit default &lt;n&gt;</code> or <code>/alert_limit &lt;id|@user&gt; &lt;n|reset&gt;</code>`,
    );
    await ctx.reply(screen.text, {
      parse_mode: screen.parseMode,
      reply_markup: screen.replyMarkup,
    });
  }

  /** Handles adm:al:* inline button callbacks */
  async handleCallback(ctx: UserContext, data: string): Promise<void> {
    if (!this.isAuthorized(ctx)) {
      await this.safeAnswer(ctx, "Admin-only action.", true);
      return;
    }

    if (data === CALLBACKS.ADMIN_ALERT_LIMIT_VIEW) {
      await this.safeAnswer(ctx);
      await this.editOrSend(ctx, await this.renderDashboard());
      return;
    }

    const configSvc = new ConfigService(this.pool);
    await configSvc.load();
    const defaultLimit = configSvc.maxDailyAlerts;

    if (data === CALLBACKS.ADMIN_ALERT_LIMIT_DEFAULT) {
      await this.safeAnswer(ctx);
      await this.editOrSend(
        ctx,
        buildAdminAlertLimitEditScreen({
          target: "default",
          targetLabel: "Global Default",
          currentLimit: defaultLimit,
          defaultLimit,
          isOverride: false,
        }),
      );
      return;
    }

    if (data.startsWith(CALLBACKS.ADMIN_ALERT_LIMIT_USER_PREFIX)) {
      const userId = Number(data.slice(CALLBACKS.ADMIN_ALERT_LIMIT_USER_PREFIX.length));
      if (!Number.isInteger(userId) || userId <= 0) return;

      const user = await this.userRepo.findById(userId);
      if (!user) {
        await this.safeAnswer(ctx, "User not found.");
        return;
      }

      const override = await this.getUserOverride(userId);
      await this.safeAnswer(ctx);
      await this.editOrSend(
        ctx,
        buildAdminAlertLimitEditScreen({
          target: userId,
          targetLabel: this.formatUserLabel(user),
          currentLimit: override ?? defaultLimit,
          defaultLimit,
          isOverride: override !== null,
        }),
      );
      return;
    }

    if (data.startsWith(CALLBACKS.ADMIN_ALERT_LIMIT_SET_PREFIX)) {
      const rest = data.slice(CALLBACKS.ADMIN_ALERT_LIMIT_SET_PREFIX.length);
      const sep = rest.indexOf(":");
      const targetKey = sep >= 0 ? rest.slice(0, sep) : "";
      const val = sep >= 0 ? rest.slice(sep + 1) : "";

      if (targetKey === "default") {
        const result = await configSvc.set(ALERT_LIMIT_KEY, val);
        await this.safeAnswer(ctx, result.ok ? `Default set to ${val}` : result.message);
        const notice = result.ok
          ? `✅ Global default updated to <b>${formatLimitLabel(Number(val))}</b>.`
          : `⚠️ ${escapeHtml(result.message)}`;
        await this.editOrSend(ctx, await this.renderDashboard(notice));
        return;
      }

      const userId = Number(targetKey);
      if (!Number.isInteger(userId) || userId <= 0) return;
      const result = await configSvc.setForUser(userId, ALERT_LIMIT_KEY, val);
      await this.safeAnswer(ctx, result.ok ? `Saved ${val}` : result.message);
      const notice = result.ok
        ? `✅ Alert limit for <b>#${userId}</b> updated to <b>${formatLimitLabel(Number(val))}</b>.`
        : `⚠️ ${escapeHtml(result.message)}`;
      await this.editOrSend(ctx, await this.renderDashboard(notice));
      return;
    }

    if (data.startsWith(CALLBACKS.ADMIN_ALERT_LIMIT_RESET_PREFIX)) {
      const userId = Number(data.slice(CALLBACKS.ADMIN_ALERT_LIMIT_RESET_PREFIX.length));
      if (!Number.isInteger(userId) || userId <= 0) return;
      await configSvc.resetForUser(userId, ALERT_LIMIT_KEY);
      await this.safeAnswer(ctx, "Reset to default.");
      await this.editOrSend(
        ctx,
        await this.renderDashboard(`↺ Reset alert limit for <b>#${userId}</b> to global default.`),
      );
    }
  }

  private async renderDashboard(notice?: string): Promise<RenderedScreen> {
    const configSvc = new ConfigService(this.pool);
    await configSvc.load();
    const defaultLimit = configSvc.maxDailyAlerts;

    const allUsers = await this.userRepo.getAllUsers();
    const alertUsers = allUsers.filter((u) => u.mode === "ALERTS_ONLY" || u.alerts_enabled);

    const userIds = alertUsers.map((u) => u.id);
    const overrides = await this.getOverridesMap(userIds);
    const usage = await this.alertDispatch.getDailyUsageForUsers(userIds, todayKey());

    const items: AdminAlertLimitUserItem[] = alertUsers.map((u) => {
      const override = overrides.get(u.id);
      return {
        id: u.id,
        label: this.formatUserLabel(u),
        mode: u.mode,
        alertsEnabled: u.alerts_enabled,
        usedToday: usage.get(u.id) ?? 0,
        effectiveLimit: override !== undefined ? override : defaultLimit,
        isOverride: override !== undefined,
      };
    });

    return buildAdminAlertLimitsMenu({ defaultLimit, users: items, notice });
  }

  private async getUserOverride(userId: number): Promise<number | null> {
    const res = await this.pool.query(
      `SELECT value FROM user_config WHERE user_id = $1 AND key = $2`,
      [userId, ALERT_LIMIT_KEY],
    );
    if (res.rows[0]?.value == null) return null;
    const n = Number(res.rows[0].value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  private async getOverridesMap(userIds: number[]): Promise<Map<number, number>> {
    const map = new Map<number, number>();
    if (userIds.length === 0) return map;

    const res = await this.pool.query(
      `SELECT user_id, value FROM user_config WHERE user_id = ANY($1::bigint[]) AND key = $2`,
      [userIds, ALERT_LIMIT_KEY],
    );
    for (const row of res.rows) {
      const n = Number(row.value);
      if (Number.isFinite(n) && n >= 0) {
        map.set(Number(row.user_id), n);
      }
    }
    return map;
  }

  private formatUserLabel(u: {
    id: number;
    telegram_username: string | null;
    display_name: string | null;
  }): string {
    if (u.telegram_username) return `@${u.telegram_username}`;
    if (u.display_name) return u.display_name;
    return `User #${u.id}`;
  }

  private isAuthorized(ctx: UserContext): boolean {
    const chatId = ctx.chat?.id?.toString();
    const fromId = ctx.from?.id != null ? String(ctx.from.id) : "";
    const inOpsGroup = Boolean(this.opsChatId && chatId === this.opsChatId);
    const isAdminUser = Boolean(this.adminUserId && fromId === this.adminUserId);

    if (this.opsChatId) {
      return inOpsGroup && (!this.adminUserId || isAdminUser);
    }
    return isAdminUser;
  }

  private async editOrSend(ctx: UserContext, screen: RenderedScreen): Promise<void> {
    const cbMsgId = (ctx.callbackQuery as any)?.message?.message_id;
    if (cbMsgId) {
      try {
        await ctx.editMessageText(screen.text, {
          parse_mode: screen.parseMode,
          reply_markup: screen.replyMarkup,
        });
        return;
      } catch {}
    }
    await ctx.reply(screen.text, {
      parse_mode: screen.parseMode,
      reply_markup: screen.replyMarkup,
    });
  }

  private async safeAnswer(ctx: UserContext, text?: string, showAlert = false): Promise<void> {
    try {
      if (ctx.callbackQuery) {
        await ctx.answerCbQuery(text, showAlert ? { show_alert: true } : undefined);
      }
    } catch {}
  }
}

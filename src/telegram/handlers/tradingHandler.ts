/*
  TradingHandler: Telegram command & menu handlers for trade operations.

  Per-user commands (each user triggers jobs for themselves only):
    /enable, /disable, /status
    /trade, /monitor, /reconcile, /closedtrades
*/

import { Markup } from "telegraf";
import type { Queue } from "bullmq";
import type { Pool } from "pg";
import type { UserContext } from "../middleware/userResolver";
import type { UserRepository } from "../../modules/user/userRepository";
import type Redis from "ioredis";
import type { TradeExecutionJob, TradeMonitorJob, ReconciliationJob } from "../../queues/jobs";
import { makeJobId, todayKey } from "../../queues/jobs";
import { QUEUE_NAMES } from "../../queues/queueRegistry";
import { TradeSyncService } from "../../services/tradeSyncService";
import { IpWhitelistService } from "../../services/ipWhitelistService";
import { AuditLogService } from "../../services/auditLogService";
import { ConfigService } from "../../services/configService";
import { InstrumentPreferenceService } from "../../services/instrumentPreferenceService";
import { AlertDispatchService } from "../../services/alertDispatchService";
import type { AppConfig } from "../../config/schema";
import { DateTime } from "luxon";
import { BrokerRegistry } from "../../modules/broker/brokerRegistry";
import { mintAndStoreSessionToken } from "../../modules/broker/sessionToken";
import { logInfo, logWarn, runWithLogContext } from "../../services/logger";
import type { CredentialVault } from "../../modules/auth/credentialVault";
import {
  CALLBACKS,
  buildBackToMenuMarkup,
  buildGetStartedMarkup,
  buildQuickActionsMenu,
  buildUpgradeToExecutionMarkup,
} from "../ui/menus";
import {
  escapeHtml,
  formatBrokerName,
  formatInr,
  formatInstrumentLabel,
  friendlyErrorMessage,
} from "../ui/messageFormatter";

export class TradingHandler {
  constructor(
    private userRepo: UserRepository,
    private redis: Redis,
    private queues: Map<string, Queue>,
    private cfg: AppConfig,
    private pool: Pool,
    private vault?: CredentialVault,
  ) {}

  /* ------------------------------------------------------------------ */
  /*  Inline button callback routers                                     */
  /* ------------------------------------------------------------------ */

  async handleCallback(ctx: UserContext, data: string): Promise<void> {
    if (data === CALLBACKS.TRADE_ENABLE) {
      await this.safeAnswer(ctx);
      await this.handleEnable(ctx, true);
      return;
    }
    if (data === CALLBACKS.TRADE_DISABLE) {
      await this.safeAnswer(ctx);
      await this.handleDisable(ctx, true);
      return;
    }
    if (data === CALLBACKS.TRADE_STATUS) {
      await this.safeAnswer(ctx);
      await this.handleStatus(ctx, true);
      return;
    }
    if (data === CALLBACKS.TRADE_ACTIONS) {
      await this.safeAnswer(ctx);
      const user = ctx.state.user;
      if (!user) return;
      const screen = buildQuickActionsMenu(user.broker);
      await this.render(ctx, screen.text, screen.replyMarkup, true);
    }
  }

  async handleActionCallback(ctx: UserContext, data: string): Promise<void> {
    await this.safeAnswer(ctx);
    if (data === CALLBACKS.ACT_SCAN) {
      await this.handleManualTrade(ctx, true);
      return;
    }
    if (data === CALLBACKS.ACT_MONITOR) {
      await this.handleManualMonitor(ctx, true);
      return;
    }
    if (data === CALLBACKS.ACT_RECONCILE) {
      await this.handleManualReconcile(ctx, true);
      return;
    }
    if (data === CALLBACKS.ACT_CLOSED) {
      await this.handleManualClosedTrades(ctx, true);
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Core trading controls                                              */
  /* ------------------------------------------------------------------ */

  /** /enable — Start auto-trading */
  async handleEnable(ctx: UserContext, edit = false): Promise<void> {
    const user = ctx.state.user;
    if (!user) return;

    if (user.status !== "ACTIVE") {
      await this.render(
        ctx,
        "Finish setting up your broker first to enable trading.",
        buildGetStartedMarkup(),
        edit,
      );
      return;
    }

    if (user.mode === "ALERTS_ONLY") {
      await this.renderAlertsOnlyNotice(ctx, edit);
      return;
    }

    const ready = BrokerRegistry.isReady(user);
    if (!ready.ok) {
      await this.render(
        ctx,
        `❌ ${escapeHtml(ready.reason || "Broker setup incomplete")}. Please connect your broker first.`,
        Markup.inlineKeyboard([
          [Markup.button.callback("🔗 Setup Broker", CALLBACKS.ONB_PICK_BROKER)],
          [Markup.button.callback("← Back to Menu", CALLBACKS.MAIN_MENU)],
        ]).reply_markup,
        edit,
      );
      return;
    }

    let token = await this.redis.get(`token:${user.id}`);
    if (!token && !user.dhan_credentials_enc) {
      await this.render(
        ctx,
        "❌ Your broker connection needs to be updated before enabling trading.",
        Markup.inlineKeyboard([
          [Markup.button.callback("🔑 Update Creds", CALLBACKS.BROKER_RECONNECT)],
          [Markup.button.callback("← Back to Menu", CALLBACKS.MAIN_MENU)],
        ]).reply_markup,
        edit,
      );
      return;
    }

    if (!token && user.dhan_credentials_enc && this.vault) {
      try {
        await mintAndStoreSessionToken(user, this.vault, this.redis);
        token = await this.redis.get(`token:${user.id}`);
      } catch (err: any) {
        logWarn(`Failed to mint broker token on /enable for user ${user.id}: ${err?.message}`);
      }
    }

    await this.userRepo.setTradingEnabled(user.id, true);
    user.trading_enabled = true;

    const brokerCode = BrokerRegistry.resolveBrokerCode(user);
    const brokerName = escapeHtml(formatBrokerName(brokerCode));
    const buttons = Markup.inlineKeyboard([
      [
        Markup.button.callback("📊 Status", CALLBACKS.TRADE_STATUS),
        Markup.button.callback("⏸ Pause Trading", CALLBACKS.TRADE_DISABLE),
      ],
      [Markup.button.callback("← Back to Menu", CALLBACKS.MAIN_MENU)],
    ]).reply_markup;

    if (brokerCode !== "dhan") {
      await this.render(
        ctx,
        `🟢 <b>Auto-Trading Enabled</b> (${brokerName})\n\n` +
          `Make sure this server's static IP is whitelisted in ${brokerName} before the next order.\n` +
          `Signals start at the next market open (09:20 IST).`,
        buttons,
        edit,
      );
      return;
    }

    if (token && user.dhan_client_id) {
      try {
        const baseUrl = process.env.DHAN_API_BASE_URL
          ? `${process.env.DHAN_API_BASE_URL}/v2`
          : "https://api.dhan.co/v2";
        const audit = new AuditLogService(null, user.id);
        const ipService = new IpWhitelistService(this.pool, this.redis, audit);
        const result = await ipService.syncUserIp(user.id, user.dhan_client_id, token, baseUrl);

        if (result.ordersAllowed) {
          await this.render(
            ctx,
            `🟢 <b>Auto-Trading Enabled</b> (${brokerName})\n\n` +
              `✅ IP authorized · Next scan at 09:20 IST.`,
            buttons,
            edit,
          );
        } else {
          await this.render(
            ctx,
            `🟢 <b>Auto-Trading Enabled</b> (${brokerName})\n\n` +
              `⚠️ IP whitelist needs attention: ${escapeHtml(friendlyErrorMessage(result.error))}\n` +
              `Orders will pause until IP is resolved.`,
            Markup.inlineKeyboard([
              [
                Markup.button.callback("📡 IP Status", CALLBACKS.IP_STATUS),
                Markup.button.callback("⏸ Pause Trading", CALLBACKS.TRADE_DISABLE),
              ],
              [Markup.button.callback("← Back to Menu", CALLBACKS.MAIN_MENU)],
            ]).reply_markup,
            edit,
          );
        }
      } catch {
        await this.render(
          ctx,
          `🟢 <b>Auto-Trading Enabled</b> (${brokerName})\n\n` +
            `⚠️ Couldn't verify IP whitelist right now — we'll check again before placing any order.`,
          buttons,
          edit,
        );
      }
    } else {
      await this.render(
        ctx,
        `🟢 <b>Auto-Trading Enabled</b> (${brokerName})\n\n` +
          `Signals start at the next market open (09:20 IST).`,
        buttons,
        edit,
      );
    }
  }

  /** /disable — Pause auto-trading */
  async handleDisable(ctx: UserContext, edit = false): Promise<void> {
    const user = ctx.state.user;
    if (!user) return;

    await this.userRepo.setTradingEnabled(user.id, false);
    user.trading_enabled = false;

    const brokerName = escapeHtml(formatBrokerName(user.broker || "dhan"));
    await this.render(
      ctx,
      `🔴 <b>Auto-Trading Paused</b> (${brokerName})\n\n` +
        `Existing positions remain open. No new orders will be placed.`,
      Markup.inlineKeyboard([
        [
          Markup.button.callback("▶ Enable Trading", CALLBACKS.TRADE_ENABLE),
          Markup.button.callback("📊 Status", CALLBACKS.TRADE_STATUS),
        ],
        [Markup.button.callback("← Back to Menu", CALLBACKS.MAIN_MENU)],
      ]).reply_markup,
      edit,
    );
  }

  /** /status — Check connection and trade counts (or alerts summary for ALERTS_ONLY) */
  async handleStatus(ctx: UserContext, edit = false): Promise<void> {
    const user = ctx.state.user;
    if (!user) return;

    if (user.mode === "ALERTS_ONLY") {
      const prefService = new InstrumentPreferenceService(this.pool);
      const alertDispatch = new AlertDispatchService(this.pool);
      const configSvc = new ConfigService(this.pool);
      await configSvc.loadForUser(user.id);

      const enabled = Array.from(await prefService.getUserEnabledInstruments(user.id));
      const instText =
        enabled.length > 0
          ? enabled.map((t) => escapeHtml(formatInstrumentLabel(t))).join(", ")
          : "None selected";
      const usedToday = await alertDispatch.getDailyUsage(user.id, todayKey());
      const limit = configSvc.maxDailyAlerts;
      const limitText = limit === 0 ? "Unlimited" : String(limit);

      const toggleBtn = user.alerts_enabled
        ? Markup.button.callback("⏸ Pause Alerts", CALLBACKS.ALERTS_DISABLE)
        : Markup.button.callback("▶ Enable Alerts", CALLBACKS.ALERTS_ENABLE);

      await this.render(
        ctx,
        `<b>Account Status</b> (Alerts Only)\n\n` +
          `Alerts: ${user.alerts_enabled ? "🟢 Active" : "🔴 Paused"}\n` +
          `Instruments: ${instText}\n` +
          `Today's Alerts: ${usedToday} / ${limitText}`,
        Markup.inlineKeyboard([
          [toggleBtn, Markup.button.callback("🔄 Refresh", CALLBACKS.TRADE_STATUS)],
          [
            Markup.button.callback("🎯 Instruments", CALLBACKS.INST_MENU),
            Markup.button.callback("🔗 Upgrade", CALLBACKS.ONB_PICK_BROKER),
          ],
          [Markup.button.callback("← Back to Menu", CALLBACKS.MAIN_MENU)],
        ]).reply_markup,
        edit,
      );
      return;
    }

    const token = await this.redis.get(`token:${user.id}`);
    const tokenTTL = token ? await this.redis.ttl(`token:${user.id}`) : 0;
    const activeTrades = await this.userRepo.countActiveTradesForUser(user.id);
    const capital = await this.userRepo.getDeployedCapitalForUser(user.id);
    const brokerName = escapeHtml(formatBrokerName(user.broker || "dhan"));

    let sessionValid = false;
    if (token) {
      try {
        if (this.vault) {
          const brokerSession = BrokerRegistry.sessionFor(user, this.vault);
          const verification = brokerSession.verifySession
            ? await brokerSession.verifySession(token)
            : { valid: await brokerSession.validateSession(token) };
          sessionValid = verification.valid;
        } else {
          const audit = new AuditLogService(null, user.id);
          const broker = BrokerRegistry.forUser({
            user,
            token,
            audit,
            cfg: this.cfg,
            pool: this.pool,
          });
          sessionValid = await broker.validateSession();
        }
      } catch {
        sessionValid = false;
      }
    }

    const connectionLine = token
      ? sessionValid
        ? user.dhan_credentials_enc
          ? `✅ Connected (auto-renew · ${Math.max(1, Math.round(tokenTTL / 3600))}h left)`
          : `✅ Connected (${Math.max(1, Math.round(tokenTTL / 3600))}h left)`
        : `⚠️ Verification failed (try /renew_token)`
      : user.dhan_credentials_enc
        ? `⚠️ Reconnecting soon`
        : `❌ Not connected`;

    const toggleBtn = user.trading_enabled
      ? Markup.button.callback("⏸ Pause Trading", CALLBACKS.TRADE_DISABLE)
      : Markup.button.callback("▶ Enable Trading", CALLBACKS.TRADE_ENABLE);

    await this.render(
      ctx,
      `<b>Account Status</b> (${brokerName})\n\n` +
        `Trading: ${user.trading_enabled ? "🟢 Active" : "🔴 Paused"}\n` +
        `Connection: ${connectionLine}\n` +
        `Open Trades: ${activeTrades} · Deployed: ${formatInr(capital)}`,
      Markup.inlineKeyboard([
        [toggleBtn, Markup.button.callback("🔄 Refresh", CALLBACKS.TRADE_STATUS)],
        [
          Markup.button.callback("🔌 Broker", CALLBACKS.BROKER_INFO),
          Markup.button.callback("⚙️ Settings", CALLBACKS.CONFIG_VIEW),
        ],
        [Markup.button.callback("← Back to Menu", CALLBACKS.MAIN_MENU)],
      ]).reply_markup,
      edit,
    );
  }

  /* ------------------------------------------------------------------ */
  /*  Per-user manual trigger commands                                   */
  /* ------------------------------------------------------------------ */

  /** /trade — Fetch signals & place orders for THIS user */
  async handleManualTrade(ctx: UserContext, edit = false): Promise<void> {
    const user = ctx.state.user;
    if (user?.mode === "ALERTS_ONLY") {
      await this.renderAlertsOnlyNotice(ctx, edit);
      return;
    }
    if (!user || !user.trading_enabled) {
      await this.render(
        ctx,
        "❌ Enable auto-trading first before scanning signals.",
        Markup.inlineKeyboard([
          [Markup.button.callback("▶ Enable Trading", CALLBACKS.TRADE_ENABLE)],
          [Markup.button.callback("← Back to Menu", CALLBACKS.MAIN_MENU)],
        ]).reply_markup,
        edit,
      );
      return;
    }

    const token = await this.redis.get(`token:${user.id}`);
    if (!token) {
      await this.render(
        ctx,
        "❌ No active broker session. Reconnect your broker from /start.",
        buildBackToMenuMarkup(),
        edit,
      );
      return;
    }

    const execQueue = this.queues.get(QUEUE_NAMES.TRADE_EXECUTION);
    if (!execQueue) {
      await this.render(
        ctx,
        "❌ Signal scanning is temporarily unavailable. Please try again shortly.",
        buildBackToMenuMarkup(),
        edit,
      );
      return;
    }

    await this.render(ctx, "🔄 Checking active signals…", buildBackToMenuMarkup(), edit);

    try {
      const tradeSync = new TradeSyncService(this.cfg);
      const actives = await tradeSync.fetchActiveTrades();

      if (!actives || actives.length === 0) {
        logInfo("APP_EVENT action=/trade message=no_active_signals");
        await this.render(ctx, "ℹ️ No active signals right now.", buildBackToMenuMarkup(), edit);
        return;
      }

      const traceId = `manual-trade-${user.id}-${Date.now()}`;
      let enqueued = 0;
      logInfo(`APP_EVENT action=/trade message=started signals=${actives.length}`);

      for (const signal of actives) {
        const jobId = makeJobId([
          "exec",
          user.id,
          signal.id,
          todayKey(),
          "manual",
          Math.random().toString(36).substring(2, 10),
        ]);
        await runWithLogContext(
          { traceId, jobId, tradeId: signal.id, symbol: signal.sc_symbol },
          async () => {
            await execQueue.add(
              "trade-entry",
              {
                userId: user.id,
                phase: "ENTRY",
                signal,
                traceId,
                enqueuedAt: new Date().toISOString(),
              } as TradeExecutionJob,
              { jobId },
            );
          },
        );
        enqueued++;
      }

      logInfo(`APP_EVENT action=/trade enqueued=${enqueued} traceId=${traceId}`);
      await this.render(
        ctx,
        `✅ Scanning ${enqueued} active signal(s). We'll notify you as orders are placed.`,
        buildBackToMenuMarkup(),
        edit,
      );
    } catch (err: any) {
      logWarn(`/trade failed: ${err?.message ?? "unknown"}`);
      await this.render(
        ctx,
        `❌ Couldn't scan signals right now. ${escapeHtml(friendlyErrorMessage(err?.message))}`,
        buildBackToMenuMarkup(),
        edit,
      );
    }
  }

  /** /monitor — Check open and pending orders for THIS user */
  async handleManualMonitor(ctx: UserContext, edit = false): Promise<void> {
    const user = ctx.state.user;
    if (user?.mode === "ALERTS_ONLY") {
      await this.renderAlertsOnlyNotice(ctx, edit);
      return;
    }
    if (!user || !user.trading_enabled) {
      await this.render(
        ctx,
        "❌ Enable auto-trading first before checking orders.",
        buildBackToMenuMarkup(),
        edit,
      );
      return;
    }

    const token = await this.redis.get(`token:${user.id}`);
    if (!token) {
      await this.render(
        ctx,
        "❌ No active broker session. Reconnect your broker from /start.",
        buildBackToMenuMarkup(),
        edit,
      );
      return;
    }

    const monitorQueue = this.queues.get(QUEUE_NAMES.TRADE_MONITOR);
    if (!monitorQueue) {
      await this.render(
        ctx,
        "❌ Order check is temporarily unavailable. Please try again shortly.",
        buildBackToMenuMarkup(),
        edit,
      );
      return;
    }

    const timeSlot = DateTime.now().setZone("Asia/Kolkata").toFormat("HHmm");
    const traceId = `manual-monitor-${user.id}-${Date.now()}`;
    logInfo(`APP_EVENT action=/monitor traceId=${traceId}`);

    await monitorQueue.add(
      "manual-pending",
      {
        userId: user.id,
        phase: "PENDING_ENTRIES" as const,
        traceId,
        enqueuedAt: new Date().toISOString(),
      } as TradeMonitorJob,
      { jobId: makeJobId(["monitor", user.id, "PENDING_ENTRIES", todayKey(), timeSlot, "manual"]) },
    );

    await monitorQueue.add(
      "manual-entered",
      {
        userId: user.id,
        phase: "ENTERED_TRADES" as const,
        traceId,
        enqueuedAt: new Date().toISOString(),
      } as TradeMonitorJob,
      { jobId: makeJobId(["monitor", user.id, "ENTERED_TRADES", todayKey(), timeSlot, "manual"]) },
    );

    await this.render(
      ctx,
      "✅ Checking your pending and open orders now. You'll be notified of any updates.",
      buildBackToMenuMarkup(),
      edit,
    );
  }

  /** /reconcile — Cross-check holdings with open trades for THIS user */
  async handleManualReconcile(ctx: UserContext, edit = false): Promise<void> {
    const user = ctx.state.user;
    if (user?.mode === "ALERTS_ONLY") {
      await this.renderAlertsOnlyNotice(ctx, edit);
      return;
    }
    if (!user || !user.trading_enabled) {
      await this.render(
        ctx,
        "❌ Enable auto-trading first before syncing holdings.",
        buildBackToMenuMarkup(),
        edit,
      );
      return;
    }

    const token = await this.redis.get(`token:${user.id}`);
    if (!token) {
      await this.render(
        ctx,
        "❌ No active broker session. Reconnect your broker from /start.",
        buildBackToMenuMarkup(),
        edit,
      );
      return;
    }

    const reconQueue = this.queues.get(QUEUE_NAMES.TRADE_RECONCILIATION);
    if (!reconQueue) {
      await this.render(
        ctx,
        "❌ Holdings sync is temporarily unavailable. Please try again shortly.",
        buildBackToMenuMarkup(),
        edit,
      );
      return;
    }

    const traceId = `manual-recon-${user.id}-${Date.now()}`;
    logInfo(`APP_EVENT action=/reconcile traceId=${traceId}`);
    const jobId = makeJobId(["recon", user.id, "POSITION_RECONCILE", todayKey(), "manual"]);

    await reconQueue.add(
      "reconciliation",
      {
        userId: user.id,
        phase: "POSITION_RECONCILE",
        traceId,
        enqueuedAt: new Date().toISOString(),
      } as ReconciliationJob,
      { jobId },
    );

    await this.render(
      ctx,
      "✅ Syncing your holdings with open trades now. We'll alert you if anything changed.",
      buildBackToMenuMarkup(),
      edit,
    );
  }

  /** /closedtrades — Check closed signals & exit matching positions for THIS user */
  async handleManualClosedTrades(ctx: UserContext, edit = false): Promise<void> {
    const user = ctx.state.user;
    if (user?.mode === "ALERTS_ONLY") {
      await this.renderAlertsOnlyNotice(ctx, edit);
      return;
    }
    if (!user || !user.trading_enabled) {
      await this.render(
        ctx,
        "❌ Enable auto-trading first before checking exits.",
        buildBackToMenuMarkup(),
        edit,
      );
      return;
    }

    const token = await this.redis.get(`token:${user.id}`);
    if (!token) {
      await this.render(
        ctx,
        "❌ No active broker session. Reconnect your broker from /start.",
        buildBackToMenuMarkup(),
        edit,
      );
      return;
    }

    const reconQueue = this.queues.get(QUEUE_NAMES.TRADE_RECONCILIATION);
    if (!reconQueue) {
      await this.render(
        ctx,
        "❌ Exit check is temporarily unavailable. Please try again shortly.",
        buildBackToMenuMarkup(),
        edit,
      );
      return;
    }

    await this.render(ctx, "🔄 Checking for closed signals…", buildBackToMenuMarkup(), edit);

    try {
      const tradeSync = new TradeSyncService(this.cfg);
      const closed = await tradeSync.fetchClosedTrades();

      if (!closed || closed.length === 0) {
        await this.render(ctx, "ℹ️ No closed signals found.", buildBackToMenuMarkup(), edit);
        return;
      }

      const traceId = `manual-closed-${user.id}-${Date.now()}`;
      logInfo(`APP_EVENT action=/closedtrades traceId=${traceId}`);
      const jobId = makeJobId(["recon-closed", user.id, todayKey(), "manual"]);

      await reconQueue.add(
        "closed-trades",
        {
          userId: user.id,
          phase: "CLOSED_TRADES",
          closedSignals: closed,
          traceId,
          enqueuedAt: new Date().toISOString(),
        } as ReconciliationJob,
        { jobId },
      );

      await this.render(
        ctx,
        `✅ Found ${closed.length} closed signal(s). Checking and updating any matching orders now.`,
        buildBackToMenuMarkup(),
        edit,
      );
    } catch (err: any) {
      await this.render(
        ctx,
        `❌ Couldn't check closed signals right now. ${escapeHtml(friendlyErrorMessage(err?.message))}`,
        buildBackToMenuMarkup(),
        edit,
      );
    }
  }

  private async renderAlertsOnlyNotice(ctx: UserContext, edit: boolean): Promise<void> {
    await this.render(
      ctx,
      `ℹ️ <b>Alerts Only Mode</b>\n\n` +
        `This feature requires a connected broker. Upgrade to Trade Execution anytime without losing your alert preferences.`,
      buildUpgradeToExecutionMarkup(),
      edit,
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
        await ctx.editMessageText(text, { parse_mode: "HTML", reply_markup: replyMarkup });
        return;
      } catch {
        // Fallback to reply if message can't be edited
      }
    }
    await ctx.reply(text, { parse_mode: "HTML", reply_markup: replyMarkup });
  }

  private async safeAnswer(ctx: UserContext, text?: string): Promise<void> {
    try {
      if (ctx.callbackQuery) {
        await ctx.answerCbQuery(text);
      }
    } catch {}
  }
}

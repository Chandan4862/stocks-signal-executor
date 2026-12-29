/*
  ConfigHandler: Interactive menu-based & command-based /config handler.

  User-facing settings (internal TSL settings are intentionally hidden):
    - max_trade_capital
    - per_trade_capital
    - max_active_trades
*/

import type { Pool } from "pg";
import type Redis from "ioredis";
import type { UserContext } from "../middleware/userResolver";
import { ConfigService, USER_CONFIG_KEYS, type UserConfigKey } from "../../services/configService";
import {
  CALLBACKS,
  USER_SETTINGS_META,
  buildBackToMenuMarkup,
  buildConfigEditScreen,
  buildConfigMenu,
  buildConfigResetAllConfirmScreen,
  buildGetStartedMarkup,
  buildUpgradeToExecutionMarkup,
  type RenderedScreen,
} from "../ui/menus";
import { escapeHtml } from "../ui/messageFormatter";

const CONFIG_STATE_PREFIX = "config:state:";
const CONFIG_STATE_TTL = 300; // 5 minutes

interface ConfigEditState {
  key: UserConfigKey;
  promptMessageId?: number;
}

function isUserConfigKey(key: string): key is UserConfigKey {
  return (USER_CONFIG_KEYS as readonly string[]).includes(key);
}

function formatFriendlyValue(key: UserConfigKey, raw: string): string {
  const meta = USER_SETTINGS_META[key];
  if (meta.unit === "inr") {
    const num = Number(raw);
    if (!Number.isNaN(num)) {
      return num % 1 === 0 ? `₹${num.toLocaleString("en-IN")}` : `₹${num.toFixed(2)}`;
    }
  }
  return raw;
}

export class ConfigHandler {
  constructor(
    private pool: Pool,
    private redis?: Redis,
  ) {}

  /* ------------------------------------------------------------------ */
  /*  Command handler                                                    */
  /* ------------------------------------------------------------------ */

  /** /config — Interactive menu, or quick set/reset command */
  async handleConfig(ctx: UserContext): Promise<void> {
    const user = ctx.state.user;
    if (!user) return;
    const chatId = this.getChatId(ctx);
    if (chatId) await this.clearEditState(chatId);

    if (user.status !== "ACTIVE") {
      await ctx.reply("Finish broker setup first to customize your settings.", {
        reply_markup: buildGetStartedMarkup(),
      });
      return;
    }

    if (user.mode === "ALERTS_ONLY") {
      await ctx.reply(
        `ℹ️ Capital and trade limits apply to <b>Trade Execution</b> mode.\n` +
          `Use /instruments to pick your alert instruments, or upgrade anytime.`,
        {
          parse_mode: "HTML",
          reply_markup: buildUpgradeToExecutionMarkup(),
        },
      );
      return;
    }

    const text = (ctx.message as any)?.text ?? "";
    const args = text.split(/\s+/).slice(1);

    const configSvc = new ConfigService(this.pool);
    await configSvc.loadForUser(user.id);

    // /config → open interactive menu
    if (args.length === 0) {
      const screen = await this.renderMainConfigScreen(configSvc, user.id);
      await ctx.reply(screen.text, {
        parse_mode: screen.parseMode,
        reply_markup: screen.replyMarkup,
      });
      return;
    }

    // /config reset <key|all>
    if (args[0].toLowerCase() === "reset") {
      await this.handleReset(ctx, configSvc, user.id, args.slice(1));
      return;
    }

    // /config <key> <value>
    if (args.length === 2) {
      const key = args[0].toLowerCase();
      const rawValue = args[1].replace(/[₹,\s]/g, "");
      if (!isUserConfigKey(key)) {
        const screen = await this.renderMainConfigScreen(
          configSvc,
          user.id,
          `⚠️ Setting <code>${escapeHtml(key)}</code> isn't available. Tap a setting below to edit.`,
        );
        await ctx.reply(screen.text, {
          parse_mode: screen.parseMode,
          reply_markup: screen.replyMarkup,
        });
        return;
      }

      const validationError = this.validateValue(key, rawValue);
      if (validationError) {
        const screen = await this.renderMainConfigScreen(
          configSvc,
          user.id,
          `⚠️ ${escapeHtml(validationError)}`,
        );
        await ctx.reply(screen.text, {
          parse_mode: screen.parseMode,
          reply_markup: screen.replyMarkup,
        });
        return;
      }

      const result = await configSvc.setForUser(user.id, key, rawValue);
      const notice = result.ok
        ? `✅ <b>${USER_SETTINGS_META[key].label}</b> updated to ${escapeHtml(formatFriendlyValue(key, rawValue))}.`
        : `⚠️ ${escapeHtml(result.message)}`;
      const screen = await this.renderMainConfigScreen(configSvc, user.id, notice);
      await ctx.reply(screen.text, {
        parse_mode: screen.parseMode,
        reply_markup: screen.replyMarkup,
      });
      return;
    }

    const screen = await this.renderMainConfigScreen(configSvc, user.id);
    await ctx.reply(screen.text, {
      parse_mode: screen.parseMode,
      reply_markup: screen.replyMarkup,
    });
  }

  /* ------------------------------------------------------------------ */
  /*  Inline button callback router (cfg:*)                              */
  /* ------------------------------------------------------------------ */

  async handleCallback(ctx: UserContext, data: string): Promise<void> {
    const user = ctx.state.user;
    if (!user) return;
    const chatId = this.getChatId(ctx);

    if (user.status !== "ACTIVE") {
      await this.safeAnswer(ctx);
      await this.editOrSend(ctx, {
        text: "Finish broker setup first to customize your settings.",
        parseMode: "HTML",
        replyMarkup: buildGetStartedMarkup(),
      });
      return;
    }

    if (user.mode === "ALERTS_ONLY") {
      await this.safeAnswer(ctx);
      await this.editOrSend(ctx, {
        text:
          `ℹ️ Capital and trade limits apply to <b>Trade Execution</b> mode.\n` +
          `Use /instruments to pick your alert instruments, or upgrade anytime.`,
        parseMode: "HTML",
        replyMarkup: buildUpgradeToExecutionMarkup(),
      });
      return;
    }

    const configSvc = new ConfigService(this.pool);
    await configSvc.loadForUser(user.id);

    // View main settings menu
    if (data === CALLBACKS.CONFIG_VIEW || data === CALLBACKS.CONFIG_CANCEL) {
      await this.safeAnswer(ctx, data === CALLBACKS.CONFIG_CANCEL ? "Cancelled." : undefined);
      if (chatId) await this.clearEditState(chatId);
      const screen = await this.renderMainConfigScreen(configSvc, user.id);
      await this.editOrSend(ctx, screen);
      return;
    }

    // Open edit prompt for a single setting
    if (data.startsWith(CALLBACKS.CONFIG_EDIT_PREFIX)) {
      await this.safeAnswer(ctx);
      const key = data.slice(CALLBACKS.CONFIG_EDIT_PREFIX.length);
      if (!isUserConfigKey(key)) return;

      const overrides = await this.getUserOverrides(user.id);
      const screen = buildConfigEditScreen({
        key,
        currentValue: configSvc.getValue(key),
        defaultValue: configSvc.getDefault(key),
        isCustom: overrides.has(key),
      });
      const msgId = await this.editOrSend(ctx, screen);
      if (chatId) await this.saveEditState(chatId, { key, promptMessageId: msgId });
      return;
    }

    // Quick preset update: cfg:set:<key>:<value>
    if (data.startsWith(CALLBACKS.CONFIG_SET_PREFIX)) {
      const rest = data.slice(CALLBACKS.CONFIG_SET_PREFIX.length);
      const sep = rest.indexOf(":");
      const key = sep >= 0 ? rest.slice(0, sep) : "";
      const value = sep >= 0 ? rest.slice(sep + 1) : "";
      if (!isUserConfigKey(key)) return;

      const validationError = this.validateValue(key, value);
      if (validationError) {
        await this.safeAnswer(ctx, validationError);
        return;
      }

      const result = await configSvc.setForUser(user.id, key, value);
      if (chatId) await this.clearEditState(chatId);
      await this.safeAnswer(
        ctx,
        result.ok ? `Saved ${formatFriendlyValue(key, value)}` : "Couldn't save setting.",
      );
      const notice = result.ok
        ? `✅ <b>${USER_SETTINGS_META[key].label}</b> updated to ${escapeHtml(formatFriendlyValue(key, value))}.`
        : `⚠️ ${escapeHtml(result.message)}`;
      const screen = await this.renderMainConfigScreen(configSvc, user.id, notice);
      await this.editOrSend(ctx, screen);
      return;
    }

    // Reset single setting: cfg:reset:<key>
    if (data.startsWith(CALLBACKS.CONFIG_RESET_PREFIX)) {
      const key = data.slice(CALLBACKS.CONFIG_RESET_PREFIX.length);
      if (!isUserConfigKey(key)) return;

      try {
        await this.pool.query("DELETE FROM user_config WHERE user_id = $1 AND key = $2", [
          user.id,
          key,
        ]);
        await configSvc.loadForUser(user.id);
        if (chatId) await this.clearEditState(chatId);
        await this.safeAnswer(ctx, "Reset to default.");
        const defStr = formatFriendlyValue(key, configSvc.getDefault(key));
        const screen = await this.renderMainConfigScreen(
          configSvc,
          user.id,
          `↺ <b>${USER_SETTINGS_META[key].label}</b> reset to default (${escapeHtml(defStr)}).`,
        );
        await this.editOrSend(ctx, screen);
      } catch {
        await this.safeAnswer(ctx, "Couldn't reset setting.");
      }
      return;
    }

    // Reset all confirmation screen
    if (data === CALLBACKS.CONFIG_RESET_ALL_PROMPT) {
      await this.safeAnswer(ctx);
      if (chatId) await this.clearEditState(chatId);
      const overrides = await this.getUserOverrides(user.id);
      const count = USER_CONFIG_KEYS.filter((k) => overrides.has(k)).length;
      if (count === 0) {
        const screen = await this.renderMainConfigScreen(
          configSvc,
          user.id,
          "ℹ️ Already using default settings.",
        );
        await this.editOrSend(ctx, screen);
        return;
      }
      await this.editOrSend(ctx, buildConfigResetAllConfirmScreen(count));
      return;
    }

    // Confirm reset all (only removes user-facing keys)
    if (data === CALLBACKS.CONFIG_RESET_ALL_CONFIRM) {
      try {
        const res = await this.pool.query(
          "DELETE FROM user_config WHERE user_id = $1 AND key = ANY($2)",
          [user.id, [...USER_CONFIG_KEYS]],
        );
        await configSvc.loadForUser(user.id);
        if (chatId) await this.clearEditState(chatId);
        await this.safeAnswer(ctx, "All settings reset.");
        const count = res.rowCount ?? 0;
        const notice =
          count > 0
            ? `↺ Reset ${count} setting(s) back to defaults.`
            : "ℹ️ Already using default settings.";
        const screen = await this.renderMainConfigScreen(configSvc, user.id, notice);
        await this.editOrSend(ctx, screen);
      } catch {
        await this.safeAnswer(ctx, "Couldn't reset settings.");
      }
    }
  }

  /** Backward-compatible alias for existing callers */
  async handleConfigViewCallback(ctx: UserContext): Promise<void> {
    await this.handleCallback(ctx, CALLBACKS.CONFIG_VIEW);
  }

  /* ------------------------------------------------------------------ */
  /*  Custom value text input handler                                    */
  /* ------------------------------------------------------------------ */

  /**
   * Processes a custom number typed by the user while editing a setting.
   * Returns true if the message was consumed.
   */
  async handleTextInput(ctx: UserContext): Promise<boolean> {
    const user = ctx.state.user;
    const chatId = this.getChatId(ctx);
    if (!user || !chatId) return false;

    const state = await this.getEditState(chatId);
    if (!state || !isUserConfigKey(state.key)) return false;

    const rawText = ((ctx.message as any)?.text ?? "").trim();
    if (!rawText || rawText.startsWith("/")) return false;

    const cleaned = rawText.replace(/[₹,\s]/g, "");
    const configSvc = new ConfigService(this.pool);
    await configSvc.loadForUser(user.id);

    const validationError = this.validateValue(state.key, cleaned);
    if (validationError) {
      const overrides = await this.getUserOverrides(user.id);
      const screen = buildConfigEditScreen({
        key: state.key,
        currentValue: configSvc.getValue(state.key),
        defaultValue: configSvc.getDefault(state.key),
        isCustom: overrides.has(state.key),
        error: validationError,
      });
      await this.updatePrompt(ctx, chatId, state, screen);
      return true;
    }

    const result = await configSvc.setForUser(user.id, state.key, cleaned);
    await this.clearEditState(chatId);
    try {
      await ctx.deleteMessage();
    } catch {}

    const notice = result.ok
      ? `✅ <b>${USER_SETTINGS_META[state.key].label}</b> updated to ${escapeHtml(formatFriendlyValue(state.key, cleaned))}.`
      : `⚠️ ${escapeHtml(result.message)}`;
    const screen = await this.renderMainConfigScreen(configSvc, user.id, notice);
    await this.updatePrompt(ctx, chatId, state, screen);
    return true;
  }

  /* ------------------------------------------------------------------ */
  /*  Helpers                                                            */
  /* ------------------------------------------------------------------ */

  private validateValue(key: UserConfigKey, value: string): string | null {
    const num = Number(value);
    if (!value || Number.isNaN(num) || num <= 0) {
      return "Please enter a positive number.";
    }
    if (key === "max_active_trades" && !Number.isInteger(num)) {
      return "Max Open Trades must be a whole number.";
    }
    return null;
  }

  private async renderMainConfigScreen(
    configSvc: ConfigService,
    userId: number,
    notice?: string,
  ): Promise<RenderedScreen> {
    const overrides = await this.getUserOverrides(userId);
    const values = {
      max_trade_capital: configSvc.getValue("max_trade_capital"),
      per_trade_capital: configSvc.getValue("per_trade_capital"),
      max_active_trades: configSvc.getValue("max_active_trades"),
    } satisfies Record<UserConfigKey, string>;

    return buildConfigMenu({ values, overrides, notice });
  }

  private async getUserOverrides(userId: number): Promise<Set<string>> {
    try {
      const res = await this.pool.query(
        "SELECT key FROM user_config WHERE user_id = $1 AND key = ANY($2)",
        [userId, [...USER_CONFIG_KEYS]],
      );
      return new Set(res.rows.map((r: any) => r.key));
    } catch {
      return new Set();
    }
  }

  private async handleReset(
    ctx: UserContext,
    configSvc: ConfigService,
    userId: number,
    args: string[],
  ): Promise<void> {
    if (args.length === 0) {
      const screen = await this.renderMainConfigScreen(
        configSvc,
        userId,
        "ℹ️ Tap a setting below to reset it to default.",
      );
      await ctx.reply(screen.text, {
        parse_mode: screen.parseMode,
        reply_markup: screen.replyMarkup,
      });
      return;
    }

    const target = args[0].toLowerCase();

    if (target === "all") {
      try {
        const res = await this.pool.query(
          "DELETE FROM user_config WHERE user_id = $1 AND key = ANY($2)",
          [userId, [...USER_CONFIG_KEYS]],
        );
        await configSvc.loadForUser(userId);
        const count = res.rowCount ?? 0;
        const notice =
          count > 0
            ? `↺ Reset ${count} setting(s) back to defaults.`
            : "ℹ️ Already using default settings.";
        const screen = await this.renderMainConfigScreen(configSvc, userId, notice);
        await ctx.reply(screen.text, {
          parse_mode: screen.parseMode,
          reply_markup: screen.replyMarkup,
        });
      } catch {
        await ctx.reply("❌ Couldn't reset your settings right now. Please try again.", {
          reply_markup: buildBackToMenuMarkup(),
        });
      }
      return;
    }

    if (!isUserConfigKey(target)) {
      const screen = await this.renderMainConfigScreen(
        configSvc,
        userId,
        `⚠️ Setting <code>${escapeHtml(target)}</code> isn't available.`,
      );
      await ctx.reply(screen.text, {
        parse_mode: screen.parseMode,
        reply_markup: screen.replyMarkup,
      });
      return;
    }

    try {
      const res = await this.pool.query("DELETE FROM user_config WHERE user_id = $1 AND key = $2", [
        userId,
        target,
      ]);
      await configSvc.loadForUser(userId);
      const notice =
        (res.rowCount ?? 0) > 0
          ? `↺ <b>${USER_SETTINGS_META[target].label}</b> reset to default.`
          : `ℹ️ <b>${USER_SETTINGS_META[target].label}</b> is already using the default value.`;
      const screen = await this.renderMainConfigScreen(configSvc, userId, notice);
      await ctx.reply(screen.text, {
        parse_mode: screen.parseMode,
        reply_markup: screen.replyMarkup,
      });
    } catch {
      await ctx.reply("❌ Couldn't reset that setting right now. Please try again.", {
        reply_markup: buildBackToMenuMarkup(),
      });
    }
  }

  private async getEditState(chatId: string): Promise<ConfigEditState | null> {
    if (!this.redis) return null;
    const raw = await this.redis.get(`${CONFIG_STATE_PREFIX}${chatId}`);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as ConfigEditState;
    } catch {
      await this.clearEditState(chatId);
      return null;
    }
  }

  private async saveEditState(chatId: string, state: ConfigEditState): Promise<void> {
    if (!this.redis) return;
    await this.redis.set(
      `${CONFIG_STATE_PREFIX}${chatId}`,
      JSON.stringify(state),
      "EX",
      CONFIG_STATE_TTL,
    );
  }

  private async clearEditState(chatId: string): Promise<void> {
    if (!this.redis) return;
    await this.redis.del(`${CONFIG_STATE_PREFIX}${chatId}`);
  }

  private async editOrSend(ctx: UserContext, screen: RenderedScreen): Promise<number | undefined> {
    const cbMsgId = (ctx.callbackQuery as any)?.message?.message_id as number | undefined;
    if (cbMsgId) {
      try {
        await ctx.editMessageText(screen.text, {
          parse_mode: screen.parseMode,
          reply_markup: screen.replyMarkup,
        });
        return cbMsgId;
      } catch {}
    }
    const sent = await ctx.reply(screen.text, {
      parse_mode: screen.parseMode,
      reply_markup: screen.replyMarkup,
    });
    return sent?.message_id;
  }

  private async updatePrompt(
    ctx: UserContext,
    chatId: string,
    state: ConfigEditState,
    screen: RenderedScreen,
  ): Promise<void> {
    if (state.promptMessageId) {
      try {
        await ctx.telegram.editMessageText(chatId, state.promptMessageId, undefined, screen.text, {
          parse_mode: screen.parseMode,
          reply_markup: screen.replyMarkup,
        });
        return;
      } catch {}
    }
    const sent = await ctx.reply(screen.text, {
      parse_mode: screen.parseMode,
      reply_markup: screen.replyMarkup,
    });
    if (sent?.message_id && state.promptMessageId !== sent.message_id) {
      await this.saveEditState(chatId, { ...state, promptMessageId: sent.message_id });
    }
  }

  private async safeAnswer(ctx: UserContext, text?: string): Promise<void> {
    try {
      if (ctx.callbackQuery) {
        await ctx.answerCbQuery(text);
      }
    } catch {}
  }

  private getChatId(ctx: UserContext): string | null {
    const id = ctx.chat?.id;
    return id != null ? String(id) : null;
  }
}

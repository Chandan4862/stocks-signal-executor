import { describe, expect, it, vi } from "vitest";
import axios from "axios";
import { CALLBACKS, buildHowItWorksScreen, buildWelcomeMenu } from "../src/telegram/ui/menus";
import { InstrumentHandler } from "../src/telegram/handlers/instrumentHandler";
import { AdminHandler } from "../src/telegram/handlers/adminHandler";
import { ConfigHandler } from "../src/telegram/handlers/configHandler";
import { TradeSyncService } from "../src/services/tradeSyncService";
import { formatInstrumentLabel, formatTradeAlert } from "../src/telegram/ui/messageFormatter";
import { resolveRecoId } from "../src/services/alertDispatchService";

import { UserResolverMiddleware } from "../src/telegram/middleware/userResolver";

function createCtx(overrides: Record<string, any> = {}) {
  return {
    chat: { id: 100 },
    from: { id: 999, username: "admin", first_name: "Admin" },
    state: { user: null },
    message: { text: "" },
    callbackQuery: undefined,
    reply: vi.fn(async () => ({ message_id: 1 })),
    editMessageText: vi.fn(async () => true),
    answerCbQuery: vi.fn(async () => true),
    ...overrides,
  } as any;
}

describe("Alerts-Only menus, formatters, and admin controls", () => {
  it("shows both Trade Execution and Alerts Only buttons on welcome menu with MC Pro attribution", () => {
    const welcome = buildWelcomeMenu();
    const callbacks = welcome.replyMarkup.inline_keyboard.flat().map((b: any) => b.callback_data);
    expect(callbacks).toContain(CALLBACKS.ONB_MODE_EXECUTION);
    expect(callbacks).toContain(CALLBACKS.ONB_MODE_ALERTS);
    expect(welcome.text).toContain("Moneycontrol Pro (MC Pro)");

    const howItWorks = buildHowItWorksScreen();
    expect(howItWorks.text).toContain("Moneycontrol Pro (MC Pro)");
  });

  it("formats trade alerts and resolves canonical recoId consistently", () => {
    expect(resolveRecoId({ id: 101, reco_id: 501 })).toBe(501);
    expect(resolveRecoId({ id: 101 })).toBe(101);
    expect(formatInstrumentLabel("cash")).toBe("Cash / Equity");
    expect(formatInstrumentLabel("futures")).toBe("Futures");

    const html = formatTradeAlert({
      id: 101,
      reco_id: 501,
      sc_symbol: "M&M",
      instrument_type: "options",
      reco_type: "buy",
      entry_condition: "between",
      entry_price: 100,
      entry_price_2: 110,
      target_price_1: 130,
      stoploss_price: 90,
      rationale: "Strong breakout <weekly>",
    });
    expect(html).toContain("M&amp;M");
    expect(html).toContain("Options");
    expect(html).toContain("Ref: #501");
    expect(html).toContain("&lt;weekly&gt;");
  });

  it("preserves non-cash/options instrument_type in TradeSyncService normalizers", async () => {
    const getSpy = vi.spyOn(axios, "get").mockResolvedValueOnce({
      data: [
        {
          id: 1,
          reco_id: 1001,
          sc_symbol: "NIFTY",
          instrument_type: " Futures ",
          reco_type: "buy",
          entry_price: 22000,
          stoploss_price: 21800,
        },
      ],
    });
    const svc = new TradeSyncService({
      apis: { activeTradesUrl: "http://mock/active", closedTradesUrl: "http://mock/closed" },
    } as any);
    const actives = await svc.fetchActiveTrades();
    expect(actives[0].instrument_type).toBe("futures");
    getSpy.mockRestore();
  });

  it("toggles instruments in InstrumentHandler and saves preference", async () => {
    const enabled = new Set<string>(["cash"]);
    const pool = {
      query: vi.fn(async (sql: string, params: any[] = []) => {
        if (sql.includes("SELECT DISTINCT")) {
          return {
            rows: [
              { instrument_type: "cash" },
              { instrument_type: "options" },
              { instrument_type: "futures" },
            ],
          };
        }
        if (
          sql.includes("INSERT INTO user_instrument_preferences") &&
          sql.includes("NOT user_instrument_preferences.enabled")
        ) {
          const type = params[1];
          if (enabled.has(type)) enabled.delete(type);
          else enabled.add(type);
          return { rows: [{ enabled: enabled.has(type) }] };
        }
        if (sql.includes("SELECT instrument_type") && sql.includes("enabled = TRUE")) {
          return { rows: [...enabled].map((instrument_type) => ({ instrument_type })) };
        }
        return { rows: [], rowCount: 0 };
      }),
    } as any;
    const userService = { setAlertsEnabled: vi.fn(), findById: vi.fn() } as any;
    const handler = new InstrumentHandler(pool, userService);

    const ctx = createCtx({
      state: { user: { id: 10, mode: "ALERTS_ONLY", alerts_enabled: true } },
      callbackQuery: {
        data: `${CALLBACKS.INST_TOGGLE_PREFIX}options`,
        message: { message_id: 5, reply_markup: { inline_keyboard: [] } },
      },
    });
    await handler.handleCallback(ctx, `${CALLBACKS.INST_TOGGLE_PREFIX}options`);
    expect(enabled.has("options")).toBe(true);
    expect(ctx.editMessageText).toHaveBeenCalled();
    expect(ctx.editMessageText.mock.calls[0][0]).toContain("2 of 3 selected");
  });

  it("restricts /alert_limit to opsChatId + adminUserId and updates global/user limits", async () => {
    const appConfig = new Map<string, string>([["max_daily_alerts", "5"]]);
    const userConfig = new Map<string, string>();
    const users = [
      {
        id: 2,
        telegram_chat_id: "222",
        telegram_username: "alice",
        display_name: "Alice",
        mode: "ALERTS_ONLY",
        alerts_enabled: true,
      },
    ];
    const pool = {
      query: vi.fn(async (sql: string, params: any[] = []) => {
        if (sql.includes("SELECT key, value FROM app_config")) {
          return { rows: [...appConfig.entries()].map(([key, value]) => ({ key, value })) };
        }
        if (sql.includes("INSERT INTO app_config")) {
          appConfig.set(params[0], params[1]);
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes("INSERT INTO user_config")) {
          userConfig.set(`${params[0]}:${params[1]}`, params[2]);
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes("DELETE FROM user_config")) {
          userConfig.delete(`${params[0]}:${params[1]}`);
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes("SELECT * FROM users WHERE LOWER(telegram_username)")) {
          return { rows: users };
        }
        if (sql.includes("SELECT * FROM users ORDER BY id")) {
          return { rows: users };
        }
        return { rows: [], rowCount: 0 };
      }),
    } as any;

    const admin = new AdminHandler(pool, "-100999", "999");

    // Unauthorized chat rejected
    const badCtx = createCtx({
      chat: { id: 123 },
      from: { id: 999 },
      message: { text: "/alert_limit default 10" },
    });
    await admin.handleAlertLimit(badCtx);
    expect(badCtx.reply.mock.calls[0][0]).toContain("admin-only");
    expect(appConfig.get("max_daily_alerts")).toBe("5");

    // Authorized ops group updates default to 0 (unlimited)
    const okCtx = createCtx({
      chat: { id: -100999 },
      from: { id: 999 },
      message: { text: "/alert_limit default 0" },
    });
    await admin.handleAlertLimit(okCtx);
    expect(appConfig.get("max_daily_alerts")).toBe("0");

    // Per-user override by @username
    const userCtx = createCtx({
      chat: { id: -100999 },
      from: { id: 999 },
      message: { text: "/alert_limit @alice 3" },
    });
    await admin.handleAlertLimit(userCtx);
    expect(userConfig.get("2:max_daily_alerts")).toBe("3");

    // Reset per-user override
    const resetCtx = createCtx({
      chat: { id: -100999 },
      from: { id: 999 },
      message: { text: "/alert_limit @alice reset" },
    });
    await admin.handleAlertLimit(resetCtx);
    expect(userConfig.has("2:max_daily_alerts")).toBe(false);
  });

  it("blocks regular users from editing max_daily_alerts and blocks ALERTS_ONLY users from /config", async () => {
    const pool = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } as any;
    const handler = new ConfigHandler(pool);

    const execCtx = createCtx({
      state: { user: { id: 1, status: "ACTIVE", mode: "EXECUTION" } },
      message: { text: "/config max_daily_alerts 999" },
    });
    await handler.handleConfig(execCtx);
    expect(execCtx.reply.mock.calls[0][0]).toContain("isn't available");

    const alertCtx = createCtx({
      state: { user: { id: 2, status: "ACTIVE", mode: "ALERTS_ONLY" } },
      message: { text: "/config" },
    });
    await handler.handleConfig(alertCtx);
    expect(alertCtx.reply.mock.calls[0][0]).toContain("Trade Execution");
  });

  it("sends personalized mode-selection screen immediately on unregistered user's first message", async () => {
    const userRepo = { findByTelegramChatId: vi.fn(async () => null) } as any;
    const resolver = new UserResolverMiddleware(userRepo, { loggerChatId: "-1001" });
    const mw = resolver.middleware();

    const ctx = createCtx({
      chat: { id: 424242 },
      from: { id: 424242, first_name: "Riya", username: "riya" },
      message: { text: "hi" },
    });
    const next = vi.fn();
    await mw(ctx, next);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledTimes(1);
    const [text, opts] = ctx.reply.mock.calls[0];
    expect(text).toContain("Welcome, Riya!");
    expect(text).toContain("Moneycontrol Pro (MC Pro)");
    const callbacks = opts.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    expect(callbacks).toContain(CALLBACKS.ONB_MODE_ALERTS);
    expect(callbacks).toContain(CALLBACKS.ONB_MODE_EXECUTION);
  });

  it("handles /renew_tokens with access control, getActiveUsers default, and comma-separated IDs", async () => {
    const users = [
      {
        id: 1,
        telegram_chat_id: "101",
        telegram_username: "alice",
        display_name: "Alice",
        status: "ACTIVE",
        mode: "EXECUTION",
        trading_enabled: true,
        dhan_credentials_enc: Buffer.from("enc1"),
      },
      {
        id: 2,
        telegram_chat_id: "102",
        telegram_username: "bob",
        display_name: "Bob",
        status: "ACTIVE",
        mode: "EXECUTION",
        trading_enabled: true,
        dhan_credentials_enc: null,
      },
      {
        id: 5,
        telegram_chat_id: "105",
        telegram_username: "charlie",
        display_name: "Charlie",
        status: "ACTIVE",
        mode: "ALERTS_ONLY",
        trading_enabled: false,
        dhan_credentials_enc: null,
      },
    ];
    const pool = {
      query: vi.fn(async (sql: string, params: any[] = []) => {
        if (sql.includes("trading_enabled = TRUE")) {
          return { rows: users.filter((u) => u.status === "ACTIVE" && u.trading_enabled) };
        }
        if (sql.includes("SELECT * FROM users WHERE id = $1")) {
          return { rows: users.filter((u) => u.id === Number(params[0])) };
        }
        return { rows: [], rowCount: 0 };
      }),
    } as any;

    const redis = {
      ttl: vi.fn(async (key: string) => (key === "token:1" ? 14 * 3600 + 12 * 60 : -2)),
    } as any;
    const tokenQueue = {
      add: vi.fn(
        async (_name: string, _data: Record<string, any>, _opts?: Record<string, any>) => ({}),
      ),
    };
    const queues = new Map<string, any>([["token-renewal", tokenQueue]]);

    const admin = new AdminHandler(pool, "-100999", "999", redis, queues);

    // 1. Unauthorized chat rejected
    const badCtx = createCtx({
      chat: { id: 123 },
      from: { id: 999 },
      message: { text: "/renew_tokens" },
    });
    await admin.handleRenewTokens(badCtx);
    expect(badCtx.reply.mock.calls[0][0]).toContain("admin-only");
    expect(tokenQueue.add).not.toHaveBeenCalled();

    // 2. No IDs -> uses getActiveUsers() (1 queued, 2 skipped due to missing creds)
    const allCtx = createCtx({
      chat: { id: -100999 },
      from: { id: 999 },
      message: { text: "/renew_tokens" },
    });
    await admin.handleRenewTokens(allCtx);
    expect(tokenQueue.add).toHaveBeenCalledTimes(1);
    expect(tokenQueue.add.mock.calls[0][1]).toMatchObject({
      userId: 1,
      action: "GENERATE_TOTP",
    });
    const allReply = allCtx.reply.mock.calls[0][0];
    expect(allReply).toContain("1 queued");
    expect(allReply).toContain("1 skipped");
    expect(allReply).toContain("Token valid (14h 12m left)");
    expect(allReply).toContain("token-renew-1-");
    expect(allReply).toContain("no saved credentials");

    // 3. Comma-separated IDs with missing & invalid entries
    tokenQueue.add.mockClear();
    const someCtx = createCtx({
      chat: { id: -100999 },
      from: { id: 999 },
      message: { text: "/renew_tokens 1, 5, 99, abc, 1" },
    });
    await admin.handleRenewTokens(someCtx);
    expect(tokenQueue.add).toHaveBeenCalledTimes(1);
    const someReply = someCtx.reply.mock.calls[0][0];
    expect(someReply).toContain("1 queued");
    expect(someReply).toContain("1 skipped");
    expect(someReply).toContain("1 not found");
    expect(someReply).toContain("1 invalid");
    expect(someReply).toContain("Alerts Only mode");
    expect(someReply).toContain("User not found");
    expect(someReply).toContain("abc");
  });
});

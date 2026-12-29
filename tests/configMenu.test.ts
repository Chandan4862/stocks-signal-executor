import { describe, expect, it, vi } from "vitest";
import { CALLBACKS, buildConfigMenu } from "../src/telegram/ui/menus";
import { ConfigHandler } from "../src/telegram/handlers/configHandler";

function createFakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    set: vi.fn(async (k: string, v: string) => {
      store.set(k, v);
      return "OK";
    }),
    del: vi.fn(async (k: string) => {
      store.delete(k);
      return 1;
    }),
  };
}

function createFakePool() {
  const userOverrides = new Map<string, string>();
  const query = vi.fn(async (sql: string, params: any[] = []) => {
    if (sql.includes("FROM app_config")) return { rows: [] };
    if (sql.includes("SELECT key, value FROM user_config")) {
      return {
        rows: [...userOverrides.entries()].map(([key, value]) => ({ key, value })),
      };
    }
    if (sql.includes("SELECT key FROM user_config")) {
      const allowed = Array.isArray(params[1]) ? new Set(params[1]) : null;
      return {
        rows: [...userOverrides.keys()]
          .filter((k) => !allowed || allowed.has(k))
          .map((key) => ({ key })),
      };
    }
    if (sql.includes("INSERT INTO user_config")) {
      userOverrides.set(params[1], params[2]);
      return { rowCount: 1, rows: [] };
    }
    if (sql.includes("DELETE FROM user_config") && sql.includes("key = ANY")) {
      const keys: string[] = params[1];
      let removed = 0;
      for (const k of keys) {
        if (userOverrides.delete(k)) removed++;
      }
      return { rowCount: removed, rows: [] };
    }
    if (sql.includes("DELETE FROM user_config") && sql.includes("key = $2")) {
      const existed = userOverrides.delete(params[1]);
      return { rowCount: existed ? 1 : 0, rows: [] };
    }
    return { rows: [], rowCount: 0 };
  });

  return { pool: { query } as any, userOverrides, query };
}

function createCtx(overrides: Record<string, any> = {}) {
  return {
    chat: { id: 555 },
    state: { user: { id: 42, status: "ACTIVE" } },
    message: { text: "/config" },
    callbackQuery: undefined,
    reply: vi.fn(async () => ({ message_id: 100 })),
    editMessageText: vi.fn(async () => true),
    deleteMessage: vi.fn(async () => true),
    answerCbQuery: vi.fn(async () => true),
    telegram: {
      editMessageText: vi.fn(async () => true),
    },
    ...overrides,
  } as any;
}

describe("interactive /config menu", () => {
  it("shows only the 3 capital/trade settings and excludes all TSL fields", () => {
    const screen = buildConfigMenu({
      values: {
        max_trade_capital: "25000",
        per_trade_capital: "3000",
        max_active_trades: "5",
      },
      overrides: new Set(["per_trade_capital", "max_active_trades"]),
    });

    expect(screen.text).toContain("Max Total Capital");
    expect(screen.text).toContain("Capital Per Trade");
    expect(screen.text).toContain("Max Open Trades");
    expect(screen.text).not.toContain("Trailing SL");
    expect(screen.text).not.toContain("Initial SL");
    expect(screen.text).not.toContain("Trailing step");
    expect(screen.text).not.toContain("tsl_");
    expect(screen.text).toContain("2 custom · 1 default");

    const labels = screen.replyMarkup.inline_keyboard.flat().map((b: any) => b.text);
    expect(labels).toContain("💰 Max Capital");
    expect(labels).toContain("🎯 Per Trade");
    expect(labels).toContain("📊 Max Open Trades");
    expect(labels).toContain("↺ Reset All Defaults");
  });

  it("supports preset button updates and custom typed input", async () => {
    const { pool, userOverrides } = createFakePool();
    const redis = createFakeRedis();
    const handler = new ConfigHandler(pool, redis as any);

    // Tap Edit Per Trade
    const editCtx = createCtx({
      callbackQuery: {
        data: `${CALLBACKS.CONFIG_EDIT_PREFIX}per_trade_capital`,
        message: { message_id: 10 },
      },
    });
    await handler.handleCallback(editCtx, `${CALLBACKS.CONFIG_EDIT_PREFIX}per_trade_capital`);
    expect(redis.store.has("config:state:555")).toBe(true);

    // Tap ₹5,000 preset
    const presetCtx = createCtx({
      callbackQuery: {
        data: `${CALLBACKS.CONFIG_SET_PREFIX}per_trade_capital:5000`,
        message: { message_id: 10 },
      },
    });
    await handler.handleCallback(presetCtx, `${CALLBACKS.CONFIG_SET_PREFIX}per_trade_capital:5000`);
    expect(userOverrides.get("per_trade_capital")).toBe("5000");
    expect(redis.store.has("config:state:555")).toBe(false);

    // Edit Max Open Trades and test decimal rejection then valid integer
    await handler.handleCallback(
      createCtx({
        callbackQuery: {
          data: `${CALLBACKS.CONFIG_EDIT_PREFIX}max_active_trades`,
          message: { message_id: 10 },
        },
      }),
      `${CALLBACKS.CONFIG_EDIT_PREFIX}max_active_trades`,
    );

    const badCtx = createCtx({ message: { text: "3.5" } });
    expect(await handler.handleTextInput(badCtx)).toBe(true);
    expect(userOverrides.has("max_active_trades")).toBe(false);

    const okCtx = createCtx({ message: { text: "7" } });
    expect(await handler.handleTextInput(okCtx)).toBe(true);
    expect(userOverrides.get("max_active_trades")).toBe("7");
    expect(okCtx.deleteMessage).toHaveBeenCalledTimes(1);
  });

  it("rejects hidden TSL keys via slash command and leaves them untouched on reset all", async () => {
    const { pool, userOverrides } = createFakePool();
    userOverrides.set("tsl_increment_rs", "9");
    userOverrides.set("per_trade_capital", "4000");
    const redis = createFakeRedis();
    const handler = new ConfigHandler(pool, redis as any);

    const setTslCtx = createCtx({ message: { text: "/config tsl_increment_rs 5" } });
    await handler.handleConfig(setTslCtx);
    expect(userOverrides.get("tsl_increment_rs")).toBe("9");
    expect(setTslCtx.reply.mock.calls[0][0]).toContain("isn't available");

    const resetAllCtx = createCtx({
      callbackQuery: { data: CALLBACKS.CONFIG_RESET_ALL_CONFIRM, message: { message_id: 10 } },
    });
    await handler.handleCallback(resetAllCtx, CALLBACKS.CONFIG_RESET_ALL_CONFIRM);
    expect(userOverrides.has("per_trade_capital")).toBe(false);
    expect(userOverrides.get("tsl_increment_rs")).toBe("9");
  });
});

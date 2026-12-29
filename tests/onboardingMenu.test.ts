import { describe, expect, it, vi, beforeEach } from "vitest";
import { CALLBACKS, buildBrokerPickerMenu, buildMainMenu } from "../src/telegram/ui/menus";
import { OnboardingHandler } from "../src/telegram/handlers/onboardingHandler";
import { CredentialVault } from "../src/modules/auth/credentialVault";
import { BrokerRegistry } from "../src/modules/broker/brokerRegistry";
import { PostbackService } from "../src/services/postbackService";

const MASTER_KEY = "0123456789abcdef0123456789abcdef";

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
    ttl: vi.fn(async () => 7200),
    exists: vi.fn(async (k: string) => (store.has(k) ? 1 : 0)),
  };
}

function createMockCtx(overrides: Record<string, any> = {}) {
  return {
    chat: { id: 12345 },
    from: { id: 12345, username: "trader", first_name: "Test" },
    state: { user: null },
    message: { text: "" },
    callbackQuery: undefined,
    reply: vi.fn(async () => ({ message_id: 99 })),
    editMessageText: vi.fn(async () => true),
    deleteMessage: vi.fn(async () => true),
    answerCbQuery: vi.fn(async () => true),
    telegram: {
      editMessageText: vi.fn(async () => true),
    },
    ...overrides,
  } as any;
}

describe("onboarding menus & handler", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("renders Dhan, Groww, and Kite (Coming Soon) in broker picker", () => {
    const picker = buildBrokerPickerMenu({ canGoBack: true });
    const labels = picker.replyMarkup.inline_keyboard.flat().map((b: any) => b.text);
    expect(labels).toContain("⚡ Dhan");
    expect(labels).toContain("🌱 Groww");
    expect(labels).toContain("🚧 Kite (Coming Soon)");
    expect(labels).toContain("← Back");
    expect(labels).toContain("✖ Cancel");
  });

  it("shows IP Status for Dhan and IP Guide for Groww on main menu", () => {
    const dhanLabels = buildMainMenu({ broker: "dhan", trading_enabled: false })
      .replyMarkup.inline_keyboard.flat()
      .map((b: any) => b.text);
    expect(dhanLabels).toContain("📡 IP Status");
    expect(dhanLabels).toContain("▶ Enable Trading");

    const growwLabels = buildMainMenu({ broker: "groww", trading_enabled: true })
      .replyMarkup.inline_keyboard.flat()
      .map((b: any) => b.text);
    expect(growwLabels).toContain("ℹ️ IP Guide");
    expect(growwLabels).toContain("⏸ Pause Trading");
  });

  it("shows a coming-soon toast when Kite button is tapped", async () => {
    const vault = new CredentialVault(MASTER_KEY);
    const redis = createFakeRedis();
    const userService = { register: vi.fn() } as any;
    const handler = new OnboardingHandler(userService, vault, redis as any);

    const ctx = createMockCtx({ callbackQuery: { data: CALLBACKS.ONB_BROKER_KITE } });
    await handler.handleCallback(ctx, CALLBACKS.ONB_BROKER_KITE);

    expect(ctx.answerCbQuery).toHaveBeenCalledWith(expect.stringContaining("Kite"), {
      show_alert: true,
    });
    expect(redis.set).not.toHaveBeenCalled();
  });

  it("walks Dhan wizard, encrypts draft secrets, handles failed verify + retry, and activates on success", async () => {
    const vault = new CredentialVault(MASTER_KEY);
    const redis = createFakeRedis();
    const userRow: any = {
      id: 7,
      telegram_chat_id: "12345",
      broker: "dhan",
      status: "ONBOARDING",
      trading_enabled: false,
      dhan_client_id: null,
      broker_account_id: null,
      dhan_credentials_enc: null,
      dhan_credentials_iv: null,
    };
    const userService = {
      register: vi.fn(async () => userRow),
      findById: vi.fn(async () => userRow),
      setDhanClientId: vi.fn(async (_id: number, clientId: string) => {
        userRow.dhan_client_id = clientId;
      }),
      setBroker: vi.fn(),
      setBrokerCredentials: vi.fn(),
      markOnboarded: vi.fn(async () => {
        userRow.status = "ACTIVE";
      }),
      countActiveTrades: vi.fn(async () => 0),
    } as any;

    const ensureSession = vi
      .fn()
      .mockRejectedValueOnce(new Error("Invalid PIN"))
      .mockResolvedValueOnce({ status: "ready", token: "tok-123" });
    const validateSession = vi.fn(async () => true);
    vi.spyOn(BrokerRegistry, "sessionFor").mockReturnValue({
      broker: "dhan",
      sessionMode: "auto_totp",
      ensureSession,
      validateSession,
    } as any);

    const handler = new OnboardingHandler(userService, vault, redis as any);

    // 1. Select Dhan
    await handler.handleCallback(
      createMockCtx({
        callbackQuery: { data: CALLBACKS.ONB_BROKER_DHAN, message: { message_id: 10 } },
        state: { user: userRow },
      }),
      CALLBACKS.ONB_BROKER_DHAN,
    );

    // 2. Send Client ID
    const idCtx = createMockCtx({ state: { user: userRow }, message: { text: "1100123456" } });
    expect(await handler.handleTextInput(idCtx)).toBe(true);

    // 3. Send PIN — deleted & encrypted in Redis (never plaintext!)
    const pinCtx = createMockCtx({ state: { user: userRow }, message: { text: "987654" } });
    expect(await handler.handleTextInput(pinCtx)).toBe(true);
    expect(pinCtx.deleteMessage).toHaveBeenCalledTimes(1);
    const rawDraft = redis.store.get("onboarding:state:12345") ?? "";
    expect(rawDraft).not.toContain("987654");

    // 4. Send TOTP — first verify fails, does NOT mark onboarded, keeps draft
    const totpCtx = createMockCtx({
      state: { user: userRow },
      message: { text: "JBSWY3DPEHPK3PXP" },
    });
    expect(await handler.handleTextInput(totpCtx)).toBe(true);
    expect(totpCtx.deleteMessage).toHaveBeenCalledTimes(1);
    expect(userService.markOnboarded).not.toHaveBeenCalled();
    expect(redis.store.has("onboarding:state:12345")).toBe(true);

    // 5. Tap Retry — succeeds, activates user, saves token, clears draft
    const retryCtx = createMockCtx({
      state: { user: userRow },
      callbackQuery: { data: CALLBACKS.ONB_RETRY_VERIFY, message: { message_id: 10 } },
    });
    await handler.handleCallback(retryCtx, CALLBACKS.ONB_RETRY_VERIFY);
    expect(userService.setDhanClientId).toHaveBeenCalledWith(7, "1100123456");
    expect(userService.setBrokerCredentials).toHaveBeenCalled();
    expect(userService.markOnboarded).toHaveBeenCalledWith(7);
    expect(redis.store.get("token:7")).toBe("tok-123");
    expect(redis.store.has("onboarding:state:12345")).toBe(false);
  });

  it("blocks broker switching when trading is enabled or open trades exist", async () => {
    const vault = new CredentialVault(MASTER_KEY);
    const redis = createFakeRedis();
    const userRow: any = {
      id: 1,
      broker: "dhan",
      status: "ACTIVE",
      trading_enabled: true,
    };
    const userService = {
      countActiveTrades: vi.fn(async () => 2),
      clearBrokerCredentials: vi.fn(),
    } as any;
    const handler = new OnboardingHandler(userService, vault, redis as any);

    const ctx = createMockCtx({
      state: { user: userRow },
      callbackQuery: { data: CALLBACKS.BROKER_SWITCH_PROMPT, message: { message_id: 12 } },
    });
    await handler.handleCallback(ctx, CALLBACKS.BROKER_SWITCH_PROMPT);

    const [text] = ctx.editMessageText.mock.calls[0];
    expect(text).toContain("Can't Switch Broker");
    expect(text).toContain("2 open trade(s)");
    expect(userService.clearBrokerCredentials).not.toHaveBeenCalled();
  });

  it("does not send duplicate user notification on postback buy TRADED", async () => {
    const audit: any = {
      forUser: vi.fn().mockReturnThis(),
      info: vi.fn(async () => {}),
      warn: vi.fn(async () => {}),
      critical: vi.fn(async () => {}),
      notify: vi.fn(async () => {}),
      notifyOps: vi.fn(async () => {}),
    };
    const pg: any = { query: vi.fn(async () => ({ rows: [] })) };
    const svc = new PostbackService(pg, audit);

    await (svc as any).handleBuyOrderUpdate(
      { id: 1, user_id: 1, state: "AWAITING_ENTRY", entry_price: 100, symbol: "TCS", quantity: 1 },
      { orderId: "ORD1", orderStatus: "TRADED", price: 101 },
      audit,
    );

    expect(audit.info).toHaveBeenCalledTimes(1);
    expect(audit.notify).not.toHaveBeenCalled();
  });
});

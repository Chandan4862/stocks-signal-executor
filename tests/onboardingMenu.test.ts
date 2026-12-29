import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  CALLBACKS,
  buildBrokerDetailsScreen,
  buildBrokerPickerMenu,
  buildMainMenu,
} from "../src/telegram/ui/menus";
import { OnboardingHandler } from "../src/telegram/handlers/onboardingHandler";
import { CredentialVault } from "../src/modules/auth/credentialVault";
import { BrokerRegistry } from "../src/modules/broker/brokerRegistry";
import { generateTotpWithMeta } from "../src/modules/auth/totp";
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

  it("hides IP Status and IP Guide from the main menu while showing trading toggles", () => {
    const dhanLabels = buildMainMenu({ broker: "dhan", trading_enabled: false })
      .replyMarkup.inline_keyboard.flat()
      .map((b: any) => b.text);
    expect(dhanLabels).not.toContain("📡 IP Status");
    expect(dhanLabels).not.toContain("ℹ️ IP Guide");
    expect(dhanLabels).toContain("▶ Enable Trading");
    expect(dhanLabels).toContain("🔄 Actions");

    const growwLabels = buildMainMenu({ broker: "groww", trading_enabled: true })
      .replyMarkup.inline_keyboard.flat()
      .map((b: any) => b.text);
    expect(growwLabels).not.toContain("📡 IP Status");
    expect(growwLabels).not.toContain("ℹ️ IP Guide");
    expect(growwLabels).toContain("⏸ Pause Trading");
    expect(growwLabels).toContain("🔄 Actions");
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

  it("walks Dhan wizard with portal TOTP confirmation pause, regen, failed verify + retry, and activates on success", async () => {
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

    // 4. Send TOTP — pauses on Step 4 of 4 showing the 6-digit code; does NOT call ensureSession yet
    const totpCtx = createMockCtx({
      state: { user: userRow },
      message: { text: "JBSWY3DPEHPK3PXP" },
    });
    expect(await handler.handleTextInput(totpCtx)).toBe(true);
    expect(totpCtx.deleteMessage).toHaveBeenCalledTimes(1);
    expect(ensureSession).not.toHaveBeenCalled();
    expect(userService.markOnboarded).not.toHaveBeenCalled();
    const pausedState = JSON.parse(redis.store.get("onboarding:state:12345") ?? "{}");
    expect(pausedState.step).toBe("awaiting_portal_confirm");
    const portalScreenText = totpCtx.telegram.editMessageText.mock.calls.at(-1)[3];
    expect(portalScreenText).toContain("Step 4 of 4");
    expect(portalScreenText).toContain("web.dhan.co");

    // 4b. Tap New Code in same 30s window — shows valid-for toast
    const regenCtx = createMockCtx({
      state: { user: userRow },
      callbackQuery: { data: CALLBACKS.ONB_REGEN_TOTP, message: { message_id: 10 } },
    });
    await handler.handleCallback(regenCtx, CALLBACKS.ONB_REGEN_TOTP);
    expect(regenCtx.answerCbQuery).toHaveBeenCalledWith(
      expect.stringContaining("still valid"),
      undefined,
    );

    // 4c. Tap Back from Step 4 — rewinds to awaiting_dhan_totp preserving clientId & draft
    const backCtx = createMockCtx({
      state: { user: userRow },
      callbackQuery: { data: CALLBACKS.ONB_BACK_DHAN_TOTP, message: { message_id: 10 } },
    });
    await handler.handleCallback(backCtx, CALLBACKS.ONB_BACK_DHAN_TOTP);
    const rewound = JSON.parse(redis.store.get("onboarding:state:12345") ?? "{}");
    expect(rewound.step).toBe("awaiting_dhan_totp");
    expect(rewound.clientId).toBe("1100123456");

    // Re-enter TOTP and confirm
    expect(
      await handler.handleTextInput(
        createMockCtx({ state: { user: userRow }, message: { text: "JBSWY3DPEHPK3PXP" } }),
      ),
    ).toBe(true);

    // 5. Tap "I've Enabled TOTP" — first verify fails, does NOT mark onboarded, keeps draft
    const confirmCtx = createMockCtx({
      state: { user: userRow },
      callbackQuery: { data: CALLBACKS.ONB_CONFIRM_TOTP, message: { message_id: 10 } },
    });
    await handler.handleCallback(confirmCtx, CALLBACKS.ONB_CONFIRM_TOTP);
    expect(ensureSession).toHaveBeenCalledTimes(1);
    expect(userService.markOnboarded).not.toHaveBeenCalled();
    expect(redis.store.has("onboarding:state:12345")).toBe(true);

    // 6. Tap Retry — succeeds, activates user, saves token, clears draft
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

  it("checks generateTotpWithMeta, handles expired session toast, pauses Dhan /setup_totp, and skips portal pause for Groww", async () => {
    const meta = generateTotpWithMeta("JBSWY3DPEHPK3PXP", 1_700_000_010_000);
    expect(meta.code).toMatch(/^\d{6}$/);
    expect(meta.secondsRemaining).toBeGreaterThanOrEqual(1);
    expect(meta.secondsRemaining).toBeLessThanOrEqual(30);
    expect(meta.timeStep).toBe(Math.floor(1_700_000_010 / 30));

    const vault = new CredentialVault(MASTER_KEY);
    const redis = createFakeRedis();
    const userRow: any = {
      id: 9,
      telegram_chat_id: "12345",
      broker: "groww",
      status: "ONBOARDING",
      trading_enabled: false,
    };
    const userService = {
      register: vi.fn(async () => userRow),
      findById: vi.fn(async () => userRow),
      setDhanClientId: vi.fn(),
      setBroker: vi.fn(),
      setBrokerCredentials: vi.fn(),
      markOnboarded: vi.fn(),
      countActiveTrades: vi.fn(async () => 0),
    } as any;
    const ensureSession = vi.fn(async () => ({ status: "ready", token: "groww-tok" }));
    const validateSession = vi.fn(async () => true);
    const verifySession = vi.fn(async () => ({ valid: true, accountId: "7013995019" }));
    vi.spyOn(BrokerRegistry, "sessionFor").mockReturnValue({
      broker: "groww",
      sessionMode: "auto_totp",
      ensureSession,
      validateSession,
      verifySession,
    } as any);

    const handler = new OnboardingHandler(userService, vault, redis as any);

    // Expired session toast on confirm
    const expiredCtx = createMockCtx({
      state: { user: userRow },
      callbackQuery: { data: CALLBACKS.ONB_CONFIRM_TOTP, message: { message_id: 20 } },
    });
    await handler.handleCallback(expiredCtx, CALLBACKS.ONB_CONFIRM_TOTP);
    expect(expiredCtx.answerCbQuery).toHaveBeenCalledWith(expect.stringContaining("expired"), {
      show_alert: true,
    });

    // /setup_totp for Dhan pauses on awaiting_portal_confirm
    const dhanUser = { ...userRow, id: 11, broker: "dhan", dhan_client_id: "1100999999" };
    await handler.handleSetupTotp(
      createMockCtx({
        state: { user: dhanUser },
        message: { text: "/setup_totp 123456 JBSWY3DPEHPK3PXP" },
      }),
    );
    expect(ensureSession).not.toHaveBeenCalled();
    expect(JSON.parse(redis.store.get("onboarding:state:12345") ?? "{}").step).toBe(
      "awaiting_portal_confirm",
    );

    // Groww verifies immediately after TOTP secret (no portal pause)
    await handler.handleCallback(
      createMockCtx({
        state: { user: userRow },
        callbackQuery: { data: CALLBACKS.ONB_BROKER_GROWW, message: { message_id: 21 } },
      }),
      CALLBACKS.ONB_BROKER_GROWW,
    );
    await handler.handleTextInput(
      createMockCtx({ state: { user: userRow }, message: { text: "groww_api_key_12345" } }),
    );
    await handler.handleTextInput(
      createMockCtx({ state: { user: userRow }, message: { text: "JBSWY3DPEHPK3PXP" } }),
    );
    expect(ensureSession).toHaveBeenCalledTimes(1);
    expect(verifySession).toHaveBeenCalledWith("groww-tok");
    expect(userService.setBroker).toHaveBeenCalledWith(9, "groww", "7013995019");
    expect(userService.markOnboarded).toHaveBeenCalledWith(9);
    expect(redis.store.get("token:9")).toBe("groww-tok");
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

  it("generates and stores a fresh access token on /renew_token and button tap", async () => {
    const vault = new CredentialVault(MASTER_KEY);
    const redis = createFakeRedis();
    const userRow: any = {
      id: 42,
      telegram_chat_id: "12345",
      broker: "dhan",
      status: "ACTIVE",
      trading_enabled: false,
      dhan_client_id: "1100123456",
      broker_account_id: "1100123456",
      dhan_credentials_enc: Buffer.from("enc"),
      dhan_credentials_iv: Buffer.from("iv"),
    };
    const userService = {} as any;
    const expiresAt = new Date(Date.now() + 12 * 3600 * 1000);
    const ensureSession = vi
      .fn()
      .mockResolvedValueOnce({ status: "ready", token: "fresh-tok-1", expiresAt })
      .mockResolvedValueOnce({
        status: "user_action_required",
        action: "setup_totp",
        hint: "PIN is missing.",
      });
    vi.spyOn(BrokerRegistry, "sessionFor").mockReturnValue({
      broker: "dhan",
      sessionMode: "auto_totp",
      ensureSession,
      validateSession: vi.fn(async () => true),
    } as any);

    const handler = new OnboardingHandler(userService, vault, redis as any);

    // Slash command /renew_token succeeds and stores token in Redis
    const cmdCtx = createMockCtx({ state: { user: userRow } });
    await handler.handleRenewToken(cmdCtx);
    expect(ensureSession).toHaveBeenCalledTimes(1);
    expect(redis.store.get("token:42")).toBe("fresh-tok-1");
    expect(redis.set).toHaveBeenCalledWith("token:42", "fresh-tok-1", "EX", expect.any(Number));
    expect(cmdCtx.reply.mock.calls[0][0]).toContain("Fresh Dhan access token generated and saved");

    // Button callback surfaces user_action_required hint without overwriting existing token
    const cbCtx = createMockCtx({
      state: { user: userRow },
      callbackQuery: { data: CALLBACKS.BROKER_RENEW_TOKEN, message: { message_id: 15 } },
    });
    await handler.handleCallback(cbCtx, CALLBACKS.BROKER_RENEW_TOKEN);
    expect(cbCtx.editMessageText.mock.calls[0][0]).toContain("PIN is missing.");
    expect(redis.store.get("token:42")).toBe("fresh-tok-1");
  });

  it("supports Alerts-Only onboarding skipping broker setup and upgrades without losing mode until verified", async () => {
    const vault = new CredentialVault(MASTER_KEY);
    const redis = createFakeRedis();
    const userRow: any = {
      id: 55,
      telegram_chat_id: "55555",
      broker: "dhan",
      status: "ONBOARDING",
      mode: "EXECUTION",
      trading_enabled: false,
      alerts_enabled: false,
    };
    const userService = {
      register: vi.fn(async () => userRow),
      findById: vi.fn(async () => userRow),
      activateAlertsOnly: vi.fn(async () => {
        userRow.mode = "ALERTS_ONLY";
        userRow.alerts_enabled = true;
        userRow.trading_enabled = false;
        userRow.status = "ACTIVE";
      }),
      upgradeToExecution: vi.fn(async () => {
        userRow.mode = "EXECUTION";
        userRow.status = "ACTIVE";
      }),
      setDhanClientId: vi.fn(),
      setBroker: vi.fn(),
      setBrokerCredentials: vi.fn(),
      markOnboarded: vi.fn(),
      countActiveTrades: vi.fn(async () => 0),
    } as any;

    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT DISTINCT"))
          return { rows: [{ instrument_type: "cash" }, { instrument_type: "options" }] };
        if (sql.includes("FROM user_instrument_preferences"))
          return { rows: [{ instrument_type: "cash" }] };
        return { rows: [], rowCount: 1 };
      }),
    } as any;

    const handler = new OnboardingHandler(userService, vault, redis as any, pool);

    // 1. Tap Alerts Only — activates without broker creds, seeds 'cash', opens instrument picker
    const alertCtx = createMockCtx({
      chat: { id: 55555 },
      callbackQuery: { data: CALLBACKS.ONB_MODE_ALERTS, message: { message_id: 30 } },
    });
    await handler.handleCallback(alertCtx, CALLBACKS.ONB_MODE_ALERTS);
    expect(userService.activateAlertsOnly).toHaveBeenCalledWith(55);
    expect(userRow.mode).toBe("ALERTS_ONLY");
    expect(userRow.alerts_enabled).toBe(true);
    expect(userRow.trading_enabled).toBe(false);
    expect(alertCtx.editMessageText.mock.calls[0][0]).toContain("Alert Instruments");
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO user_instrument_preferences"),
      [55, ["cash"]],
    );

    // 2. Main menu renders Alerts-Only controls + Upgrade CTA
    const menuLabels = buildMainMenu(userRow)
      .replyMarkup.inline_keyboard.flat()
      .map((b: any) => b.text);
    expect(menuLabels).toContain("⏸ Pause Alerts");
    expect(menuLabels).toContain("🎯 Instruments");
    expect(menuLabels).toContain("🔗 Upgrade to Execution");

    // 3. Failed broker verification during upgrade leaves user in ALERTS_ONLY untouched
    vi.spyOn(BrokerRegistry, "sessionFor")
      .mockReturnValueOnce({
        broker: "groww",
        sessionMode: "auto_totp",
        ensureSession: vi.fn(async () => {
          throw new Error("Invalid API key");
        }),
        validateSession: vi.fn(async () => false),
      } as any)
      .mockReturnValueOnce({
        broker: "groww",
        sessionMode: "auto_totp",
        ensureSession: vi.fn(async () => ({ status: "ready", token: "tok-up" })),
        validateSession: vi.fn(async () => true),
        verifySession: vi.fn(async () => ({ valid: true, accountId: "GROWW99" })),
      } as any);

    await handler.handleCallback(
      createMockCtx({
        chat: { id: 55555 },
        state: { user: userRow },
        callbackQuery: { data: CALLBACKS.ONB_BROKER_GROWW, message: { message_id: 31 } },
      }),
      CALLBACKS.ONB_BROKER_GROWW,
    );
    await handler.handleTextInput(
      createMockCtx({
        chat: { id: 55555 },
        state: { user: userRow },
        message: { text: "groww_key_12345" },
      }),
    );
    await handler.handleTextInput(
      createMockCtx({
        chat: { id: 55555 },
        state: { user: userRow },
        message: { text: "JBSWY3DPEHPK3PXP" },
      }),
    );
    expect(userService.upgradeToExecution).not.toHaveBeenCalled();
    expect(userRow.mode).toBe("ALERTS_ONLY");
    expect(userRow.alerts_enabled).toBe(true);

    // 4. Retry succeeds -> calls upgradeToExecution (preserving alerts_enabled & preferences)
    const retryCtx = createMockCtx({
      chat: { id: 55555 },
      state: { user: userRow },
      callbackQuery: { data: CALLBACKS.ONB_RETRY_VERIFY, message: { message_id: 31 } },
    });
    await handler.handleCallback(retryCtx, CALLBACKS.ONB_RETRY_VERIFY);
    expect(userService.upgradeToExecution).toHaveBeenCalledWith(55);
    expect(userService.markOnboarded).not.toHaveBeenCalled();
    expect(userRow.mode).toBe("EXECUTION");
    expect(userRow.alerts_enabled).toBe(true);
    expect(retryCtx.telegram.editMessageText.mock.calls.at(-1)[3]).toContain(
      "alert preferences and history were preserved",
    );
  });

  it("shows mode selection first for ONB_START and /register while keeping ONB_PICK_BROKER direct", async () => {
    const vault = new CredentialVault(MASTER_KEY);
    const redis = createFakeRedis();
    const userRow: any = {
      id: 77,
      telegram_chat_id: "77777",
      broker: "dhan",
      status: "ONBOARDING",
      mode: "EXECUTION",
      trading_enabled: false,
      alerts_enabled: false,
    };
    const userService = {
      register: vi.fn(async () => userRow),
      findById: vi.fn(async () => userRow),
    } as any;
    const handler = new OnboardingHandler(userService, vault, redis as any);

    // 1. ONB_START opens mode selection (NOT broker picker)
    const startCtx = createMockCtx({
      chat: { id: 77777 },
      callbackQuery: { data: CALLBACKS.ONB_START, message: { message_id: 40 } },
    });
    await handler.handleCallback(startCtx, CALLBACKS.ONB_START);
    const [startText, startOpts] = startCtx.editMessageText.mock.calls[0];
    expect(startText).toContain("Moneycontrol Pro (MC Pro)");
    expect(startText).toContain("Alerts Only");
    const startCallbacks = startOpts.reply_markup.inline_keyboard
      .flat()
      .map((b: any) => b.callback_data);
    expect(startCallbacks).toContain(CALLBACKS.ONB_MODE_ALERTS);
    expect(startCallbacks).toContain(CALLBACKS.ONB_MODE_EXECUTION);

    // 2. /register opens mode selection first for non-ACTIVE users
    const regCtx = createMockCtx({ chat: { id: 77777 }, state: { user: userRow } });
    await handler.handleRegister(regCtx);
    const [regText, regOpts] = regCtx.reply.mock.calls[0];
    expect(regText).toContain("Alerts Only");
    expect(regOpts.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data)).toContain(
      CALLBACKS.ONB_MODE_ALERTS,
    );

    // 3. ONB_PICK_BROKER still opens broker picker directly with ← Change Mode for non-ACTIVE users
    const pickCtx = createMockCtx({
      chat: { id: 77777 },
      state: { user: userRow },
      callbackQuery: { data: CALLBACKS.ONB_PICK_BROKER, message: { message_id: 41 } },
    });
    await handler.handleCallback(pickCtx, CALLBACKS.ONB_PICK_BROKER);
    const [pickText, pickOpts] = pickCtx.editMessageText.mock.calls[0];
    expect(pickText).toContain("Broker Setup");
    expect(pickOpts.reply_markup.inline_keyboard.flat().map((b: any) => b.text)).toContain(
      "← Change Mode",
    );
  });

  it("switches EXECUTION user to ALERTS_ONLY only when paused with no open trades, keeping prefs & creds", async () => {
    const details = buildBrokerDetailsScreen({
      broker: "dhan",
      accountId: "1100123456",
      tokenValid: true,
      tokenHoursLeft: 6,
      autoRenew: true,
    });
    const detailCallbacks = details.replyMarkup.inline_keyboard
      .flat()
      .map((b: any) => b.callback_data);
    expect(detailCallbacks).toContain(CALLBACKS.BROKER_TO_ALERTS_PROMPT);
    expect(detailCallbacks).not.toContain(CALLBACKS.BROKER_RENEW_TOKEN);

    const vault = new CredentialVault(MASTER_KEY);
    const redis = createFakeRedis();
    redis.store.set("token:88", "live-token-88");

    const userRow: any = {
      id: 88,
      telegram_chat_id: "88888",
      broker: "dhan",
      status: "ACTIVE",
      mode: "EXECUTION",
      trading_enabled: true,
      alerts_enabled: false,
      dhan_credentials_enc: Buffer.from("enc"),
      dhan_credentials_iv: Buffer.from("iv"),
    };
    const userService = {
      findById: vi.fn(async () => userRow),
      countActiveTrades: vi.fn(async () => 0),
      clearBrokerCredentials: vi.fn(),
      activateAlertsOnly: vi.fn(async () => {
        userRow.mode = "ALERTS_ONLY";
        userRow.alerts_enabled = true;
        userRow.trading_enabled = false;
      }),
    } as any;
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("SELECT instrument_type, enabled")) {
          // Existing preference: user previously enabled options only
          return { rows: [{ instrument_type: "options", enabled: true }] };
        }
        if (sql.includes("SELECT DISTINCT")) {
          return { rows: [{ instrument_type: "cash" }, { instrument_type: "options" }] };
        }
        if (sql.includes("enabled = TRUE")) {
          return { rows: [{ instrument_type: "options" }] };
        }
        return { rows: [], rowCount: 0 };
      }),
    } as any;

    const handler = new OnboardingHandler(userService, vault, redis as any, pool);

    // 1. Blocked while trading_enabled = true
    const blockedCtx = createMockCtx({
      chat: { id: 88888 },
      state: { user: userRow },
      callbackQuery: { data: CALLBACKS.BROKER_TO_ALERTS_PROMPT, message: { message_id: 50 } },
    });
    await handler.handleCallback(blockedCtx, CALLBACKS.BROKER_TO_ALERTS_PROMPT);
    expect(blockedCtx.editMessageText.mock.calls[0][0]).toContain("Can't Switch to Alerts Only");

    // 2. Paused, but 1 open trade blocks confirm (race safety)
    userRow.trading_enabled = false;
    userService.countActiveTrades.mockResolvedValueOnce(1);
    const openTradeCtx = createMockCtx({
      chat: { id: 88888 },
      state: { user: userRow },
      callbackQuery: { data: CALLBACKS.BROKER_TO_ALERTS_CONFIRM, message: { message_id: 50 } },
    });
    await handler.handleCallback(openTradeCtx, CALLBACKS.BROKER_TO_ALERTS_CONFIRM);
    expect(userService.activateAlertsOnly).not.toHaveBeenCalled();
    expect(openTradeCtx.editMessageText.mock.calls[0][0]).toContain("1 open trade(s)");

    // 3. Paused + 0 open trades -> confirm succeeds, clears Redis token, keeps DB creds & existing prefs
    userService.countActiveTrades.mockResolvedValueOnce(0);
    const confirmCtx = createMockCtx({
      chat: { id: 88888 },
      state: { user: userRow },
      callbackQuery: { data: CALLBACKS.BROKER_TO_ALERTS_CONFIRM, message: { message_id: 50 } },
    });
    await handler.handleCallback(confirmCtx, CALLBACKS.BROKER_TO_ALERTS_CONFIRM);
    expect(userService.activateAlertsOnly).toHaveBeenCalledWith(88);
    expect(userService.clearBrokerCredentials).not.toHaveBeenCalled();
    expect(redis.store.has("token:88")).toBe(false);
    expect(userRow.mode).toBe("ALERTS_ONLY");
    expect(userRow.alerts_enabled).toBe(true);
    // Did not overwrite existing preference rows with default cash
    expect(
      pool.query.mock.calls.some(([sql]: [string]) =>
        sql.includes("INSERT INTO user_instrument_preferences"),
      ),
    ).toBe(false);
    expect(confirmCtx.editMessageText.mock.calls[0][0]).toContain("Switched to <b>Alerts Only</b>");
  });
});

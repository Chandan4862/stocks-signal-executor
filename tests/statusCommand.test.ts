import { describe, expect, it, vi, beforeEach } from "vitest";
import { TradingHandler } from "../src/telegram/handlers/tradingHandler";
import { BrokerRegistry } from "../src/modules/broker/brokerRegistry";
import { CredentialVault } from "../src/modules/auth/credentialVault";

const MASTER_KEY = "0123456789abcdef0123456789abcdef";

function createFakeRedis(token: string | null = "tok-123", ttl = 7200) {
  return {
    get: vi.fn(async () => token),
    ttl: vi.fn(async () => ttl),
    del: vi.fn(async () => 1),
  } as any;
}

function createUserRepo(activeTrades = 1, capital = 2500) {
  return {
    countActiveTradesForUser: vi.fn(async () => activeTrades),
    getDeployedCapitalForUser: vi.fn(async () => capital),
  } as any;
}

function createCtx(user: Record<string, any>) {
  return {
    state: { user },
    reply: vi.fn(async () => ({ message_id: 1 })),
    editMessageText: vi.fn(async () => true),
  } as any;
}

describe("TradingHandler /status live verification", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("calls session.validateSession for Dhan and shows Connected when valid", async () => {
    const validateSession = vi.fn(async () => true);
    vi.spyOn(BrokerRegistry, "sessionFor").mockReturnValue({
      broker: "dhan",
      sessionMode: "auto_totp",
      ensureSession: vi.fn(),
      validateSession,
    } as any);

    const redis = createFakeRedis("dhan-tok", 7200);
    const handler = new TradingHandler(
      createUserRepo(2, 4000),
      redis,
      new Map(),
      {} as any,
      {} as any,
      new CredentialVault(MASTER_KEY),
    );
    const ctx = createCtx({
      id: 1,
      broker: "dhan",
      mode: "EXECUTION",
      trading_enabled: true,
      dhan_credentials_enc: Buffer.from("enc"),
    });

    await handler.handleStatus(ctx);

    expect(validateSession).toHaveBeenCalledWith("dhan-tok");
    expect(redis.del).not.toHaveBeenCalled();
    const [text] = ctx.reply.mock.calls[0];
    expect(text).toContain("✅ Connected (auto-renew · 2h left)");
    expect(text).toContain("Open Trades: 2");
  });

  it("calls session.verifySession for Groww when available", async () => {
    const verifySession = vi.fn(async () => ({ valid: true, accountId: "7013995019" }));
    const validateSession = vi.fn(async () => false);
    vi.spyOn(BrokerRegistry, "sessionFor").mockReturnValue({
      broker: "groww",
      sessionMode: "auto_totp",
      ensureSession: vi.fn(),
      verifySession,
      validateSession,
    } as any);

    const redis = createFakeRedis("groww-tok", 3600);
    const handler = new TradingHandler(
      createUserRepo(0, 0),
      redis,
      new Map(),
      {} as any,
      {} as any,
      new CredentialVault(MASTER_KEY),
    );
    const ctx = createCtx({
      id: 2,
      broker: "groww",
      mode: "EXECUTION",
      trading_enabled: false,
      dhan_credentials_enc: null,
    });

    await handler.handleStatus(ctx);

    expect(verifySession).toHaveBeenCalledWith("groww-tok");
    expect(validateSession).not.toHaveBeenCalled();
    const [text] = ctx.reply.mock.calls[0];
    expect(text).toContain("✅ Connected (1h left)");
  });

  it("shows Verification failed and does not delete Redis token when live check returns false", async () => {
    const validateSession = vi.fn(async () => false);
    vi.spyOn(BrokerRegistry, "sessionFor").mockReturnValue({
      broker: "dhan",
      sessionMode: "auto_totp",
      ensureSession: vi.fn(),
      validateSession,
    } as any);

    const redis = createFakeRedis("dhan-tok", 7200);
    const handler = new TradingHandler(
      createUserRepo(),
      redis,
      new Map(),
      {} as any,
      {} as any,
      new CredentialVault(MASTER_KEY),
    );
    const ctx = createCtx({
      id: 1,
      broker: "dhan",
      mode: "EXECUTION",
      trading_enabled: true,
      dhan_credentials_enc: Buffer.from("enc"),
    });

    await handler.handleStatus(ctx);

    expect(validateSession).toHaveBeenCalledWith("dhan-tok");
    expect(redis.del).not.toHaveBeenCalled();
    const [text] = ctx.reply.mock.calls[0];
    expect(text).toContain("⚠️ Verification failed (try /renew_token)");
  });

  it("falls back to BrokerRegistry.forUser().validateSession() when vault is absent", async () => {
    const validateSession = vi.fn(async () => true);
    const forUser = vi.spyOn(BrokerRegistry, "forUser").mockReturnValue({
      validateSession,
    } as any);

    const redis = createFakeRedis("dhan-tok", 3600);
    const handler = new TradingHandler(createUserRepo(), redis, new Map(), {} as any, {} as any);
    const ctx = createCtx({
      id: 1,
      broker: "dhan",
      mode: "EXECUTION",
      trading_enabled: true,
      dhan_credentials_enc: null,
    });

    await handler.handleStatus(ctx);

    expect(forUser).toHaveBeenCalledTimes(1);
    expect(validateSession).toHaveBeenCalledTimes(1);
    const [text] = ctx.reply.mock.calls[0];
    expect(text).toContain("✅ Connected (1h left)");
  });

  it("skips broker API call when no token exists in Redis", async () => {
    const sessionFor = vi.spyOn(BrokerRegistry, "sessionFor");
    const redis = createFakeRedis(null, 0);
    const handler = new TradingHandler(
      createUserRepo(),
      redis,
      new Map(),
      {} as any,
      {} as any,
      new CredentialVault(MASTER_KEY),
    );
    const ctx = createCtx({
      id: 1,
      broker: "dhan",
      mode: "EXECUTION",
      trading_enabled: false,
      dhan_credentials_enc: Buffer.from("enc"),
    });

    await handler.handleStatus(ctx);

    expect(sessionFor).not.toHaveBeenCalled();
    const [text] = ctx.reply.mock.calls[0];
    expect(text).toContain("⚠️ Reconnecting soon");
  });
});

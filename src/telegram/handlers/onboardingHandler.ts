/*
  OnboardingHandler: Telegram command handlers for user registration and broker setup.

  Flow: /start → /register → /setup_broker <broker> → broker-specific credentials → /enable
*/

import type Redis from "ioredis";
import type { UserContext } from "../middleware/userResolver";
import type { UserService } from "../../modules/user/userService";
import type { CredentialVault, BrokerCredentials } from "../../modules/auth/credentialVault";
import { BrokerRegistry } from "../../modules/broker/brokerRegistry";
import { mintAndStoreSessionToken } from "../../modules/broker/sessionToken";
import { logWarn } from "../../services/logger";

export class OnboardingHandler {
  constructor(
    private userService: UserService,
    private vault: CredentialVault,
    private redis?: Redis,
  ) {}

  /** /start — Welcome message */
  async handleStart(ctx: UserContext): Promise<void> {
    const user = ctx.state.user;

    if (user && user.status === "ACTIVE") {
      await ctx.reply(
        `👋 Welcome back, ${user.display_name || user.telegram_username || "trader"}!\n\n` +
          `Status: ${user.trading_enabled ? "🟢 Trading ENABLED" : "🔴 Trading DISABLED"}\n` +
          `Broker: ${user.broker || "dhan"}\n\n` +
          `Commands:\n` +
          `/status — Check token & trades\n` +
          `/enable — Start auto-trading\n` +
          `/disable — Pause trading\n` +
          `/switch_broker — Change broker after disabling trading\n` +
          `/config — View/update settings`,
      );
      return;
    }

    await ctx.reply(
      `👋 Welcome to the Auto-Trading Bot!\n\n` +
        `I'll help you set up automated stock trading on NSE.\n\n` +
        `To get started, send /register`,
    );
  }

  /** /register — Create user account */
  async handleRegister(ctx: UserContext): Promise<void> {
    const chatId = String(ctx.chat?.id);
    const from = ctx.from;

    let user = ctx.state.user;
    if (user) {
      if (user.status === "ACTIVE") {
        await ctx.reply("✅ You're already registered and set up!");
        return;
      }
      if (user.status === "ONBOARDING") {
        await this.promptBrokerSetup(ctx);
        return;
      }
    }

    user = await this.userService.register({
      telegramChatId: chatId,
      telegramUsername: from?.username,
      displayName: from?.first_name
        ? `${from.first_name}${from.last_name ? " " + from.last_name : ""}`
        : undefined,
    });

    ctx.state.user = user;
    await this.promptBrokerSetup(ctx);
  }

  /** /setup_broker <broker> [account] */
  async handleSetupBroker(ctx: UserContext): Promise<void> {
    const user = ctx.state.user;
    if (!user) return;

    const text = (ctx.message as any)?.text ?? "";
    const parts = text.split(/\s+/).filter(Boolean);
    const first = (parts[1] || "").toLowerCase();
    const second = parts[2];

    // Backward compatible: /setup_broker <dhan_client_id>
    if (first && !BrokerRegistry.isRegistered(first) && first.length >= 5) {
      await this.userService.setDhanClientId(user.id, parts[1]);
      await ctx.reply(
        `✅ Dhan Client ID saved: ${parts[1]}\n\n` +
          `Step 2/3: Setup auth method:\n\n` +
          `Send your TOTP secret for automatic token generation.\n` +
          `/setup_totp <pin> <totp_secret>\n\n`,
      );
      return;
    }

    if (!first || !BrokerRegistry.isRegistered(first)) {
      await ctx.reply(
        "❌ Choose a supported broker.\n\n" +
          `Supported: ${BrokerRegistry.registeredBrokers().join(", ")}\n\n` +
          "Usage:\n" +
          "/setup_broker dhan <client_id>\n" +
          "/setup_broker groww",
      );
      return;
    }

    if (first === "dhan") {
      if (!second || second.length < 5) {
        await ctx.reply(
          "❌ Invalid client ID.\n\n" +
            "Usage: /setup_broker dhan <your_dhan_client_id>\n" +
            "Example: /setup_broker dhan 1100123456",
        );
        return;
      }
      await this.userService.setDhanClientId(user.id, second);
      await ctx.reply(
        `✅ Dhan Client ID saved: ${second}\n\n` +
          `Send your TOTP secret for automatic token generation.\n` +
          `/setup_totp <pin> <totp_secret>`,
      );
      return;
    }

    if (first === "groww") {
      await this.userService.setBroker(user.id, "groww", second ?? null);
      await ctx.reply(
        `✅ Broker set to Groww.\n\n` +
          `Create a TOTP token on Groww Cloud API Keys, then send:\n` +
          `/setup_totp <groww_totp_api_key> <totp_secret>\n\n` +
          `Also whitelist this server's static IP at https://groww.in/trade-api/api-keys`,
      );
    }
  }

  /** /setup_totp — broker-specific credential capture */
  async handleSetupTotp(ctx: UserContext): Promise<void> {
    const user = ctx.state.user;
    if (!user) return;

    const broker = BrokerRegistry.resolveBrokerCode(user);
    const text = (ctx.message as any)?.text ?? "";
    const parts = text.split(/\s+/);

    try {
      await ctx.deleteMessage();
    } catch {
      // May fail if bot doesn't have delete permissions
    }

    if (broker === "groww") {
      if (parts.length < 3) {
        await ctx.reply(
          "❌ Usage: /setup_totp <groww_totp_api_key> <totp_secret>\n\n" +
            "Your message was deleted for security.",
        );
        return;
      }
      const credentials: BrokerCredentials = {
        broker: "groww",
        apiKey: parts[1],
        totpSecret: parts[2],
      };
      await this.userService.setBrokerCredentials(user.id, credentials);
      await this.userService.markOnboarded(user.id);
      await this.mintSessionToken(user.id);
      await ctx.reply(
        `✅ Groww TOTP credentials saved and encrypted!\n` +
          `⚠️ Your message was deleted for security.\n\n` +
          `Trading is currently OFF.\n` +
          `Whitelist this server IP on Groww, then send /enable.`,
      );
      return;
    }

    if (parts.length < 3) {
      await ctx.reply(
        "❌ Usage: /setup_totp <pin> <totp_secret>\n\n" +
          "Your PIN is the login PIN for Dhan.\n" +
          "Your TOTP secret is the base32 string from your authenticator setup.",
      );
      return;
    }

    const credentials: BrokerCredentials = {
      broker: "dhan",
      pin: parts[1],
      totpSecret: parts[2],
    };
    await this.userService.setBrokerCredentials(user.id, credentials);
    await this.userService.markOnboarded(user.id);
    await this.mintSessionToken(user.id);

    await ctx.reply(
      `✅ TOTP credentials saved and encrypted!\n` +
        `⚠️ Your message was deleted for security.\n\n` +
        `Step 3/3: You're all set! 🎉\n\n` +
        `Trading is currently OFF.\n` +
        `Send /enable to start auto-trading.\n\n` +
        `Useful commands:\n` +
        `/enable — Start trading\n` +
        `/disable — Pause trading\n` +
        `/status — Check token & trades\n` +
        `/config — View/edit settings`,
    );
  }

  /** /switch_broker <broker> — only when trading is off and no open trades */
  async handleSwitchBroker(ctx: UserContext): Promise<void> {
    const user = ctx.state.user;
    if (!user) return;

    const text = (ctx.message as any)?.text ?? "";
    const broker = (text.split(/\s+/)[1] || "").toLowerCase();

    if (!BrokerRegistry.isRegistered(broker)) {
      await ctx.reply(`❌ Usage: /switch_broker <${BrokerRegistry.registeredBrokers().join("|")}>`);
      return;
    }

    if (user.trading_enabled) {
      await ctx.reply("❌ Disable trading first with /disable, then switch broker.");
      return;
    }

    const active = await this.userService.countActiveTrades(user.id);
    if (active > 0) {
      await ctx.reply(
        `❌ You still have ${active} open trade(s). Close or cancel them before switching broker.`,
      );
      return;
    }

    await this.userService.clearBrokerCredentials(user.id);
    if (this.redis) {
      await this.redis.del(`token:${user.id}`);
    }

    await ctx.reply(
      `✅ Broker credentials cleared.\n` +
        `Send /setup_broker ${broker}${broker === "dhan" ? " <client_id>" : ""} to continue.`,
    );
  }

  private async mintSessionToken(userId: number): Promise<void> {
    if (!this.redis) return;
    const fresh = await this.userService.findById(userId);
    if (!fresh) return;
    try {
      await mintAndStoreSessionToken(fresh, this.vault, this.redis);
    } catch (err: any) {
      logWarn(`Failed to mint broker token after setup for user ${userId}: ${err?.message}`);
    }
  }

  private async promptBrokerSetup(ctx: UserContext): Promise<void> {
    await ctx.reply(
      `📋 Step 1/3: Choose your broker\n\n` +
        `Supported: ${BrokerRegistry.registeredBrokers().join(", ")}\n\n` +
        `Dhan: /setup_broker dhan <client_id>\n` +
        `Groww: /setup_broker groww`,
    );
  }
}

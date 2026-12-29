/*
  OnboardingHandler: Interactive menu-based broker setup, onboarding, and
  connection management (with backward-compatible slash commands).

  Flow:
    /start
      → Welcome Menu → Setup Broker → Dhan | Groww | Kite (Coming Soon)
      → Single-field credential prompts (auto-deleted + encrypted in Redis draft)
      → Live session verification (ensureSession + validateSession)
      → Connected & Ready confirmation
*/

import type Redis from "ioredis";
import type { Pool } from "pg";
import type { UserContext } from "../middleware/userResolver";
import type { UserService } from "../../modules/user/userService";
import type { UserRow } from "../../modules/user/userRepository";
import type { CredentialVault, BrokerCredentials } from "../../modules/auth/credentialVault";
import { BrokerRegistry } from "../../modules/broker/brokerRegistry";
import { generateTotpWithMeta } from "../../modules/auth/totp";
import { InstrumentPreferenceService } from "../../services/instrumentPreferenceService";
import { logWarn } from "../../services/logger";
import { OnboardingSessionStore, type OnboardingSession } from "../onboardingSession";
import {
  CALLBACKS,
  buildBrokerDetailsScreen,
  buildBrokerPickerMenu,
  buildConnectedScreen,
  buildConnectionErrorScreen,
  buildDhanClientIdPrompt,
  buildDhanPinPrompt,
  buildDhanPortalTotpVerifyScreen,
  buildDhanTotpPrompt,
  buildGrowwApiKeyPrompt,
  buildGrowwTotpPrompt,
  buildHowItWorksScreen,
  buildInstrumentPickerMenu,
  buildMainMenu,
  buildSwitchBlockedScreen,
  buildSwitchConfirmScreen,
  buildSwitchToAlertsBlockedScreen,
  buildSwitchToAlertsConfirmScreen,
  buildUpgradeToExecutionMarkup,
  buildVerifyingScreen,
  buildWelcomeMenu,
  type RenderedScreen,
} from "../ui/menus";
import { escapeHtml, formatBrokerName, friendlyErrorMessage } from "../ui/messageFormatter";

const TOKEN_TTL = 86400;

function tokenTtlSeconds(expiresAt?: Date): number {
  if (!expiresAt) return TOKEN_TTL;
  const seconds = Math.floor((expiresAt.getTime() - Date.now()) / 1000);
  return seconds > 60 ? seconds : TOKEN_TTL;
}

function normalizeTotpSecret(raw: string): string {
  return raw.replace(/\s+/g, "").toUpperCase();
}

function isValidBase32(secret: string): boolean {
  return secret.length >= 8 && /^[A-Z2-7]+=*$/.test(secret);
}

export class OnboardingHandler {
  private sessions: OnboardingSessionStore;

  constructor(
    private userService: UserService,
    private vault: CredentialVault,
    private redis?: Redis,
    private pool?: Pool,
  ) {
    this.sessions = new OnboardingSessionStore(redis, vault);
  }

  /* ------------------------------------------------------------------ */
  /*  Entry commands                                                     */
  /* ------------------------------------------------------------------ */

  /** /start — Show Main Menu or Welcome Menu */
  async handleStart(ctx: UserContext): Promise<void> {
    const chatId = this.getChatId(ctx);
    if (chatId) await this.sessions.clear(chatId);

    const user = ctx.state.user;
    if (user && user.status === "ACTIVE") {
      await this.sendScreen(ctx, buildMainMenu(user));
      return;
    }

    await this.sendScreen(ctx, buildWelcomeMenu({ greetingName: this.getGreetingName(ctx) }));
  }

  /** /register — Create user account and show mode selection first */
  async handleRegister(ctx: UserContext): Promise<void> {
    const user = await this.ensureRegistered(ctx);
    if (!user) return;

    if (user.status === "ACTIVE") {
      await this.sendScreen(ctx, buildMainMenu(user));
      return;
    }

    await this.sendScreen(ctx, buildWelcomeMenu({ greetingName: this.getGreetingName(ctx) }));
  }

  /* ------------------------------------------------------------------ */
  /*  Inline button callback router                                      */
  /* ------------------------------------------------------------------ */

  /** Handles menu:*, onb:*, and brk:* inline button callbacks. */
  async handleCallback(ctx: UserContext, data: string): Promise<void> {
    const chatId = this.getChatId(ctx);
    if (!chatId) return;

    // Navigation & Welcome
    if (data === CALLBACKS.MAIN_MENU) {
      await this.safeAnswer(ctx);
      await this.sessions.clear(chatId);
      const user = ctx.state.user;
      const screen =
        user && user.status === "ACTIVE"
          ? buildMainMenu(user)
          : buildWelcomeMenu({ greetingName: this.getGreetingName(ctx) });
      await this.editOrSendScreen(ctx, screen);
      return;
    }

    if (data === CALLBACKS.HOW_IT_WORKS) {
      await this.safeAnswer(ctx);
      await this.editOrSendScreen(ctx, buildHowItWorksScreen());
      return;
    }

    // Onboarding mode choice: Trade Execution vs Alerts Only
    if (data === CALLBACKS.ONB_MODE_EXECUTION) {
      await this.safeAnswer(ctx);
      const user = await this.ensureRegistered(ctx);
      if (!user) return;
      await this.sessions.clear(chatId);
      await this.editOrSendScreen(
        ctx,
        buildBrokerPickerMenu({ canGoBack: true, backLabel: "← Change Mode" }),
      );
      return;
    }

    if (data === CALLBACKS.ONB_MODE_ALERTS) {
      await this.safeAnswer(ctx, "Alerts Only enabled!");
      const user = await this.ensureRegistered(ctx);
      if (!user) return;
      await this.sessions.clear(chatId);
      await this.userService.activateAlertsOnly(user.id);
      const refreshed = (await this.userService.findById(user.id)) ?? {
        ...user,
        mode: "ALERTS_ONLY" as const,
        alerts_enabled: true,
        trading_enabled: false,
        status: "ACTIVE" as const,
      };
      ctx.state.user = refreshed;

      if (this.pool) {
        const prefService = new InstrumentPreferenceService(this.pool);
        await prefService.seedDefaults(user.id, ["cash"]);
        const types = await prefService.getAvailableInstrumentTypes();
        const enabledSet = await prefService.getUserEnabledInstruments(user.id);
        await this.editOrSendScreen(
          ctx,
          buildInstrumentPickerMenu({ types, enabledSet, isOnboarding: true }),
        );
        return;
      }

      await this.editOrSendScreen(ctx, buildMainMenu(refreshed));
      return;
    }

    // Onboarding start — always prompt mode selection first
    if (data === CALLBACKS.ONB_START) {
      await this.safeAnswer(ctx);
      await this.sessions.clear(chatId);
      const user = ctx.state.user;
      if (user && user.status === "ACTIVE") {
        await this.editOrSendScreen(ctx, buildMainMenu(user));
        return;
      }
      await this.editOrSendScreen(
        ctx,
        buildWelcomeMenu({ greetingName: this.getGreetingName(ctx) }),
      );
      return;
    }

    // Explicit broker picker (used by Upgrade to Execution and Back buttons)
    if (data === CALLBACKS.ONB_PICK_BROKER) {
      await this.safeAnswer(ctx);
      const user = await this.ensureRegistered(ctx);
      if (!user) return;
      await this.sessions.clear(chatId);
      await this.editOrSendScreen(
        ctx,
        buildBrokerPickerMenu({
          canGoBack: true,
          backLabel: user.status === "ACTIVE" ? "← Back" : "← Change Mode",
        }),
      );
      return;
    }

    if (data === CALLBACKS.ONB_BROKER_KITE) {
      await this.safeAnswer(ctx, "🚧 Kite integration is coming soon!", true);
      return;
    }

    if (data === CALLBACKS.ONB_BROKER_DHAN || data === CALLBACKS.ONB_BROKER_GROWW) {
      await this.safeAnswer(ctx);
      const user = await this.ensureRegistered(ctx);
      if (!user) return;
      const broker = data === CALLBACKS.ONB_BROKER_DHAN ? "dhan" : "groww";
      await this.startBrokerWizard(ctx, chatId, user, broker, user.status === "ACTIVE");
      return;
    }

    if (data === CALLBACKS.ONB_BACK_CLIENT_ID) {
      await this.safeAnswer(ctx);
      const session = await this.sessions.get(chatId);
      if (!session) {
        await this.editOrSendScreen(ctx, buildBrokerPickerMenu({ canGoBack: true }));
        return;
      }
      session.step = "awaiting_dhan_client_id";
      session.lastError = undefined;
      await this.sessions.set(chatId, session);
      await this.editOrSendScreen(ctx, buildDhanClientIdPrompt());
      return;
    }

    if (data === CALLBACKS.ONB_BACK_PIN) {
      await this.safeAnswer(ctx);
      const session = await this.sessions.get(chatId);
      if (!session || !session.clientId) {
        await this.editOrSendScreen(ctx, buildBrokerPickerMenu({ canGoBack: true }));
        return;
      }
      session.step = "awaiting_dhan_pin";
      session.lastError = undefined;
      await this.sessions.set(chatId, session);
      await this.editOrSendScreen(ctx, buildDhanPinPrompt(session.clientId));
      return;
    }

    if (data === CALLBACKS.ONB_BACK_DHAN_TOTP) {
      await this.safeAnswer(ctx);
      const session = await this.sessions.get(chatId);
      if (!session) {
        await this.editOrSendScreen(ctx, buildBrokerPickerMenu({ canGoBack: true }));
        return;
      }
      session.step = "awaiting_dhan_totp";
      session.lastError = undefined;
      session.lastTotpTimeStep = undefined;
      await this.sessions.set(chatId, session);
      await this.editOrSendScreen(ctx, buildDhanTotpPrompt());
      return;
    }

    if (data === CALLBACKS.ONB_REGEN_TOTP) {
      const session = await this.sessions.get(chatId);
      if (!session) {
        await this.safeAnswer(
          ctx,
          "Setup session expired (5 min limit). Please start again.",
          true,
        );
        await this.editOrSendScreen(ctx, buildBrokerPickerMenu({ canGoBack: true }));
        return;
      }
      const user = ctx.state.user ?? (await this.userService.findById(session.userId));
      if (!user) return;
      const creds = await this.sessions.decryptDraftCredentials(user.id, session);
      if (!creds.totpSecret) {
        await this.safeAnswer(ctx);
        session.step = "awaiting_dhan_totp";
        await this.sessions.set(chatId, session);
        await this.editOrSendScreen(ctx, buildDhanTotpPrompt("Please re-enter your TOTP secret."));
        return;
      }

      const meta = generateTotpWithMeta(creds.totpSecret);
      const sameWindow =
        session.step === "awaiting_portal_confirm" && session.lastTotpTimeStep === meta.timeStep;
      session.step = "awaiting_portal_confirm";
      session.lastTotpTimeStep = meta.timeStep;
      session.lastError = undefined;
      await this.sessions.set(chatId, session);

      if (sameWindow) {
        await this.safeAnswer(
          ctx,
          `Code still valid for ${meta.secondsRemaining}s — tap again after it rotates.`,
        );
      } else {
        await this.safeAnswer(ctx, "Fresh code generated.");
      }
      await this.editOrSendScreen(
        ctx,
        buildDhanPortalTotpVerifyScreen({
          code: meta.code,
          secondsRemaining: meta.secondsRemaining,
        }),
      );
      return;
    }

    if (data === CALLBACKS.ONB_CONFIRM_TOTP) {
      const session = await this.sessions.get(chatId);
      if (!session) {
        await this.safeAnswer(
          ctx,
          "Setup session expired (5 min limit). Please start again.",
          true,
        );
        await this.editOrSendScreen(ctx, buildBrokerPickerMenu({ canGoBack: true }));
        return;
      }
      await this.safeAnswer(ctx, "Verifying with Dhan…");
      const user = ctx.state.user ?? (await this.userService.findById(session.userId));
      if (!user) return;
      const creds = await this.sessions.decryptDraftCredentials(user.id, session);
      await this.verifyAndActivate(ctx, chatId, user, session, creds);
      return;
    }

    if (data === CALLBACKS.ONB_BACK_GROWW_KEY) {
      await this.safeAnswer(ctx);
      const session = await this.sessions.get(chatId);
      if (!session) {
        await this.editOrSendScreen(ctx, buildBrokerPickerMenu({ canGoBack: true }));
        return;
      }
      session.step = "awaiting_groww_api_key";
      session.lastError = undefined;
      await this.sessions.set(chatId, session);
      await this.editOrSendScreen(ctx, buildGrowwApiKeyPrompt());
      return;
    }

    if (data === CALLBACKS.ONB_RETRY_VERIFY) {
      const session = await this.sessions.get(chatId);
      if (!session) {
        await this.safeAnswer(
          ctx,
          "Setup session expired (5 min limit). Please start again.",
          true,
        );
        await this.editOrSendScreen(ctx, buildBrokerPickerMenu({ canGoBack: true }));
        return;
      }
      await this.safeAnswer(ctx, "Retrying verification…");
      const user = ctx.state.user ?? (await this.userService.findById(session.userId));
      if (!user) return;
      const creds = await this.sessions.decryptDraftCredentials(user.id, session);
      await this.verifyAndActivate(ctx, chatId, user, session, creds);
      return;
    }

    if (data === CALLBACKS.ONB_CANCEL) {
      await this.safeAnswer(ctx, "Setup cancelled.");
      await this.sessions.clear(chatId);
      const user = ctx.state.user;
      const screen = user && user.status === "ACTIVE" ? buildMainMenu(user) : buildWelcomeMenu();
      await this.editOrSendScreen(ctx, screen);
      return;
    }

    // Broker management (active user)
    if (data === CALLBACKS.BROKER_INFO) {
      await this.safeAnswer(ctx);
      const user = ctx.state.user;
      if (!user) return;
      await this.renderBrokerDetails(ctx, user);
      return;
    }

    if (data === CALLBACKS.BROKER_CHECK) {
      await this.safeAnswer(ctx, "Checking connection…");
      const user = ctx.state.user;
      if (!user) return;
      await this.handleCheckConnection(ctx, user);
      return;
    }

    if (data === CALLBACKS.BROKER_RENEW_TOKEN) {
      await this.safeAnswer(ctx, "Generating new access token…");
      const user = ctx.state.user;
      if (!user) return;
      await this.renewAndStoreToken(ctx, user, true);
      return;
    }

    if (data === CALLBACKS.BROKER_RECONNECT) {
      await this.safeAnswer(ctx);
      const user = ctx.state.user;
      if (!user) return;
      const broker = BrokerRegistry.resolveBrokerCode(user) as "dhan" | "groww";
      await this.startBrokerWizard(ctx, chatId, user, broker, true);
      return;
    }

    if (data === CALLBACKS.BROKER_SWITCH_PROMPT) {
      await this.safeAnswer(ctx);
      const user = ctx.state.user;
      if (!user) return;
      const activeTrades = await this.userService.countActiveTrades(user.id);
      if (user.trading_enabled || activeTrades > 0) {
        await this.editOrSendScreen(
          ctx,
          buildSwitchBlockedScreen({ tradingEnabled: user.trading_enabled, activeTrades }),
        );
        return;
      }
      await this.editOrSendScreen(ctx, buildSwitchConfirmScreen(user.broker || "dhan"));
      return;
    }

    if (data === CALLBACKS.BROKER_SWITCH_CONFIRM) {
      const user = ctx.state.user;
      if (!user) return;
      const activeTrades = await this.userService.countActiveTrades(user.id);
      if (user.trading_enabled || activeTrades > 0) {
        await this.safeAnswer(ctx);
        await this.editOrSendScreen(
          ctx,
          buildSwitchBlockedScreen({ tradingEnabled: user.trading_enabled, activeTrades }),
        );
        return;
      }

      await this.userService.clearBrokerCredentials(user.id);
      if (this.redis) await this.redis.del(`token:${user.id}`);
      await this.sessions.clear(chatId);
      const updated = await this.userService.findById(user.id);
      if (updated) ctx.state.user = updated;

      await this.safeAnswer(ctx, "Credentials cleared.");
      await this.editOrSendScreen(ctx, buildBrokerPickerMenu({ canGoBack: false }));
      return;
    }

    if (data === CALLBACKS.BROKER_TO_ALERTS_PROMPT) {
      await this.safeAnswer(ctx);
      const user = ctx.state.user;
      if (!user) return;
      if (user.mode === "ALERTS_ONLY") {
        await this.editOrSendScreen(ctx, buildMainMenu(user));
        return;
      }
      const activeTrades = await this.userService.countActiveTrades(user.id);
      if (user.trading_enabled || activeTrades > 0) {
        await this.editOrSendScreen(
          ctx,
          buildSwitchToAlertsBlockedScreen({
            tradingEnabled: user.trading_enabled,
            activeTrades,
          }),
        );
        return;
      }
      await this.editOrSendScreen(ctx, buildSwitchToAlertsConfirmScreen(user.broker || "dhan"));
      return;
    }

    if (data === CALLBACKS.BROKER_TO_ALERTS_CONFIRM) {
      const user = ctx.state.user;
      if (!user) return;
      if (user.mode === "ALERTS_ONLY") {
        await this.safeAnswer(ctx);
        await this.editOrSendScreen(ctx, buildMainMenu(user));
        return;
      }
      const activeTrades = await this.userService.countActiveTrades(user.id);
      if (user.trading_enabled || activeTrades > 0) {
        await this.safeAnswer(ctx);
        await this.editOrSendScreen(
          ctx,
          buildSwitchToAlertsBlockedScreen({
            tradingEnabled: user.trading_enabled,
            activeTrades,
          }),
        );
        return;
      }

      await this.userService.activateAlertsOnly(user.id);
      if (this.redis) await this.redis.del(`token:${user.id}`);
      await this.sessions.clear(chatId);
      const updated = (await this.userService.findById(user.id)) ?? {
        ...user,
        mode: "ALERTS_ONLY" as const,
        alerts_enabled: true,
        trading_enabled: false,
        status: "ACTIVE" as const,
      };
      ctx.state.user = updated;

      await this.safeAnswer(ctx, "Switched to Alerts Only.");

      if (this.pool) {
        const prefService = new InstrumentPreferenceService(this.pool);
        const existingPrefs = await prefService.getUserPreferenceRows(user.id);
        if (existingPrefs.size === 0) {
          await prefService.seedDefaults(user.id, ["cash"]);
        }
        const types = await prefService.getAvailableInstrumentTypes();
        const enabledSet = await prefService.getUserEnabledInstruments(user.id);
        await this.editOrSendScreen(
          ctx,
          buildInstrumentPickerMenu({
            types,
            enabledSet,
            isOnboarding: true,
            notice: "✅ Switched to <b>Alerts Only</b> mode.",
          }),
        );
        return;
      }

      await this.editOrSendScreen(ctx, buildMainMenu(updated));
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Multi-step text input handler                                      */
  /* ------------------------------------------------------------------ */

  /**
   * Processes plain-text replies when a user is in an active onboarding step.
   * Returns true if the message was consumed by the wizard.
   */
  async handleTextInput(ctx: UserContext): Promise<boolean> {
    const chatId = this.getChatId(ctx);
    if (!chatId) return false;

    const text = ((ctx.message as any)?.text ?? "").trim();
    if (!text || text.startsWith("/")) return false;

    const session = await this.sessions.get(chatId);
    if (!session) return false;

    const user = ctx.state.user ?? (await this.userService.findById(session.userId));
    if (!user) {
      await this.sessions.clear(chatId);
      return false;
    }

    switch (session.step) {
      case "awaiting_dhan_client_id": {
        if (text.length < 5 || /\s/.test(text)) {
          await this.updatePrompt(
            ctx,
            chatId,
            session,
            buildDhanClientIdPrompt(
              "Please enter a valid Dhan Client ID (at least 5 characters, no spaces).",
            ),
          );
          return true;
        }
        session.clientId = text;
        session.step = "awaiting_dhan_pin";
        session.lastError = undefined;
        await this.sessions.set(chatId, session);
        await this.updatePrompt(ctx, chatId, session, buildDhanPinPrompt(text));
        return true;
      }

      case "awaiting_dhan_pin": {
        const deleted = await this.safeDeleteMessage(ctx);
        if (!/^\d{4,10}$/.test(text)) {
          const hint = deleted
            ? "PIN must be 4–10 digits. Please try again."
            : "PIN must be 4–10 digits. Please delete your message manually and try again.";
          await this.updatePrompt(
            ctx,
            chatId,
            session,
            buildDhanPinPrompt(session.clientId || "", hint),
          );
          return true;
        }
        const nextSession = await this.sessions.mergeDraftCredentials(user.id, session, {
          pin: text,
        });
        nextSession.step = "awaiting_dhan_totp";
        nextSession.lastError = undefined;
        await this.sessions.set(chatId, nextSession);
        await this.updatePrompt(ctx, chatId, nextSession, buildDhanTotpPrompt());
        return true;
      }

      case "awaiting_dhan_totp": {
        await this.safeDeleteMessage(ctx);
        const secret = normalizeTotpSecret(text);
        if (!isValidBase32(secret)) {
          await this.updatePrompt(
            ctx,
            chatId,
            session,
            buildDhanTotpPrompt(
              "That doesn't look like a valid Base32 TOTP secret. Please try again.",
            ),
          );
          return true;
        }
        const nextSession = await this.sessions.mergeDraftCredentials(user.id, session, {
          totpSecret: secret,
        });
        await this.showDhanPortalTotpStep(ctx, chatId, nextSession, secret);
        return true;
      }

      case "awaiting_groww_api_key": {
        await this.safeDeleteMessage(ctx);
        if (text.length < 8 || /\s/.test(text)) {
          await this.updatePrompt(
            ctx,
            chatId,
            session,
            buildGrowwApiKeyPrompt("Please enter a valid Groww TOTP API Key (no spaces)."),
          );
          return true;
        }
        const nextSession = await this.sessions.mergeDraftCredentials(user.id, session, {
          apiKey: text,
        });
        nextSession.step = "awaiting_groww_totp";
        nextSession.lastError = undefined;
        await this.sessions.set(chatId, nextSession);
        await this.updatePrompt(ctx, chatId, nextSession, buildGrowwTotpPrompt());
        return true;
      }

      case "awaiting_groww_totp": {
        await this.safeDeleteMessage(ctx);
        const secret = normalizeTotpSecret(text);
        if (!isValidBase32(secret)) {
          await this.updatePrompt(
            ctx,
            chatId,
            session,
            buildGrowwTotpPrompt(
              "That doesn't look like a valid Base32 TOTP secret. Please try again.",
            ),
          );
          return true;
        }
        const nextSession = await this.sessions.mergeDraftCredentials(user.id, session, {
          totpSecret: secret,
        });
        const creds = await this.sessions.decryptDraftCredentials(user.id, nextSession);
        await this.verifyAndActivate(ctx, chatId, user, nextSession, creds);
        return true;
      }

      default:
        return false;
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Backward-compatible slash commands                                 */
  /* ------------------------------------------------------------------ */

  /** /setup_broker [broker] [account] */
  async handleSetupBroker(ctx: UserContext): Promise<void> {
    const user = await this.ensureRegistered(ctx);
    if (!user) return;
    const chatId = this.getChatId(ctx);
    if (!chatId) return;

    const text = (ctx.message as any)?.text ?? "";
    const parts = text.split(/\s+/).filter(Boolean);
    const first = (parts[1] || "").toLowerCase();
    const second = parts[2];

    // No args → launch interactive menu
    if (!first) {
      await this.sendScreen(ctx, buildBrokerPickerMenu({ canGoBack: user.status === "ACTIVE" }));
      return;
    }

    if (first === "kite") {
      await ctx.reply("🚧 <b>Kite</b> integration is coming soon. Please choose Dhan or Groww.", {
        parse_mode: "HTML",
        reply_markup: buildBrokerPickerMenu({ canGoBack: user.status === "ACTIVE" }).replyMarkup,
      });
      return;
    }

    // Backward compatible: /setup_broker <dhan_client_id>
    if (!BrokerRegistry.isRegistered(first) && first.length >= 5) {
      await this.userService.setDhanClientId(user.id, parts[1]);
      const session: OnboardingSession = {
        broker: "dhan",
        step: "awaiting_dhan_pin",
        userId: user.id,
        clientId: parts[1],
      };
      const sent = await this.sendScreen(ctx, buildDhanPinPrompt(parts[1]));
      if (sent) {
        session.promptMessageId = sent.message_id;
        await this.sessions.set(chatId, session);
      }
      return;
    }

    if (!BrokerRegistry.isRegistered(first)) {
      await this.sendScreen(ctx, buildBrokerPickerMenu({ canGoBack: user.status === "ACTIVE" }));
      return;
    }

    if (first === "dhan") {
      if (!second || second.length < 5) {
        await this.startBrokerWizard(ctx, chatId, user, "dhan", user.status === "ACTIVE");
        return;
      }
      await this.userService.setDhanClientId(user.id, second);
      const session: OnboardingSession = {
        broker: "dhan",
        step: "awaiting_dhan_pin",
        userId: user.id,
        clientId: second,
      };
      const sent = await this.sendScreen(ctx, buildDhanPinPrompt(second));
      if (sent) {
        session.promptMessageId = sent.message_id;
        await this.sessions.set(chatId, session);
      }
      return;
    }

    if (first === "groww") {
      await this.userService.setBroker(user.id, "groww", second ?? null);
      await this.startBrokerWizard(ctx, chatId, user, "groww", user.status === "ACTIVE");
    }
  }

  /** /setup_totp — direct credential capture + live verification */
  async handleSetupTotp(ctx: UserContext): Promise<void> {
    const user = ctx.state.user;
    if (!user) return;
    const chatId = this.getChatId(ctx);
    if (!chatId) return;

    const broker = BrokerRegistry.resolveBrokerCode(user) as "dhan" | "groww";
    const text = (ctx.message as any)?.text ?? "";
    const parts = text.split(/\s+/);

    await this.safeDeleteMessage(ctx);

    if (parts.length < 3) {
      const prompt =
        broker === "groww"
          ? buildGrowwApiKeyPrompt(
              "Usage: /setup_totp <api_key> <totp_secret> — or send your API key below.",
            )
          : buildDhanPinPrompt(
              user.dhan_client_id || user.broker_account_id || "",
              "Usage: /setup_totp <pin> <totp_secret> — or send your PIN below.",
            );
      await this.sendScreen(ctx, prompt);
      return;
    }

    const totpSecret = normalizeTotpSecret(parts[2]);
    if (!isValidBase32(totpSecret)) {
      const errScreen = buildConnectionErrorScreen(
        broker,
        "That doesn't look like a valid Base32 TOTP secret.",
      );
      await this.sendScreen(ctx, errScreen);
      return;
    }

    const creds: BrokerCredentials =
      broker === "groww"
        ? { broker: "groww", apiKey: parts[1], totpSecret }
        : { broker: "dhan", pin: parts[1], totpSecret };

    const session: OnboardingSession = {
      broker,
      step: broker === "dhan" ? "awaiting_portal_confirm" : "verifying",
      userId: user.id,
      clientId:
        broker === "dhan"
          ? (user.dhan_client_id ?? user.broker_account_id ?? undefined)
          : undefined,
      isReconnect: user.status === "ACTIVE",
    };
    const draftSession = await this.sessions.mergeDraftCredentials(user.id, session, creds);

    if (broker === "dhan") {
      await this.showDhanPortalTotpStep(ctx, chatId, draftSession, totpSecret);
      return;
    }

    await this.sessions.set(chatId, draftSession);
    await this.verifyAndActivate(ctx, chatId, user, draftSession, creds);
  }

  /** /switch_broker — guarded interactive switch */
  async handleSwitchBroker(ctx: UserContext): Promise<void> {
    const user = ctx.state.user;
    if (!user) return;

    if (user.mode === "ALERTS_ONLY") {
      await ctx.reply(
        `ℹ️ You're currently in <b>Alerts Only</b> mode with no broker connected.\n` +
          `Tap below to connect a broker and upgrade to Trade Execution.`,
        {
          parse_mode: "HTML",
          reply_markup: buildUpgradeToExecutionMarkup(),
        },
      );
      return;
    }

    const activeTrades = await this.userService.countActiveTrades(user.id);
    if (user.trading_enabled || activeTrades > 0) {
      await this.sendScreen(
        ctx,
        buildSwitchBlockedScreen({ tradingEnabled: user.trading_enabled, activeTrades }),
      );
      return;
    }

    await this.sendScreen(ctx, buildSwitchConfirmScreen(user.broker || "dhan"));
  }

  /* ------------------------------------------------------------------ */
  /*  Internal helpers                                                   */
  /* ------------------------------------------------------------------ */

  private async ensureRegistered(ctx: UserContext): Promise<UserRow | null> {
    if (ctx.state.user) return ctx.state.user;
    const chatId = this.getChatId(ctx);
    if (!chatId) return null;
    const from = ctx.from;

    const user = await this.userService.register({
      telegramChatId: chatId,
      telegramUsername: from?.username,
      displayName: from?.first_name
        ? `${from.first_name}${from.last_name ? " " + from.last_name : ""}`
        : undefined,
    });
    ctx.state.user = user;
    return user;
  }

  private async startBrokerWizard(
    ctx: UserContext,
    chatId: string,
    user: UserRow,
    broker: "dhan" | "groww",
    isReconnect: boolean,
  ): Promise<void> {
    const session: OnboardingSession = {
      broker,
      step: broker === "dhan" ? "awaiting_dhan_client_id" : "awaiting_groww_api_key",
      userId: user.id,
      isReconnect,
    };

    const screen = broker === "dhan" ? buildDhanClientIdPrompt() : buildGrowwApiKeyPrompt();
    const msgId = await this.editOrSendScreen(ctx, screen);
    if (msgId) session.promptMessageId = msgId;
    await this.sessions.set(chatId, session);
  }

  private async showDhanPortalTotpStep(
    ctx: UserContext,
    chatId: string,
    session: OnboardingSession,
    totpSecret: string,
  ): Promise<void> {
    const meta = generateTotpWithMeta(totpSecret);
    session.step = "awaiting_portal_confirm";
    session.lastTotpTimeStep = meta.timeStep;
    session.lastError = undefined;
    await this.sessions.set(chatId, session);
    await this.updatePrompt(
      ctx,
      chatId,
      session,
      buildDhanPortalTotpVerifyScreen({
        code: meta.code,
        secondsRemaining: meta.secondsRemaining,
      }),
    );
  }

  private async verifyAndActivate(
    ctx: UserContext,
    chatId: string,
    user: UserRow,
    session: OnboardingSession,
    creds: BrokerCredentials,
  ): Promise<void> {
    session.step = "verifying";
    await this.sessions.set(chatId, session);
    await this.updatePrompt(ctx, chatId, session, buildVerifyingScreen(session.broker));

    try {
      const { enc, iv } = await this.vault.encrypt(user.id, creds);
      const brokerSession = BrokerRegistry.sessionFor({ broker: session.broker }, this.vault);

      const candidateUser: UserRow = {
        ...user,
        broker: session.broker,
        dhan_client_id:
          session.broker === "dhan"
            ? (session.clientId ?? user.dhan_client_id)
            : user.dhan_client_id,
        broker_account_id:
          session.broker === "dhan"
            ? (session.clientId ?? user.broker_account_id)
            : user.broker_account_id,
        dhan_credentials_enc: enc,
        dhan_credentials_iv: iv,
      };

      const ensureResult = await brokerSession.ensureSession(candidateUser);
      if (ensureResult.status !== "ready") {
        throw new Error(ensureResult.hint || "Credentials could not be verified.");
      }

      const verification = brokerSession.verifySession
        ? await brokerSession.verifySession(ensureResult.token)
        : { valid: await brokerSession.validateSession(ensureResult.token) };
      if (!verification.valid) {
        throw new Error("Invalid credentials or unauthorized session.");
      }

      // Persist only after live verification succeeds
      const isUpgrade = user.status === "ACTIVE" && user.mode === "ALERTS_ONLY";
      if (session.broker === "dhan" && session.clientId) {
        await this.userService.setDhanClientId(user.id, session.clientId);
      } else {
        await this.userService.setBroker(user.id, session.broker, verification.accountId ?? null);
      }
      await this.userService.setBrokerCredentials(user.id, creds);
      if (isUpgrade) {
        await this.userService.upgradeToExecution(user.id);
      } else {
        await this.userService.markOnboarded(user.id);
      }

      if (this.redis) {
        await this.redis.set(
          `token:${user.id}`,
          ensureResult.token,
          "EX",
          tokenTtlSeconds(ensureResult.expiresAt),
        );
      }

      const refreshed = await this.userService.findById(user.id);
      if (refreshed) ctx.state.user = refreshed;

      await this.sessions.clear(chatId);

      const brokerNote =
        session.broker === "groww"
          ? `ℹ️ Remember to whitelist this server's static IP on Groww API Keys.`
          : `📡 IP whitelist will be checked when you enable trading.`;
      const note = isUpgrade
        ? `${brokerNote}\n🔔 Your alert preferences and history were preserved.`
        : brokerNote;

      await this.updatePrompt(ctx, chatId, session, buildConnectedScreen(session.broker, note));
    } catch (err: any) {
      logWarn(
        `Broker verification failed for user ${user.id} (${session.broker}): ${err?.message ?? "unknown"}`,
      );
      const reason = friendlyErrorMessage(
        err?.response?.data?.errorMessage || err?.response?.data?.message || err?.message,
        "Please double-check your credentials and try again.",
      );
      session.step = "error";
      session.lastError = reason;
      await this.sessions.set(chatId, session);
      await this.updatePrompt(
        ctx,
        chatId,
        session,
        buildConnectionErrorScreen(session.broker, reason),
      );
    }
  }

  private async renderBrokerDetails(ctx: UserContext, user: UserRow): Promise<void> {
    const broker = user.broker || "dhan";
    const token = this.redis ? await this.redis.get(`token:${user.id}`) : null;
    const ttl = token && this.redis ? await this.redis.ttl(`token:${user.id}`) : 0;

    await this.editOrSendScreen(
      ctx,
      buildBrokerDetailsScreen({
        broker,
        accountId: user.broker_account_id ?? user.dhan_client_id,
        tokenValid: Boolean(token),
        tokenHoursLeft: token && ttl > 0 ? Math.max(1, Math.round(ttl / 3600)) : undefined,
        autoRenew: Boolean(user.dhan_credentials_enc),
      }),
    );
  }

  async handleRenewToken(ctx: UserContext): Promise<void> {
    const user = ctx.state.user;
    if (!user) {
      await this.sendScreen(ctx, buildWelcomeMenu());
      return;
    }
    if (user.mode === "ALERTS_ONLY") {
      await ctx.reply(
        `ℹ️ You're currently in <b>Alerts Only</b> mode — no broker token is needed.\n` +
          `Upgrade anytime to connect a broker.`,
        {
          parse_mode: "HTML",
          reply_markup: buildUpgradeToExecutionMarkup(),
        },
      );
      return;
    }
    await this.renewAndStoreToken(ctx, user, false);
  }

  private async renewAndStoreToken(ctx: UserContext, user: UserRow, edit: boolean): Promise<void> {
    const broker = BrokerRegistry.resolveBrokerCode(user);
    const brokerName = escapeHtml(formatBrokerName(broker));

    let note: string;
    if (!this.redis) {
      note = "⚠️ Token storage is temporarily unavailable. Please try again shortly.";
    } else {
      try {
        const brokerSession = BrokerRegistry.sessionFor(user, this.vault);
        const result = await brokerSession.ensureSession(user);
        if (result.status !== "ready") {
          note = `⚠️ ${escapeHtml(result.hint)}`;
        } else {
          const ttl = tokenTtlSeconds(result.expiresAt);
          await this.redis.set(`token:${user.id}`, result.token, "EX", ttl);
          if (!user.broker_account_id && brokerSession.verifySession) {
            const verification = await brokerSession.verifySession(result.token);
            if (verification.valid && verification.accountId) {
              await this.userService.setBroker(user.id, broker, verification.accountId);
              user.broker_account_id = verification.accountId;
            }
          }
          const hoursLeft = Math.max(1, Math.round(ttl / 3600));
          note = `✅ Fresh ${brokerName} access token generated and saved (~${hoursLeft}h).`;
        }
      } catch (err: any) {
        logWarn(`Manual token renewal failed for user ${user.id} (${broker}): ${err?.message}`);
        note = `❌ Could not generate ${brokerName} token: ${escapeHtml(friendlyErrorMessage(err))}`;
      }
    }

    const latestToken = this.redis ? await this.redis.get(`token:${user.id}`) : null;
    const ttl = latestToken && this.redis ? await this.redis.ttl(`token:${user.id}`) : 0;

    const details = buildBrokerDetailsScreen({
      broker,
      accountId: user.broker_account_id ?? user.dhan_client_id,
      tokenValid: Boolean(latestToken),
      tokenHoursLeft: latestToken && ttl > 0 ? Math.max(1, Math.round(ttl / 3600)) : undefined,
      autoRenew: Boolean(user.dhan_credentials_enc),
    });
    details.text = `${details.text}\n\n${note}`;

    if (edit) {
      await this.editOrSendScreen(ctx, details);
    } else {
      await this.sendScreen(ctx, details);
    }
  }

  private async handleCheckConnection(ctx: UserContext, user: UserRow): Promise<void> {
    const broker = BrokerRegistry.resolveBrokerCode(user);
    const brokerName = escapeHtml(formatBrokerName(broker));
    const token = this.redis ? await this.redis.get(`token:${user.id}`) : null;

    if (!token) {
      if (user.dhan_credentials_enc && user.dhan_credentials_iv && this.redis) {
        try {
          const brokerSession = BrokerRegistry.sessionFor(user, this.vault);
          const result = await brokerSession.ensureSession(user);
          if (result.status === "ready") {
            await this.redis.set(
              `token:${user.id}`,
              result.token,
              "EX",
              tokenTtlSeconds(result.expiresAt),
            );
          }
        } catch {
          // Falls through to details view showing disconnected state
        }
      }
    } else {
      try {
        const brokerSession = BrokerRegistry.sessionFor(user, this.vault);
        const verification = brokerSession.verifySession
          ? await brokerSession.verifySession(token)
          : { valid: await brokerSession.validateSession(token) };
        if (!verification.valid && this.redis) {
          await this.redis.del(`token:${user.id}`);
        } else if (verification.valid && verification.accountId && !user.broker_account_id) {
          await this.userService.setBroker(user.id, broker, verification.accountId);
          user.broker_account_id = verification.accountId;
        }
      } catch {
        // Ignore transient network errors during manual check
      }
    }

    const latestToken = this.redis ? await this.redis.get(`token:${user.id}`) : null;
    const ttl = latestToken && this.redis ? await this.redis.ttl(`token:${user.id}`) : 0;

    const note = latestToken
      ? `✅ ${brokerName} connection looks healthy.`
      : `⚠️ Could not verify ${brokerName} session. Tap <b>Update Creds</b> to reconnect.`;

    const details = buildBrokerDetailsScreen({
      broker,
      accountId: user.broker_account_id ?? user.dhan_client_id,
      tokenValid: Boolean(latestToken),
      tokenHoursLeft: latestToken && ttl > 0 ? Math.max(1, Math.round(ttl / 3600)) : undefined,
      autoRenew: Boolean(user.dhan_credentials_enc),
    });
    details.text = `${details.text}\n\n${note}`;
    await this.editOrSendScreen(ctx, details);
  }

  private async sendScreen(ctx: UserContext, screen: RenderedScreen): Promise<any> {
    return ctx.reply(screen.text, {
      parse_mode: screen.parseMode,
      reply_markup: screen.replyMarkup,
    });
  }

  private async editOrSendScreen(
    ctx: UserContext,
    screen: RenderedScreen,
  ): Promise<number | undefined> {
    const cbMsgId = (ctx.callbackQuery as any)?.message?.message_id as number | undefined;
    if (cbMsgId) {
      try {
        await ctx.editMessageText(screen.text, {
          parse_mode: screen.parseMode,
          reply_markup: screen.replyMarkup,
        });
        return cbMsgId;
      } catch {
        // Message unchanged or can't be edited — fall back to sending new message
      }
    }
    const sent = await this.sendScreen(ctx, screen);
    return sent?.message_id;
  }

  private async updatePrompt(
    ctx: UserContext,
    chatId: string,
    session: OnboardingSession,
    screen: RenderedScreen,
  ): Promise<void> {
    if (session.promptMessageId) {
      try {
        await ctx.telegram.editMessageText(
          chatId,
          session.promptMessageId,
          undefined,
          screen.text,
          {
            parse_mode: screen.parseMode,
            reply_markup: screen.replyMarkup,
          },
        );
        return;
      } catch {
        // Fallback if message was deleted or too old to edit
      }
    }
    const sent = await this.sendScreen(ctx, screen);
    if (sent?.message_id) {
      session.promptMessageId = sent.message_id;
      await this.sessions.set(chatId, session);
    }
  }

  private async safeDeleteMessage(ctx: UserContext): Promise<boolean> {
    try {
      await ctx.deleteMessage();
      return true;
    } catch {
      return false;
    }
  }

  private async safeAnswer(ctx: UserContext, text?: string, showAlert = false): Promise<void> {
    try {
      if (ctx.callbackQuery) {
        await ctx.answerCbQuery(text, showAlert ? { show_alert: true } : undefined);
      }
    } catch {
      // Ignore expired callback queries
    }
  }

  private getGreetingName(ctx: UserContext): string | undefined {
    const name = ctx.from?.first_name || ctx.from?.username;
    return name ? String(name) : undefined;
  }

  private getChatId(ctx: UserContext): string | null {
    const id = ctx.chat?.id;
    return id != null ? String(id) : null;
  }
}

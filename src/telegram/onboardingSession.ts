/**
 * OnboardingSessionStore: Short-lived Redis-backed state for the interactive
 * Telegram broker onboarding wizard.
 *
 * Security:
 *   - Sessions auto-expire after 5 minutes (EX 300).
 *   - Sensitive draft fields (PIN, API key, TOTP secret) are encrypted with
 *     CredentialVault before touching Redis and deleted on completion/cancel.
 */

import type Redis from "ioredis";
import type { CredentialVault, BrokerCredentials } from "../modules/auth/credentialVault";

export type OnboardingStep =
  | "awaiting_dhan_client_id"
  | "awaiting_dhan_pin"
  | "awaiting_dhan_totp"
  | "awaiting_portal_confirm"
  | "awaiting_groww_api_key"
  | "awaiting_groww_totp"
  | "verifying"
  | "error";

export interface OnboardingSession {
  broker: "dhan" | "groww";
  step: OnboardingStep;
  userId: number;
  clientId?: string;
  /** Base64-encoded AES-256-GCM ciphertext of partial BrokerCredentials */
  draftEnc?: string;
  /** Base64-encoded IV for draftEnc */
  draftIv?: string;
  /** Message ID of the active wizard prompt so we can edit it in place */
  promptMessageId?: number;
  /** True if the user entered the wizard from an ACTIVE account (reconnect/update) */
  isReconnect?: boolean;
  /** Last TOTP 30s time step displayed on the Dhan portal confirmation screen */
  lastTotpTimeStep?: number;
  /** Last friendly error shown on retry screen */
  lastError?: string;
}

const SESSION_TTL_SECONDS = 300; // 5 minutes
const KEY_PREFIX = "onboarding:state:";

export class OnboardingSessionStore {
  constructor(
    private redis: Redis | undefined,
    private vault: CredentialVault,
  ) {}

  private key(chatId: string): string {
    return `${KEY_PREFIX}${chatId}`;
  }

  async get(chatId: string): Promise<OnboardingSession | null> {
    if (!this.redis) return null;
    const raw = await this.redis.get(this.key(chatId));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as OnboardingSession;
    } catch {
      await this.clear(chatId);
      return null;
    }
  }

  async set(chatId: string, session: OnboardingSession): Promise<void> {
    if (!this.redis) return;
    await this.redis.set(this.key(chatId), JSON.stringify(session), "EX", SESSION_TTL_SECONDS);
  }

  async clear(chatId: string): Promise<void> {
    if (!this.redis) return;
    await this.redis.del(this.key(chatId));
  }

  async hasActiveTextStep(chatId: string): Promise<boolean> {
    const session = await this.get(chatId);
    if (!session) return false;
    return (
      session.step === "awaiting_dhan_client_id" ||
      session.step === "awaiting_dhan_pin" ||
      session.step === "awaiting_dhan_totp" ||
      session.step === "awaiting_groww_api_key" ||
      session.step === "awaiting_groww_totp"
    );
  }

  async mergeDraftCredentials(
    userId: number,
    session: OnboardingSession,
    patch: Partial<BrokerCredentials>,
  ): Promise<OnboardingSession> {
    const existing = await this.decryptDraftCredentials(userId, session);
    const merged: BrokerCredentials = { ...existing, ...patch, broker: session.broker };
    const { enc, iv } = await this.vault.encrypt(userId, merged);
    return {
      ...session,
      draftEnc: enc.toString("base64"),
      draftIv: iv.toString("base64"),
    };
  }

  async decryptDraftCredentials(
    userId: number,
    session: OnboardingSession,
  ): Promise<BrokerCredentials> {
    if (!session.draftEnc || !session.draftIv) return { broker: session.broker };
    const enc = Buffer.from(session.draftEnc, "base64");
    const iv = Buffer.from(session.draftIv, "base64");
    return this.vault.decrypt(userId, enc, iv);
  }
}

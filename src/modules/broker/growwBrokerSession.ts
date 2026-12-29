import axios from "axios";
import type { CredentialVault } from "../auth/credentialVault";
import { generateTotpCode } from "../auth/totp";
import type { BrokerSession, SessionEnsureResult, SessionVerifyResult } from "./brokerPort";
import { loggedApiCall } from "./brokerResponseLogger";

export class GrowwBrokerSession implements BrokerSession {
  readonly broker = "groww";
  readonly sessionMode = "auto_totp";

  constructor(private vault: CredentialVault) {}

  async ensureSession(user: {
    id: number;
    dhan_credentials_enc?: Buffer | null;
    dhan_credentials_iv?: Buffer | null;
  }): Promise<SessionEnsureResult> {
    if (!user.dhan_credentials_enc || !user.dhan_credentials_iv) {
      return {
        status: "user_action_required",
        action: "setup_totp",
        hint: "Open Broker Setup from /start to enter your Groww API key and TOTP secret.",
      };
    }

    const creds = await this.vault.decrypt(
      user.id,
      user.dhan_credentials_enc,
      user.dhan_credentials_iv,
    );
    if (!creds.apiKey || !creds.totpSecret) {
      return {
        status: "user_action_required",
        action: "setup_totp",
        hint: "Groww API key or TOTP secret is missing. Open Broker Setup from /start to update them.",
      };
    }

    const totp = generateTotpCode(creds.totpSecret);
    const baseURL = process.env.GROWW_API_BASE_URL || "https://api.groww.in";
    const { data } = await loggedApiCall("groww", "POST", "/v1/token/api/access", () =>
      axios.post(
        `${baseURL}/v1/token/api/access`,
        { key_type: "totp", totp },
        {
          headers: {
            Authorization: `Bearer ${creds.apiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
            "X-API-VERSION": "1.0",
          },
          timeout: 15_000,
        },
      ),
    );

    const token = data?.token ?? data?.payload?.token;
    if (!token) {
      throw new Error("Groww access token response missing token");
    }

    const expiry = data?.expiry ?? data?.payload?.expiry;
    return {
      status: "ready",
      token,
      expiresAt: expiry ? new Date(expiry) : undefined,
    };
  }

  async verifySession(token: string): Promise<SessionVerifyResult> {
    try {
      const baseURL = process.env.GROWW_API_BASE_URL || "https://api.groww.in";
      const { data } = await loggedApiCall("groww", "GET", "/v1/user/detail", () =>
        axios.get(`${baseURL}/v1/user/detail`, {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "X-API-VERSION": "1.0",
          },
          timeout: 10_000,
        }),
      );
      const payload = data?.payload ?? data;
      const rawAccountId = payload?.ucc || payload?.vendor_user_id;
      const accountId =
        typeof rawAccountId === "string" && rawAccountId.trim() ? rawAccountId.trim() : undefined;
      return { valid: true, accountId };
    } catch {
      return { valid: false };
    }
  }

  async validateSession(token: string): Promise<boolean> {
    return (await this.verifySession(token)).valid;
  }
}

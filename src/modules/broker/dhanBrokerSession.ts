import axios from "axios";
import type { CredentialVault } from "../auth/credentialVault";
import { generateTotpCode } from "../auth/totp";
import type { BrokerSession, SessionEnsureResult } from "./brokerPort";
import { loggedApiCall } from "./brokerResponseLogger";

const DHAN_API_BASE = process.env.DHAN_API_BASE_URL
  ? `${process.env.DHAN_API_BASE_URL}/v2`
  : "https://api.dhan.co/v2";
const DHAN_AUTH_BASE = process.env.DHAN_AUTH_BASE_URL || "https://auth.dhan.co";

export class DhanBrokerSession implements BrokerSession {
  readonly broker = "dhan";
  readonly sessionMode = "auto_totp";

  constructor(private vault: CredentialVault) {}

  async ensureSession(user: {
    id: number;
    dhan_client_id?: string | null;
    broker_account_id?: string | null;
    dhan_credentials_enc?: Buffer | null;
    dhan_credentials_iv?: Buffer | null;
  }): Promise<SessionEnsureResult> {
    const clientId = user.dhan_client_id || user.broker_account_id;
    if (!clientId) {
      return {
        status: "user_action_required",
        action: "setup_broker",
        hint: "Open Broker Setup from /start to connect your Dhan account.",
      };
    }
    if (!user.dhan_credentials_enc || !user.dhan_credentials_iv) {
      return {
        status: "user_action_required",
        action: "setup_totp",
        hint: "Open Broker Setup from /start to enter your Dhan PIN and TOTP secret.",
      };
    }

    const creds = await this.vault.decrypt(
      user.id,
      user.dhan_credentials_enc,
      user.dhan_credentials_iv,
    );
    if (!creds.totpSecret || !creds.pin) {
      return {
        status: "user_action_required",
        action: "setup_totp",
        hint: "Dhan PIN or TOTP secret is missing. Open Broker Setup from /start to update them.",
      };
    }

    const totp = generateTotpCode(creds.totpSecret);
    const { data } = await loggedApiCall("dhan", "POST", "/app/generateAccessToken", () =>
      axios.post(`${DHAN_AUTH_BASE}/app/generateAccessToken`, null, {
        params: { dhanClientId: clientId, pin: creds.pin, totp },
        timeout: 15_000,
      }),
    );

    if (!data?.accessToken) {
      throw new Error("generateAccessToken response missing accessToken");
    }

    return {
      status: "ready",
      token: data.accessToken,
      expiresAt: data.expiryTime ? new Date(data.expiryTime) : undefined,
    };
  }

  async validateSession(token: string): Promise<boolean> {
    try {
      await loggedApiCall("dhan", "GET", "/profile", () =>
        axios.get(`${DHAN_API_BASE}/profile`, {
          headers: { "access-token": token },
          timeout: 10_000,
        }),
      );
      return true;
    } catch {
      return false;
    }
  }

  async renewSession(
    token: string,
    user: { id: number; dhan_client_id?: string | null },
  ): Promise<SessionEnsureResult> {
    const clientId = user.dhan_client_id;
    if (!clientId) {
      return {
        status: "user_action_required",
        action: "setup_broker",
        hint: "Open Broker Setup from /start to connect your Dhan account.",
      };
    }

    const { data } = await loggedApiCall("dhan", "GET", "/RenewToken", () =>
      axios.get(`${DHAN_API_BASE}/RenewToken`, {
        headers: { "access-token": token, dhanClientId: clientId },
        timeout: 10_000,
      }),
    );

    if (!data?.accessToken) {
      throw new Error("RenewToken response missing accessToken");
    }

    return {
      status: "ready",
      token: data.accessToken,
      expiresAt: data.expiryTime ? new Date(data.expiryTime) : undefined,
    };
  }
}

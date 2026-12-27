import type { Pool } from "pg";
import type { AppConfig } from "../../config/schema";
import { AuditLogService } from "../../services/auditLogService";
import { InstrumentLookupService } from "../../services/instrumentLookupService";
import type { CredentialVault } from "../auth/credentialVault";
import type { UserRow } from "../user/userRepository";
import type { BrokerPort, BrokerSession } from "./brokerPort";
import { createDhanAdapter } from "./dhanBrokerAdapter";
import { DhanBrokerSession } from "./dhanBrokerSession";
import { createGrowwAdapter } from "./growwBrokerAdapter";
import { GrowwBrokerSession } from "./growwBrokerSession";

const REGISTERED_BROKERS = ["dhan", "groww"] as const;

export class BrokerRegistry {
  static registeredBrokers(): string[] {
    return [...REGISTERED_BROKERS];
  }

  static isRegistered(broker: string | null | undefined): boolean {
    return REGISTERED_BROKERS.includes(String(broker ?? "").toLowerCase() as any);
  }

  static resolveBrokerCode(user: Pick<UserRow, "broker"> | { broker?: string | null }): string {
    const code = String(user.broker || "dhan").toLowerCase();
    if (!this.isRegistered(code)) {
      throw new Error(`Unsupported broker: ${code}`);
    }
    return code;
  }

  static forUser(opts: {
    user: UserRow;
    token: string;
    audit: AuditLogService;
    cfg: AppConfig;
    pool: Pool;
  }): BrokerPort {
    const broker = this.resolveBrokerCode(opts.user);
    let port: BrokerPort;

    if (broker === "groww") {
      port = createGrowwAdapter(opts.audit);
    } else {
      const clientId = opts.user.dhan_client_id || opts.user.broker_account_id || "";
      port = createDhanAdapter({
        cfg: opts.cfg,
        audit: opts.audit,
        instrumentLookup: new InstrumentLookupService(opts.pool),
        clientId,
      });
    }

    port.setToken(opts.token);
    return port;
  }

  static sessionFor(user: Pick<UserRow, "broker"> | { broker?: string | null }, vault: CredentialVault): BrokerSession {
    const broker = this.resolveBrokerCode(user);
    if (broker === "groww") return new GrowwBrokerSession(vault);
    return new DhanBrokerSession(vault);
  }

  static isReady(user: UserRow): { ok: boolean; reason?: string } {
    const broker = this.resolveBrokerCode(user);
    if (broker === "dhan" && !(user.dhan_client_id || user.broker_account_id)) {
      return { ok: false, reason: "No Dhan client ID configured" };
    }
    if (broker === "groww" && !user.dhan_credentials_enc) {
      return { ok: false, reason: "No Groww credentials configured" };
    }
    return { ok: true };
  }
}

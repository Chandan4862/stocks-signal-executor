/*
  UserRepository: Database queries for user management.
  All queries are scoped — no cross-tenant data leakage.
*/

import type { Pool } from "pg";

export type UserMode = "EXECUTION" | "ALERTS_ONLY";

export interface UserRow {
  id: number;
  telegram_chat_id: string;
  telegram_username: string | null;
  display_name: string | null;
  dhan_client_id: string | null;
  dhan_credentials_enc: Buffer | null;
  dhan_credentials_iv: Buffer | null;
  broker: string;
  broker_account_id: string | null;
  status: "ONBOARDING" | "ACTIVE" | "PAUSED" | "SUSPENDED";
  mode: UserMode;
  trading_enabled: boolean;
  alerts_enabled: boolean;
  onboarded_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export class UserRepository {
  constructor(private pool: Pool) {}

  async findById(id: number): Promise<UserRow | null> {
    const { rows } = await this.pool.query("SELECT * FROM users WHERE id = $1", [id]);
    return rows[0] ?? null;
  }

  async findByTelegramChatId(chatId: string): Promise<UserRow | null> {
    const { rows } = await this.pool.query("SELECT * FROM users WHERE telegram_chat_id = $1", [
      chatId,
    ]);
    return rows[0] ?? null;
  }

  async getActiveUsers(): Promise<UserRow[]> {
    const { rows } = await this.pool.query(
      "SELECT * FROM users WHERE status = 'ACTIVE' AND trading_enabled = TRUE",
    );
    return rows;
  }

  async getAlertEligibleUsers(): Promise<UserRow[]> {
    const { rows } = await this.pool.query(
      "SELECT * FROM users WHERE status = 'ACTIVE' AND alerts_enabled = TRUE ORDER BY id",
    );
    return rows;
  }

  async findByIdentifier(identifier: string): Promise<UserRow | null> {
    const trimmed = identifier.trim();
    if (!trimmed) return null;

    if (trimmed.startsWith("@")) {
      const username = trimmed.slice(1);
      const { rows } = await this.pool.query(
        "SELECT * FROM users WHERE LOWER(telegram_username) = LOWER($1) LIMIT 1",
        [username],
      );
      return rows[0] ?? null;
    }

    if (/^\d+$/.test(trimmed)) {
      const { rows } = await this.pool.query(
        "SELECT * FROM users WHERE id = $1::bigint OR telegram_chat_id = $2 ORDER BY (id = $1::bigint) DESC LIMIT 1",
        [trimmed, trimmed],
      );
      return rows[0] ?? null;
    }

    const { rows } = await this.pool.query(
      "SELECT * FROM users WHERE telegram_chat_id = $1 OR LOWER(telegram_username) = LOWER($1) LIMIT 1",
      [trimmed],
    );
    return rows[0] ?? null;
  }

  async getAllUsers(): Promise<UserRow[]> {
    const { rows } = await this.pool.query("SELECT * FROM users ORDER BY id");
    return rows;
  }

  async create(data: {
    telegramChatId: string;
    telegramUsername?: string;
    displayName?: string;
  }): Promise<UserRow> {
    const { rows } = await this.pool.query(
      `INSERT INTO users (telegram_chat_id, telegram_username, display_name)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [data.telegramChatId, data.telegramUsername ?? null, data.displayName ?? null],
    );
    return rows[0];
  }

  async updateStatus(userId: number, status: UserRow["status"]): Promise<void> {
    await this.pool.query("UPDATE users SET status = $1, updated_at = NOW() WHERE id = $2", [
      status,
      userId,
    ]);
  }

  async setTradingEnabled(userId: number, enabled: boolean): Promise<void> {
    await this.pool.query(
      "UPDATE users SET trading_enabled = $1, updated_at = NOW() WHERE id = $2",
      [enabled, userId],
    );
  }

  async setAlertsEnabled(userId: number, enabled: boolean): Promise<void> {
    await this.pool.query(
      "UPDATE users SET alerts_enabled = $1, updated_at = NOW() WHERE id = $2",
      [enabled, userId],
    );
  }

  async activateAlertsOnly(userId: number): Promise<void> {
    await this.pool.query(
      `UPDATE users
       SET mode = 'ALERTS_ONLY',
           alerts_enabled = TRUE,
           trading_enabled = FALSE,
           status = 'ACTIVE',
           onboarded_at = COALESCE(onboarded_at, NOW()),
           updated_at = NOW()
       WHERE id = $1`,
      [userId],
    );
  }

  async upgradeToExecution(userId: number): Promise<void> {
    await this.pool.query(
      `UPDATE users
       SET mode = 'EXECUTION',
           status = 'ACTIVE',
           onboarded_at = COALESCE(onboarded_at, NOW()),
           updated_at = NOW()
       WHERE id = $1`,
      [userId],
    );
  }

  async setDhanClientId(userId: number, clientId: string): Promise<void> {
    await this.pool.query(
      `UPDATE users
       SET dhan_client_id = $1, broker = 'dhan', broker_account_id = $1, updated_at = NOW()
       WHERE id = $2`,
      [clientId, userId],
    );
  }

  async setBroker(userId: number, broker: string, accountId?: string | null): Promise<void> {
    await this.pool.query(
      `UPDATE users
       SET broker = $1,
           broker_account_id = COALESCE($2, broker_account_id),
           dhan_client_id = CASE WHEN $1 = 'dhan' THEN COALESCE($2, dhan_client_id) ELSE dhan_client_id END,
           updated_at = NOW()
       WHERE id = $3`,
      [broker, accountId ?? null, userId],
    );
  }

  async clearBrokerCredentials(userId: number): Promise<void> {
    await this.pool.query(
      `UPDATE users
       SET dhan_credentials_enc = NULL,
           dhan_credentials_iv = NULL,
           dhan_client_id = NULL,
           broker_account_id = NULL,
           trading_enabled = FALSE,
           status = 'ONBOARDING',
           onboarded_at = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [userId],
    );
  }

  async setDhanCredentials(userId: number, enc: Buffer, iv: Buffer): Promise<void> {
    await this.pool.query(
      `UPDATE users
       SET dhan_credentials_enc = $1, dhan_credentials_iv = $2, updated_at = NOW()
       WHERE id = $3`,
      [enc, iv, userId],
    );
  }

  async markOnboarded(userId: number): Promise<void> {
    await this.pool.query(
      "UPDATE users SET status = 'ACTIVE', onboarded_at = NOW(), updated_at = NOW() WHERE id = $1",
      [userId],
    );
  }

  async countActiveTradesForUser(userId: number): Promise<number> {
    const { rows } = await this.pool.query(
      "SELECT COUNT(*) as cnt FROM trades WHERE user_id = $1 AND state IN ('AWAITING_ENTRY', 'ENTERED')",
      [userId],
    );
    return parseInt(rows[0].cnt, 10);
  }

  async getDeployedCapitalForUser(userId: number): Promise<number> {
    const { rows } = await this.pool.query(
      `SELECT COALESCE(SUM(entry_price * quantity), 0) as total
       FROM trades
       WHERE user_id = $1 AND state IN ('AWAITING_ENTRY', 'ENTERED')`,
      [userId],
    );
    return parseFloat(rows[0].total);
  }
}

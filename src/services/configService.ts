/*
  ConfigService: DB-backed runtime trading configuration.

  Trading parameters (capital limits, TSL settings, etc.) are stored in
  the `app_config` Postgres table instead of .env, allowing live updates
  via Telegram /config without restarts.

  Usage:
    const configSvc = new ConfigService(pg);
    await configSvc.load();            // reads all rows into memory
    const cap = configSvc.maxTradeCapital;  // typed getter (number)
    await configSvc.set('per_trade_capital', '3000');  // update DB + cache
*/

import type { Client, Pool } from "pg";
import { logError } from "./logger";

/** All recognised config keys and their default values. */
const DEFAULTS: Record<string, string> = {
  max_trade_capital: "25000",
  per_trade_capital: "2000",
  max_active_trades: "10",
  tsl_increment_rs: "2",
  tsl_initial_sl_pct: "3",
  tsl_trailing_step_pct: "1",
  max_daily_alerts: "5",
};

/** Keys that allow 0 (meaning unlimited) and must be whole numbers. */
const NON_NEGATIVE_INT_KEYS = new Set<string>(["max_daily_alerts"]);

/** User-editable settings exposed in the Telegram /config menu (excludes internal TSL keys). */
export const USER_CONFIG_KEYS = [
  "max_trade_capital",
  "per_trade_capital",
  "max_active_trades",
] as const;

export type UserConfigKey = (typeof USER_CONFIG_KEYS)[number];

/** Human-readable descriptions for /config display. */
const DESCRIPTIONS: Record<string, string> = {
  max_trade_capital: "Max total deployed capital (₹)",
  per_trade_capital: "Capital per trade (₹)",
  max_active_trades: "Max concurrent active trades",
  max_daily_alerts: "Max alerts per day (0 = unlimited)",
};

export class ConfigService {
  /** In-memory cache of config values. */
  private cache: Map<string, string> = new Map();

  constructor(private pg: Client | Pool) {}

  /* ------------------------------------------------------------------ */
  /*  Load / Refresh                                                     */
  /* ------------------------------------------------------------------ */

  /**
   * Load all config rows from DB into memory.
   * Missing keys are filled with hardcoded defaults.
   * Call once after DB connection is established.
   */
  async load(): Promise<void> {
    // Start with defaults
    for (const [k, v] of Object.entries(DEFAULTS)) {
      this.cache.set(k, v);
    }

    // Override with DB values
    try {
      const res = await this.pg.query("SELECT key, value FROM app_config");
      for (const row of res.rows) {
        this.cache.set(row.key, row.value);
      }
    } catch (err: any) {
      logError("ConfigService: failed to load from DB, using defaults:", err?.message);
    }
  }

  /**
   * Load global defaults + per-user overrides from user_config table.
   * Call this in worker context where each job operates on a specific user.
   */
  async loadForUser(userId: number): Promise<void> {
    // Load global config first
    await this.load();

    // Then overlay user-specific overrides
    try {
      const res = await this.pg.query("SELECT key, value FROM user_config WHERE user_id = $1", [
        userId,
      ]);
      for (const row of res.rows) {
        this.cache.set(row.key, row.value);
      }
    } catch (err: any) {
      logError(`ConfigService: failed to load user_config for user ${userId}:`, err?.message);
    }
  }

  /**
   * Set a per-user config override.
   */
  async setForUser(
    userId: number,
    key: string,
    value: string,
  ): Promise<{ ok: boolean; message: string }> {
    if (!DEFAULTS[key]) {
      const validKeys = Object.keys(DEFAULTS).join(", ");
      return { ok: false, message: `Unknown key "${key}".\nValid keys: ${validKeys}` };
    }

    const validationError = this.validateKeyValue(key, value);
    if (validationError) {
      return { ok: false, message: validationError };
    }

    try {
      await this.pg.query(
        `INSERT INTO user_config (user_id, key, value, updated_at) VALUES ($1, $2, $3, NOW())
         ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [userId, key, value],
      );
      this.cache.set(key, value);
      return { ok: true, message: `✅ ${key} updated to ${value}` };
    } catch (err: any) {
      return { ok: false, message: "Couldn't save that setting right now. Please try again." };
    }
  }

  /**
   * Remove a per-user config override so the user inherits the global default.
   */
  async resetForUser(userId: number, key: string): Promise<{ ok: boolean; removed: boolean }> {
    if (!DEFAULTS[key]) {
      return { ok: false, removed: false };
    }
    const res = await this.pg.query("DELETE FROM user_config WHERE user_id = $1 AND key = $2", [
      userId,
      key,
    ]);
    return { ok: true, removed: (res.rowCount ?? 0) > 0 };
  }

  /* ------------------------------------------------------------------ */
  /*  Typed getters                                                      */
  /* ------------------------------------------------------------------ */

  get maxTradeCapital(): number {
    return this.num("max_trade_capital");
  }

  get perTradeCapital(): number {
    return this.num("per_trade_capital");
  }

  get maxActiveTrades(): number {
    return this.num("max_active_trades");
  }

  get maxDailyAlerts(): number {
    return this.num("max_daily_alerts");
  }

  get tsl() {
    return {
      incrementRs: this.num("tsl_increment_rs"),
      initialSlPct: this.num("tsl_initial_sl_pct"),
      trailingStepPct: this.num("tsl_trailing_step_pct"),
    };
  }

  /* ------------------------------------------------------------------ */
  /*  Mutators                                                           */
  /* ------------------------------------------------------------------ */

  /**
   * Update a single config key. Validates the key is recognised and
   * the value is a valid positive number. Persists to DB + refreshes cache.
   *
   * Returns a result object for the caller (Telegram) to display.
   */
  async set(key: string, value: string): Promise<{ ok: boolean; message: string }> {
    if (!DEFAULTS[key]) {
      const validKeys = Object.keys(DEFAULTS).join(", ");
      return {
        ok: false,
        message: `Unknown key "${key}".\nValid keys: ${validKeys}`,
      };
    }

    const validationError = this.validateKeyValue(key, value);
    if (validationError) {
      return {
        ok: false,
        message: validationError,
      };
    }

    try {
      await this.pg.query(
        `INSERT INTO app_config (key, value, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [key, value],
      );
      this.cache.set(key, value);
      return {
        ok: true,
        message: `✅ ${key} updated to ${value}`,
      };
    } catch (err: any) {
      return {
        ok: false,
        message: "Couldn't save that setting right now. Please try again.",
      };
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Display                                                            */
  /* ------------------------------------------------------------------ */

  /**
   * Returns a formatted string of all current config values.
   * Used by Telegram /config command.
   */
  getAll(): string {
    const lines: string[] = ["⚙️ Trading Configuration\n"];
    for (const key of Object.keys(DEFAULTS)) {
      const val = this.cache.get(key) ?? DEFAULTS[key];
      const desc = DESCRIPTIONS[key] ?? "";
      lines.push(`  ${key}: ${val}  (${desc})`);
    }
    lines.push("\nUpdate: /config <key> <value>");
    return lines.join("\n");
  }

  /**
   * Returns current value (with user override applied if loaded) for a config key.
   */
  getValue(key: string): string {
    return this.cache.get(key) ?? DEFAULTS[key] ?? "";
  }

  /**
   * Returns hardcoded default value for a config key.
   */
  getDefault(key: string): string {
    return DEFAULTS[key] ?? "";
  }

  /**
   * Returns formatted user-facing config display (excludes internal TSL keys).
   */
  getAllWithOverrides(userOverrides: Set<string>): string {
    const lines: string[] = ["<b>Your Trading Settings</b>\n"];
    for (const key of USER_CONFIG_KEYS) {
      const val = this.cache.get(key) ?? DEFAULTS[key];
      const desc = DESCRIPTIONS[key] ?? "";
      const marker = userOverrides.has(key) ? "✏️" : "🌐";
      const defaultVal = DEFAULTS[key];
      const defaultHint = userOverrides.has(key) ? ` <i>(default: ${defaultVal})</i>` : "";
      lines.push(`${marker} <b>${desc}</b>: ${val}${defaultHint}`);
    }
    return lines.join("\n");
  }

  /* ------------------------------------------------------------------ */
  /*  Internal                                                           */
  /* ------------------------------------------------------------------ */

  private validateKeyValue(key: string, value: string): string | null {
    const parsed = Number(value);
    if (NON_NEGATIVE_INT_KEYS.has(key)) {
      if (value.trim() === "" || !Number.isInteger(parsed) || parsed < 0) {
        return `Invalid value "${value}" — must be a non-negative whole number (0 = unlimited).`;
      }
      return null;
    }
    if (value.trim() === "" || isNaN(parsed) || parsed <= 0) {
      return `Invalid value "${value}" — must be a positive number.`;
    }
    return null;
  }

  private num(key: string): number {
    const val = this.cache.get(key) ?? DEFAULTS[key];
    return Number(val);
  }
}

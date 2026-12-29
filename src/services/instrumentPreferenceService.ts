/*
  InstrumentPreferenceService: Manages per-user alert instrument subscriptions
  backed by `user_instrument_preferences` and dynamically discovered from
  `recos.instrument_type`.
*/

import type { Pool } from "pg";
import { logWarn } from "./logger";

/** Canonical baseline instruments shown even on an empty recos table. */
export const BASELINE_INSTRUMENT_TYPES = ["cash", "options"] as const;

export function normalizeInstrumentType(raw?: string | null): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase();
}

export class InstrumentPreferenceService {
  constructor(private pool: Pool) {}

  /**
   * Returns sorted unique instrument types from baseline + distinct non-null
   * values in `recos.instrument_type`.
   */
  async getAvailableInstrumentTypes(): Promise<string[]> {
    const types = new Set<string>(BASELINE_INSTRUMENT_TYPES);
    try {
      const res = await this.pool.query(
        `SELECT DISTINCT LOWER(TRIM(instrument_type)) AS instrument_type
         FROM recos
         WHERE instrument_type IS NOT NULL AND TRIM(instrument_type) <> ''
         ORDER BY instrument_type`,
      );
      for (const row of res.rows) {
        const norm = normalizeInstrumentType(row.instrument_type);
        if (norm) types.add(norm);
      }
    } catch (err: any) {
      logWarn(`InstrumentPreferenceService.getAvailableInstrumentTypes failed: ${err?.message}`);
    }
    return Array.from(types).sort((a, b) => {
      const ia = (BASELINE_INSTRUMENT_TYPES as readonly string[]).indexOf(a);
      const ib = (BASELINE_INSTRUMENT_TYPES as readonly string[]).indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });
  }

  /** Returns set of enabled normalized instrument types for a user. */
  async getUserEnabledInstruments(userId: number): Promise<Set<string>> {
    const res = await this.pool.query(
      `SELECT instrument_type
       FROM user_instrument_preferences
       WHERE user_id = $1 AND enabled = TRUE`,
      [userId],
    );
    return new Set(
      res.rows.map((r: any) => normalizeInstrumentType(r.instrument_type)).filter(Boolean),
    );
  }

  /** Returns map of instrument_type -> enabled for all rows belonging to a user. */
  async getUserPreferenceRows(userId: number): Promise<Map<string, boolean>> {
    const res = await this.pool.query(
      `SELECT instrument_type, enabled
       FROM user_instrument_preferences
       WHERE user_id = $1`,
      [userId],
    );
    const map = new Map<string, boolean>();
    for (const row of res.rows) {
      const norm = normalizeInstrumentType(row.instrument_type);
      if (norm) map.set(norm, Boolean(row.enabled));
    }
    return map;
  }

  /**
   * Seeds default instrument selections for a user without overwriting
   * existing preferences (safe on repeated onboarding / upgrades).
   */
  async seedDefaults(userId: number, types: string[] = ["cash"]): Promise<void> {
    const normalized = Array.from(
      new Set(types.map((t) => normalizeInstrumentType(t)).filter(Boolean)),
    );
    if (normalized.length === 0) return;

    await this.pool.query(
      `INSERT INTO user_instrument_preferences (user_id, instrument_type, enabled, created_at, updated_at)
       SELECT $1, UNNEST($2::text[]), TRUE, NOW(), NOW()
       ON CONFLICT (user_id, instrument_type) DO NOTHING`,
      [userId, normalized],
    );
  }

  /**
   * Atomically flips `enabled` for (userId, type). Inserts TRUE if absent.
   * Returns the new `enabled` boolean.
   */
  async toggleInstrument(userId: number, type: string): Promise<boolean> {
    const norm = normalizeInstrumentType(type);
    if (!norm) return false;

    const res = await this.pool.query(
      `INSERT INTO user_instrument_preferences (user_id, instrument_type, enabled, created_at, updated_at)
       VALUES ($1, $2, TRUE, NOW(), NOW())
       ON CONFLICT (user_id, instrument_type) DO UPDATE SET
         enabled = NOT user_instrument_preferences.enabled,
         updated_at = NOW()
       RETURNING enabled`,
      [userId, norm],
    );
    return Boolean(res.rows[0]?.enabled);
  }

  /** Sets all provided instrument types to the specified enabled state. */
  async setAll(userId: number, types: string[], enabled: boolean): Promise<void> {
    const normalized = Array.from(
      new Set(types.map((t) => normalizeInstrumentType(t)).filter(Boolean)),
    );
    if (normalized.length === 0) return;

    await this.pool.query(
      `INSERT INTO user_instrument_preferences (user_id, instrument_type, enabled, created_at, updated_at)
       SELECT $1, UNNEST($2::text[]), $3, NOW(), NOW()
       ON CONFLICT (user_id, instrument_type) DO UPDATE SET
         enabled = EXCLUDED.enabled,
         updated_at = NOW()`,
      [userId, normalized, enabled],
    );
  }

  /** Returns true if the given instrument type is currently enabled for the user. */
  async isInstrumentEnabled(userId: number, type: string): Promise<boolean> {
    const norm = normalizeInstrumentType(type);
    if (!norm) return false;

    const res = await this.pool.query(
      `SELECT enabled FROM user_instrument_preferences
       WHERE user_id = $1 AND instrument_type = $2`,
      [userId, norm],
    );
    return Boolean(res.rows[0]?.enabled);
  }
}

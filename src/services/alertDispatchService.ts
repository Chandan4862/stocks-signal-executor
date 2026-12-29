/*
  AlertDispatchService: Filters trade alert candidates, guarantees durable
  per-user recommendation deduplication via `user_alert_deliveries` PK
  (user_id, reco_id), and enforces admin-configured daily IST alert caps.

  Deduplication layers:
    1. Postgres PK (user_id, reco_id) in `user_alert_deliveries` (authoritative)
    2. Optional Redis set `alerted:reco:<userId>` (fast positive-only hint, 7d TTL)
    3. Deterministic BullMQ jobId `alert-<userId>-<recoId>` (caller responsibility)
*/

import type { Pool, PoolClient } from "pg";
import type Redis from "ioredis";
import type { ActiveTrade } from "../models/activeTrade";
import { ConfigService } from "./configService";
import {
  InstrumentPreferenceService,
  normalizeInstrumentType,
} from "./instrumentPreferenceService";
import { logWarn } from "./logger";

const ALERTED_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

export type ReserveResult = "RESERVED" | "DUPLICATE" | "LIMIT_REACHED" | "INELIGIBLE";

/**
 * Canonical recommendation identifier shared by Scheduler.upsertRecos()
 * and alert deduplication. Prefers `reco_id` when present and finite,
 * falling back to `id`.
 */
export function resolveRecoId(signal: { id: number; reco_id?: number | null }): number {
  if (signal.reco_id != null && Number.isFinite(Number(signal.reco_id))) {
    return Number(signal.reco_id);
  }
  return Number(signal.id);
}

function alertedCacheKey(userId: number): string {
  return `alerted:reco:${userId}`;
}

export class AlertDispatchService {
  private prefService: InstrumentPreferenceService;

  constructor(
    private pool: Pool,
    private redis?: Redis,
  ) {
    this.prefService = new InstrumentPreferenceService(pool);
  }

  /**
   * Pre-filter active signals for a user before enqueueing NotificationJobs:
   *   1. Matches an enabled instrument in `user_instrument_preferences`
   *   2. Not already RESERVED or SENT in `user_alert_deliveries` (or Redis sent hint)
   *   3. Respects remaining daily IST quota (`max_daily_alerts`, 0 = unlimited)
   */
  async filterEligibleSignals(
    userId: number,
    signals: ActiveTrade[],
    deliveryDate: string,
  ): Promise<ActiveTrade[]> {
    if (signals.length === 0) return [];

    // 1. Instrument preference filter
    const enabledInstruments = await this.prefService.getUserEnabledInstruments(userId);
    if (enabledInstruments.size === 0) return [];

    const byInstrument = signals.filter((s) =>
      enabledInstruments.has(normalizeInstrumentType(s.instrument_type)),
    );
    if (byInstrument.length === 0) return [];

    // Deduplicate within the batch itself by canonical recoId
    const uniqueByRecoId = new Map<number, ActiveTrade>();
    for (const s of byInstrument) {
      const recoId = resolveRecoId(s);
      if (Number.isFinite(recoId) && !uniqueByRecoId.has(recoId)) {
        uniqueByRecoId.set(recoId, s);
      }
    }
    if (uniqueByRecoId.size === 0) return [];

    // 2. Check Redis sent-only fast hint (positive hits are guaranteed SENT in DB)
    const candidateIds = Array.from(uniqueByRecoId.keys());
    const alreadySentHint = await this.getRedisSentHints(userId, candidateIds);
    const remainingIds = candidateIds.filter((id) => !alreadySentHint.has(id));
    if (remainingIds.length === 0) return [];

    // 3. Authoritative DB dedupe check (RESERVED or SENT blocks re-enqueue)
    const existingRes = await this.pool.query(
      `SELECT reco_id
       FROM user_alert_deliveries
       WHERE user_id = $1
         AND reco_id = ANY($2::bigint[])
         AND status IN ('RESERVED', 'SENT')`,
      [userId, remainingIds],
    );
    const blockedIds = new Set<number>(existingRes.rows.map((r: any) => Number(r.reco_id)));
    const eligible = remainingIds
      .filter((id) => !blockedIds.has(id))
      .map((id) => uniqueByRecoId.get(id)!);
    if (eligible.length === 0) return [];

    // 4. Daily cap pre-check (0 = unlimited)
    const configSvc = new ConfigService(this.pool);
    await configSvc.loadForUser(userId);
    const limit = configSvc.maxDailyAlerts;
    if (limit > 0) {
      const usedToday = await this.getDailyUsage(userId, deliveryDate);
      const remainingQuota = Math.max(0, limit - usedToday);
      if (remainingQuota === 0) return [];
      return eligible.slice(0, remainingQuota);
    }

    return eligible;
  }

  /**
   * Atomically reserve a delivery slot for `(userId, recoId)` before calling
   * Telegram's send API. Locks the user row (`FOR UPDATE`) so concurrent
   * workers cannot overshoot the user's daily cap.
   *
   * Note: Telegram HTTP call MUST happen outside this transaction.
   */
  async reserveDelivery(params: {
    userId: number;
    recoId: number;
    deliveryDate: string;
    instrumentType?: string;
    symbol?: string;
  }): Promise<ReserveResult> {
    const { userId, recoId, deliveryDate, symbol } = params;
    const normInstrument = normalizeInstrumentType(params.instrumentType);

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      // 1. Lock user row to serialize concurrent alert cap checks per user
      const userRes = await client.query(
        `SELECT id, status, alerts_enabled
         FROM users
         WHERE id = $1
         FOR UPDATE`,
        [userId],
      );
      const userRow = userRes.rows[0];
      if (!userRow || userRow.status !== "ACTIVE" || !userRow.alerts_enabled) {
        await client.query("COMMIT");
        return "INELIGIBLE";
      }

      // 2. Re-check instrument preference inside the transaction
      if (normInstrument) {
        const prefRes = await client.query(
          `SELECT enabled
           FROM user_instrument_preferences
           WHERE user_id = $1 AND instrument_type = $2`,
          [userId, normInstrument],
        );
        if (!prefRes.rows[0]?.enabled) {
          await client.query("COMMIT");
          return "INELIGIBLE";
        }
      }

      // 3. Check existing delivery record for (user_id, reco_id)
      const existingRes = await client.query(
        `SELECT status
         FROM user_alert_deliveries
         WHERE user_id = $1 AND reco_id = $2
         FOR UPDATE`,
        [userId, recoId],
      );
      const existingStatus = existingRes.rows[0]?.status as string | undefined;
      if (existingStatus === "SENT" || existingStatus === "RESERVED") {
        await client.query("COMMIT");
        return "DUPLICATE";
      }

      // 4. Enforce daily IST cap (0 = unlimited). Does NOT write a row if capped,
      //    so the reco_id stays eligible on the next IST day.
      const limit = await this.getEffectiveLimitTx(client, userId);
      if (limit > 0) {
        const countRes = await client.query(
          `SELECT COUNT(*)::int AS cnt
           FROM user_alert_deliveries
           WHERE user_id = $1
             AND delivery_date = $2::date
             AND status IN ('RESERVED', 'SENT')`,
          [userId, deliveryDate],
        );
        const usedToday = Number(countRes.rows[0]?.cnt ?? 0);
        if (usedToday >= limit) {
          await client.query("COMMIT");
          return "LIMIT_REACHED";
        }
      }

      // 5. Insert RESERVED row or reclaim a prior FAILED row for retry
      const upsertRes = await client.query(
        `INSERT INTO user_alert_deliveries
           (user_id, reco_id, delivery_date, status, instrument_type, symbol, created_at, updated_at)
         VALUES ($1, $2, $3::date, 'RESERVED', $4, $5, NOW(), NOW())
         ON CONFLICT (user_id, reco_id) DO UPDATE SET
           status = 'RESERVED',
           delivery_date = EXCLUDED.delivery_date,
           instrument_type = COALESCE(EXCLUDED.instrument_type, user_alert_deliveries.instrument_type),
           symbol = COALESCE(EXCLUDED.symbol, user_alert_deliveries.symbol),
           skip_reason = NULL,
           updated_at = NOW()
         WHERE user_alert_deliveries.status = 'FAILED'
         RETURNING reco_id`,
        [
          userId,
          recoId,
          deliveryDate,
          normInstrument || null,
          symbol ? symbol.toUpperCase() : null,
        ],
      );

      await client.query("COMMIT");
      return upsertRes.rows.length > 0 ? "RESERVED" : "DUPLICATE";
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {}
      throw err;
    } finally {
      client.release();
    }
  }

  /** Marks a reserved delivery as SENT and records positive hint in Redis. */
  async markSent(userId: number, recoId: number, telegramMessageId?: number | null): Promise<void> {
    await this.pool.query(
      `UPDATE user_alert_deliveries
       SET status = 'SENT',
           telegram_message_id = $3,
           sent_at = NOW(),
           skip_reason = NULL,
           updated_at = NOW()
       WHERE user_id = $1 AND reco_id = $2`,
      [userId, recoId, telegramMessageId ?? null],
    );

    if (this.redis) {
      try {
        const key = alertedCacheKey(userId);
        await this.redis.sadd(key, String(recoId));
        await this.redis.expire(key, ALERTED_CACHE_TTL_SECONDS);
      } catch (err: any) {
        logWarn(`AlertDispatchService: Redis hint update failed: ${err?.message}`);
      }
    }
  }

  /** Marks a reserved delivery as FAILED so BullMQ retries can reclaim it. */
  async markFailed(userId: number, recoId: number, reason: string): Promise<void> {
    await this.pool.query(
      `UPDATE user_alert_deliveries
       SET status = 'FAILED',
           skip_reason = $3,
           updated_at = NOW()
       WHERE user_id = $1 AND reco_id = $2 AND status <> 'SENT'`,
      [userId, recoId, reason.slice(0, 500)],
    );
  }

  /** Count of RESERVED + SENT alerts consumed by a user on a given IST date. */
  async getDailyUsage(userId: number, deliveryDate: string): Promise<number> {
    const res = await this.pool.query(
      `SELECT COUNT(*)::int AS cnt
       FROM user_alert_deliveries
       WHERE user_id = $1
         AND delivery_date = $2::date
         AND status IN ('RESERVED', 'SENT')`,
      [userId, deliveryDate],
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  /** Fetch daily usage map (user_id -> count) for admin dashboard. */
  async getDailyUsageForUsers(
    userIds: number[],
    deliveryDate: string,
  ): Promise<Map<number, number>> {
    const map = new Map<number, number>();
    if (userIds.length === 0) return map;

    const res = await this.pool.query(
      `SELECT user_id, COUNT(*)::int AS cnt
       FROM user_alert_deliveries
       WHERE user_id = ANY($1::bigint[])
         AND delivery_date = $2::date
         AND status IN ('RESERVED', 'SENT')
       GROUP BY user_id`,
      [userIds, deliveryDate],
    );
    for (const row of res.rows) {
      map.set(Number(row.user_id), Number(row.cnt));
    }
    return map;
  }

  private async getEffectiveLimitTx(client: PoolClient, userId: number): Promise<number> {
    const userRes = await client.query(
      `SELECT value FROM user_config WHERE user_id = $1 AND key = 'max_daily_alerts'`,
      [userId],
    );
    if (userRes.rows[0]?.value != null) {
      const val = Number(userRes.rows[0].value);
      return Number.isFinite(val) && val >= 0 ? val : 0;
    }

    const globalRes = await client.query(
      `SELECT value FROM app_config WHERE key = 'max_daily_alerts'`,
    );
    if (globalRes.rows[0]?.value != null) {
      const val = Number(globalRes.rows[0].value);
      return Number.isFinite(val) && val >= 0 ? val : 0;
    }

    return 5;
  }

  private async getRedisSentHints(userId: number, recoIds: number[]): Promise<Set<number>> {
    const hits = new Set<number>();
    if (!this.redis || recoIds.length === 0) return hits;

    try {
      const key = alertedCacheKey(userId);
      const members = await this.redis.smembers(key);
      if (members.length === 0) return hits;
      const memberSet = new Set(members);
      for (const id of recoIds) {
        if (memberSet.has(String(id))) hits.add(id);
      }
    } catch (err: any) {
      logWarn(`AlertDispatchService: Redis hint read failed: ${err?.message}`);
    }
    return hits;
  }
}

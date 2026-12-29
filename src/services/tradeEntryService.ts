/*
  TradeEntryService: Phase 2 — Discover new active trades and place
  SINGLE Forever entry orders on Dhan.
  Handles validation, quantity resolution, capital guards, and order placement.
*/

import type { AppConfig } from "../config/schema";
import type { ActiveTrade } from "../models/activeTrade";
import type { ValidatedTrade } from "../models/validatedTrade";
import { StateStore } from "./stateStore";
import type { BrokerPort, OrderResult } from "../modules/broker/brokerPort";
import { BrokerApiError } from "../modules/broker/brokerApiError";
import { brokerOrderRef } from "../modules/broker/orderRef";
import { QuantityResolverService } from "./quantityResolverService";
import { TSLService } from "./tslService";
import { AuditLogService } from "./auditLogService";
import { InstrumentLookupService } from "./instrumentLookupService";
import { ConfigService } from "./configService";
import { InstrumentType, LifecycleEvents, TradeState } from "../enums/trade";
import { formatBuyOrderFailed, formatBuyOrderPlaced } from "../telegram/ui/messageFormatter";

export class TradeEntryService {
  constructor(private cfg: AppConfig) {}

  // Phase 2: Run BUY + initial SL placement for newly discovered active trades
  async runBuyAndInitialSl(
    store: StateStore,
    broker: BrokerPort,
    qtyResolver: QuantityResolverService,
    tslService: TSLService,
    audit: AuditLogService,
    instrumentLookup: InstrumentLookupService,
    actives: ActiveTrade[],
    configSvc: ConfigService,
    userId?: number,
  ): Promise<void> {
    for (const at of actives) {
      // Only process cash instruments
      if (!(await this.isCashInstrument(at, audit))) {
        await this.recordUserRecoResult(store, at.id, "SKIPPED", "Non-cash instrument", userId);
        continue;
      }

      const id = at.id;

      try {
        // Idempotency guard (Postgres-backed)
        const idempRes = await store.pg.query(
          `SELECT 1 FROM idempotency WHERE action_key = $1 AND user_id = $2`,
          [`buy:${id}`, userId ?? 1],
        );
        if (idempRes.rows.length > 0) {
          await audit.info(LifecycleEvents.SKIP_TRADE, {
            id,
            symbol: at.sc_symbol,
            reason: "Already processed (idempotency)",
          });
          await this.recordUserRecoResult(
            store,
            at.id,
            "SKIPPED",
            "Already processed (idempotency)",
            userId,
          );
          continue;
        }

        // Validate & resolve trade params (includes trade count + capital guards)
        const validation = await this.validateAndResolveTrade(
          at,
          store,
          broker,
          qtyResolver,
          tslService,
          audit,
          instrumentLookup,
          configSvc,
          userId,
        );
        if (!validation.ok) {
          await this.recordUserRecoResult(store, at.id, "SKIPPED", validation.reason, userId);
          continue;
        }
        const validated = validation.trade;

        // Place order
        const buyRes = await this.placeForeverEntry(broker, validated);

        // Persist state (idempotency, trade record, audit)
        await this.persistBuyState(store, audit, validated, buyRes, at, userId);

        await this.recordUserRecoResult(store, at.id, "PLACED", null, userId);
      } catch (err: any) {
        const payload =
          err instanceof BrokerApiError
            ? { id: at.id, ...err.toAuditPayload() }
            : { id: at.id, error: String(err?.message || err) };
        await audit.critical(LifecycleEvents.ERROR_OCCURRED, payload);
        await audit.notify(
          formatBuyOrderFailed({
            symbol: String(at.sc_symbol || "").toUpperCase() || "unknown",
            error: err?.message ?? String(err),
          }),
          "HTML",
        );
        await audit.notifyOps(
          `❌ Entry failed\n` +
            `User: #${userId ?? "unknown"}\n` +
            `Trade: #${at.id}\n` +
            `Symbol: ${String(at.sc_symbol || "").toUpperCase() || "unknown"}\n` +
            `Error: ${err?.message ?? String(err)}`,
        );
        await this.recordUserRecoResult(store, at.id, "ERROR", err?.message ?? String(err), userId);
      }
    }
  }

  // ─── Private Methods ──────────────────────────────────────────────────

  /**
   * Guard: returns true if the ActiveTrade is a cash instrument.
   * Logs SKIP_TRADE audit for non-cash.
   */
  private async isCashInstrument(at: ActiveTrade, audit: AuditLogService): Promise<boolean> {
    if (at.instrument_type !== InstrumentType.CASH) {
      await audit.info(LifecycleEvents.SKIP_TRADE, {
        id: at.id,
        symbol: at.sc_symbol,
        reason: "Skipping non-cash instrument",
        instrument_type: at.instrument_type,
      });
      return false;
    }
    return true;
  }

  /**
   * Validate & resolve: securityId, entryPrice, qty, slTrigger, target.
   * Includes max trade count and max capital guards.
   * Returns validated trade or skip reason.
   */
  private async validateAndResolveTrade(
    at: ActiveTrade,
    store: StateStore,
    broker: BrokerPort,
    qtyResolver: QuantityResolverService,
    tslService: TSLService,
    audit: AuditLogService,
    instrumentLookup: InstrumentLookupService,
    configSvc: ConfigService,
    userId?: number,
  ): Promise<{ ok: true; trade: ValidatedTrade } | { ok: false; reason: string }> {
    const id = at.id;
    const symbol = String(at.sc_symbol || "").toUpperCase();
    const activeStates = [TradeState.ENTERED, TradeState.AWAITING_ENTRY];

    // ── Guard 1: Max active trade count ──────────────────────────────
    try {
      const userFilter = userId ? ` AND user_id = ${userId}` : "";
      const countRes = await store.pg.query(
        `SELECT COUNT(*) AS cnt FROM trades WHERE state = ANY($1)${userFilter}`,
        [activeStates],
      );
      const activeCount = Number(countRes.rows?.[0]?.cnt ?? 0);
      if (activeCount >= configSvc.maxActiveTrades) {
        const reason = "Max active trade limit reached";
        await audit.warn(LifecycleEvents.SKIP_TRADE, {
          id,
          reason,
          activeCount,
          maxActiveTrades: configSvc.maxActiveTrades,
        });
        return { ok: false, reason };
      }
    } catch (err: any) {
      await audit.error(LifecycleEvents.ERROR_OCCURRED, {
        id,
        action: "Check active trade count",
        error: err.message,
      });
      return { ok: false, reason: `Check active trade count failed: ${err.message}` };
    }

    // ── Resolve securityId from instrument_list_nse_eq ────────────────
    if (!symbol) {
      const reason = "Missing sc_symbol — cannot resolve securityId";
      await audit.error(LifecycleEvents.ERROR_OCCURRED, { id, reason });
      return { ok: false, reason };
    }

    const resolved =
      (await broker.resolveInstrument(symbol)) ??
      (await instrumentLookup
        .resolveSecurityId(symbol)
        .then((securityId) =>
          securityId ? { instrumentId: securityId, tradingSymbol: symbol } : null,
        ));
    const securityId = resolved?.instrumentId;
    if (!securityId) {
      const reason = "No instrument found for symbol";
      await audit.error(LifecycleEvents.ERROR_OCCURRED, { id, reason, symbol });
      return { ok: false, reason };
    }

    const cmp = at.cmp ?? 0;

    // ── Resolve entry price ──────────────────────────────────────────
    const entryPrice = (typeof at.entry_price === "number" ? at.entry_price : undefined) ?? cmp;
    if (!entryPrice || entryPrice <= 0) {
      const reason = "Invalid entry price";
      await audit.error(LifecycleEvents.ERROR_OCCURRED, { id, reason, entryPrice });
      return { ok: false, reason };
    }

    const entryPrice2 = typeof at.entry_price_2 === "number" ? at.entry_price_2 : undefined;
    const entryCondition = at.entry_condition || "";

    // ── Resolve capital & quantity ───────────────────────────────────
    const perTradeCapital = (at as any)?.meta?.max_capital ?? configSvc.perTradeCapital;
    const qty = qtyResolver.deriveQty(entryPrice, Number(perTradeCapital));
    if (!qty || qty <= 0) {
      const reason = "Derived quantity is 0";
      await audit.info(LifecycleEvents.SKIP_TRADE, {
        id,
        reason,
        entryPrice,
        capital: perTradeCapital,
      });
      return { ok: false, reason };
    }

    // ── Guard 2: Max deployed capital ────────────────────────────────
    const newTradeCapital = entryPrice * qty;
    try {
      const userFilter = userId ? ` AND user_id = ${userId}` : "";
      const capRes = await store.pg.query(
        `SELECT COALESCE(SUM(entry_price * quantity), 0) AS deployed
         FROM trades WHERE state = ANY($1)${userFilter}`,
        [activeStates],
      );
      const deployedCapital = Number(capRes.rows?.[0]?.deployed ?? 0);
      if (deployedCapital + newTradeCapital > configSvc.maxTradeCapital) {
        const reason = "Max deployed capital would be exceeded";
        await audit.warn(LifecycleEvents.SKIP_TRADE, {
          id,
          reason,
          deployedCapital,
          newTradeCapital,
          maxTradeCapital: configSvc.maxTradeCapital,
        });
        return { ok: false, reason };
      }
    } catch (err: any) {
      await audit.error(LifecycleEvents.ERROR_OCCURRED, {
        id,
        action: "Check deployed capital",
        error: err.message,
      });
      return { ok: false, reason: `Check deployed capital failed: ${err.message}` };
    }

    // ── Resolve SL trigger & target ──────────────────────────────────
    const slTrigger =
      typeof at.stoploss_price === "number" && at.stoploss_price > 0
        ? at.stoploss_price
        : tslService.initialStopLoss(entryPrice);
    const target =
      typeof at.target_price_1 === "number" && at.target_price_1 > 0
        ? at.target_price_1
        : undefined;

    return {
      ok: true,
      trade: {
        id,
        securityId,
        symbol,
        cmp,
        entryCondition,
        entryPrice,
        entryPrice2,
        quantity: qty,
        capital: perTradeCapital,
        slTrigger,
        target,
      },
    };
  }

  /**
   * Place entry order: SINGLE Forever Order for entry breakout/limit conditions.
   */
  private async placeForeverEntry(broker: BrokerPort, v: ValidatedTrade): Promise<OrderResult> {
    // Default trigger is the entryPrice
    let triggerPrice = v.entryPrice;
    let triggerDirection: "UP" | "DOWN" = "UP";

    if (v.entryCondition === "between" && v.entryPrice2) {
      if (v.cmp < v.entryPrice) {
        triggerPrice = v.entryPrice; // Breakout buy
        triggerDirection = "UP";
      } else if (v.cmp > v.entryPrice2) {
        triggerPrice = v.entryPrice2; // Buy on dip
        triggerDirection = "DOWN";
      } else {
        // We are within range. For safety/consistency, trigger at CMP or slightly below
        triggerPrice = v.cmp;
        triggerDirection = v.cmp <= triggerPrice ? "UP" : "DOWN";
      }
    } else if (v.entryCondition === "greater_than") {
      triggerPrice = v.entryPrice; // Buy if crosses above
      triggerDirection = "UP";
    } else {
      triggerPrice = v.entryPrice; // Default fallback
      triggerDirection = v.cmp <= triggerPrice ? "UP" : "DOWN";
    }

    // `price` for the actual limit order triggered once `triggerPrice` hits.
    // Adding a 0.5% buffer above trigger to ensure execution during fast breakouts
    const executionLimitPrice = Number((triggerPrice * 1.005).toFixed(1));

    return broker.placeEntryOrder({
      correlationId: brokerOrderRef("buy", v.id),
      instrumentId: v.securityId,
      tradingSymbol: v.symbol,
      quantity: v.quantity,
      price: executionLimitPrice,
      triggerPrice,
      triggerDirection,
      lastPrice: v.cmp,
    });
  }

  /**
   * Persist BUY state: set idempotency key, insert trade record, record audit.
   * All state in Postgres — no Redis.
   */
  private async persistBuyState(
    store: StateStore,
    audit: AuditLogService,
    v: ValidatedTrade,
    buyRes: OrderResult,
    reco?: ActiveTrade,
    userId?: number,
  ): Promise<void> {
    // Set idempotency guard
    await store.pg.query(
      `INSERT INTO idempotency (action_key, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [`buy:${v.id}`, userId ?? 1],
    );

    // Upsert trade record with all fields
    await store.pg.query(
      `INSERT INTO trades (id, tradingsymbol, exchange, reco_type, entry_price, quantity, state,
                           security_id, symbol, buy_order_id, target, sl_trigger, capital, reco_id, user_id)
       VALUES ($1, $2, 'NSE', 'buy', $3, $4, '${TradeState.AWAITING_ENTRY}', $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (id, user_id) DO UPDATE SET
         state = '${TradeState.AWAITING_ENTRY}',
         buy_order_id = EXCLUDED.buy_order_id,
         security_id = EXCLUDED.security_id,
         target = EXCLUDED.target,
         sl_trigger = EXCLUDED.sl_trigger,
         capital = EXCLUDED.capital,
         reco_id = EXCLUDED.reco_id
       WHERE trades.state NOT IN ('${TradeState.ENTERED}', '${TradeState.CLOSED}', '${TradeState.CLOSED_BY_ANALYST}')`,
      [
        v.id,
        v.symbol,
        v.entryPrice,
        v.quantity,
        v.securityId,
        v.symbol,
        buyRes.orderId,
        v.target ?? null,
        v.slTrigger,
        v.capital,
        reco?.id ?? null,
        userId ?? 1,
      ],
    );

    await audit.info(LifecycleEvents.BUY_PLACED, {
      id: v.id,
      symbol: v.symbol,
      orderId: buyRes.orderId,
      securityId: v.securityId,
      triggerPrice: v.entryPrice,
      quantity: v.quantity,
      state: "AWAITING_ENTRY",
      target: v.target,
      slTrigger: v.slTrigger,
      isForeverOrder: true,
    });

    await audit.notify(
      formatBuyOrderPlaced({
        symbol: v.symbol,
        quantity: v.quantity,
        price: v.entryPrice,
        target: v.target,
        stopLoss: v.slTrigger,
        rationale: reco?.rationale,
      }),
      "HTML",
    );
  }

  /**
   * Persist per-user recommendation evaluation outcome into user_reco_results.
   * Preserves PLACED so later idempotency re-scans never overwrite it with SKIPPED.
   */
  private async recordUserRecoResult(
    store: StateStore,
    recoId: number,
    outcome: "PLACED" | "SKIPPED" | "ERROR",
    skipReason: string | null,
    userId?: number,
  ): Promise<void> {
    try {
      await store.pg.query(
        `INSERT INTO user_reco_results (user_id, reco_id, outcome, skip_reason)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, reco_id) DO UPDATE SET
           outcome     = EXCLUDED.outcome,
           skip_reason = EXCLUDED.skip_reason,
           updated_at  = NOW()
         WHERE user_reco_results.outcome <> 'PLACED'`,
        [userId ?? 1, recoId, outcome, skipReason],
      );
    } catch {
      // Never let outcome tracking break the main flow
    }
  }
}

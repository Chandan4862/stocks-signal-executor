/*
  TradeHelpers: Shared utilities for trade lifecycle services.
  Encapsulates entry confirmation, sell placement, price resolution,
  error payload construction, and PnL recording.
*/

import type { AppConfig } from "../config/schema";
import type { BrokerOrder, BrokerPort } from "../modules/broker/brokerPort";
import { BrokerApiError } from "../modules/broker/brokerApiError";
import { brokerOrderRef } from "../modules/broker/orderRef";
import { StateStore } from "./stateStore";
import { AuditLogService } from "./auditLogService";
import { LifecycleEvents, TradeState } from "../enums/trade";
import { DhanApiError } from "./dhanService";
import { logError } from "./logger";

export interface SellAndCloseOptions {
  store: StateStore;
  broker: BrokerPort;
  audit: AuditLogService;
  tradeRow: any;
  exitPrice: number;
  source: string;
  closedState?: string;
}

export class TradeHelpers {
  static async markEntered(
    store: StateStore,
    audit: AuditLogService,
    tradeRow: any,
    entryPrice: number,
    quantity: number,
    source: string,
  ): Promise<boolean> {
    const res = await store.pg.query(
      `UPDATE trades
       SET state = '${TradeState.ENTERED}',
           entered_at = NOW(),
           entry_price = $1,
           quantity = $2
       WHERE id = $3 AND user_id = $4 AND state = '${TradeState.AWAITING_ENTRY}'
       RETURNING id`,
      [entryPrice, quantity, tradeRow.id, tradeRow.user_id],
    );

    if (res.rows.length === 0) {
      return false;
    }

    await audit.info(LifecycleEvents.BUY_PLACED, {
      id: tradeRow.id,
      symbol: tradeRow.symbol,
      source,
      message: "Entry confirmed. Trade is now ENTERED.",
      entryPrice,
      quantity,
      state: "ENTERED",
    });

    await audit.notify(
      `✅ ENTRY Confirmed\n` +
        `Symbol: ${tradeRow.symbol}\n` +
        `Entered @ ₹${entryPrice} | Qty: ${quantity}\n` +
        `🎯 Target: ₹${tradeRow.target ?? "N/A"} | 🛑 SL: ₹${tradeRow.sl_trigger ?? "N/A"}\n` +
        `Source: ${source}`,
    );

    return true;
  }

  static shouldSell(
    lastTradedPrice: number,
    target: number | null | undefined,
    sl: number | null | undefined,
  ): "TARGET" | "STOPLOSS" | null {
    if (target && lastTradedPrice >= target) return "TARGET";
    if (sl && lastTradedPrice <= sl) return "STOPLOSS";
    return null;
  }

  static async placeSellAndClose(
    cfg: AppConfig,
    opts: SellAndCloseOptions,
  ): Promise<{ success: boolean; orderId?: string; error?: string }> {
    const { store, broker, audit, tradeRow, exitPrice, source } = opts;
    const closedState = opts.closedState ?? TradeState.CLOSED;

    const pendingId = `pending_${tradeRow.id}`;
    const guardRes = await store.pg.query(
      `UPDATE trades SET sell_order_id = $1
       WHERE id = $2 AND user_id = $3 AND sell_order_id IS NULL
       RETURNING id`,
      [pendingId, tradeRow.id, tradeRow.user_id],
    );

    if (guardRes.rows.length === 0) {
      return { success: false, error: "Sell already in progress or completed" };
    }

    try {
      const sellRes = await broker.placeMarketSell({
        correlationId: brokerOrderRef("sell", tradeRow.id),
        instrumentId: tradeRow.security_id,
        tradingSymbol: tradeRow.symbol || tradeRow.tradingsymbol,
        quantity: tradeRow.quantity,
      });

      if (sellRes.orderStatus !== "PENDING" && sellRes.orderStatus !== "FILLED") {
        throw new BrokerApiError({
          message: `Sell order ${sellRes.orderId} was not accepted (${sellRes.orderStatus})`,
          broker: broker.broker,
          responseBody: sellRes,
        });
      }

      await store.pg.query(`UPDATE trades SET sell_order_id = $1 WHERE id = $2 AND user_id = $3`, [
        sellRes.orderId,
        tradeRow.id,
        tradeRow.user_id,
      ]);

      await TradeHelpers.recordPnl(store, tradeRow, exitPrice);

      await store.pg.query(
        `UPDATE trades SET state = $1, exited_at = NOW(), exit_price = $2
         WHERE id = $3 AND user_id = $4`,
        [closedState, exitPrice, tradeRow.id, tradeRow.user_id],
      );

      const entryPrice = Number(tradeRow.entry_price);
      const pnl = (exitPrice - entryPrice) * tradeRow.quantity;
      const pnlSign = pnl >= 0 ? "+" : "";
      const emoji = pnl >= 0 ? "🟢" : "🔴";

      await audit.info(LifecycleEvents.SELL_PLACED, {
        id: tradeRow.id,
        source,
        message: `Sell placed. Trade ${closedState}.`,
        exitPrice,
        orderId: sellRes.orderId,
        pnl,
      });

      await audit.notify(
        `${emoji} SELL — Position Closed\n` +
          `Symbol: ${tradeRow.symbol}\n` +
          `Entry: ₹${entryPrice} → Exit: ₹${exitPrice}\n` +
          `Qty: ${tradeRow.quantity} | PnL: ${pnlSign}₹${pnl.toFixed(2)}\n` +
          `Source: ${source}`,
      );

      return { success: true, orderId: sellRes.orderId };
    } catch (err: any) {
      await store.pg.query(
        `UPDATE trades SET sell_order_id = NULL WHERE id = $1 AND user_id = $2`,
        [tradeRow.id, tradeRow.user_id],
      );

      const payload = TradeHelpers.buildErrorPayload(
        String(tradeRow.id),
        `${source} — SELL failed`,
        err,
      );
      await audit.critical(LifecycleEvents.ERROR_OCCURRED, payload);

      const holdingsHint =
        err instanceof BrokerApiError && err.holdingsAuthRequired
          ? "\nHoldings authorisation is required before this sell can complete."
          : "";

      await audit.notify(
        `🚨 SELL FAILED\n` +
          `Symbol: ${tradeRow.symbol}\n` +
          `Qty: ${tradeRow.quantity}\n` +
          `Error: ${err?.message ?? String(err)}${holdingsHint}\n` +
          `Will retry on next tick. Manual exit may be needed.`,
      );

      await audit.notifyOps(
        `🚨 SELL FAILED — position still open\n` +
          `User: #${tradeRow.user_id ?? "unknown"}\n` +
          `Symbol: ${tradeRow.symbol}\n` +
          `Qty: ${tradeRow.quantity}\n` +
          `Error: ${err?.message ?? String(err)}`,
      );

      return { success: false, error: err?.message ?? String(err) };
    }
  }

  static resolveChildPrice(childOrder: BrokerOrder, fallbackPrice: number): number {
    if (childOrder.averageTradedPrice > 0) return childOrder.averageTradedPrice;
    if (childOrder.price > 0) return childOrder.price;
    return fallbackPrice;
  }

  static buildErrorPayload(id: string, action: string, err: any): Record<string, any> {
    if (err instanceof BrokerApiError || err instanceof DhanApiError) {
      return { id, action, ...err.toAuditPayload() };
    }
    return { id, action, error: err?.message ?? String(err) };
  }

  static async recordPnl(
    store: StateStore,
    tradeRow: any,
    exitPrice: number,
    userId?: number,
  ): Promise<void> {
    try {
      const entryPrice = Number(tradeRow.entry_price);
      const quantity = Number(tradeRow.quantity);
      const pnl = (exitPrice - entryPrice) * quantity;

      await store.pg.query(
        `INSERT INTO pnl_records (trade_id, tradingsymbol, quantity, entry_price, exit_price, realized_pnl, exited_at, user_id)
         VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7)`,
        [
          tradeRow.id,
          tradeRow.tradingsymbol || tradeRow.symbol,
          quantity,
          entryPrice,
          exitPrice,
          pnl,
          userId ?? tradeRow.user_id ?? null,
        ],
      );
    } catch (err: any) {
      logError("recordPnl failed:", err?.message);
    }
  }

  static findForeverOrder(orders: BrokerOrder[], orderId: string): BrokerOrder | undefined {
    return orders.find((o) => String(o.orderId) === String(orderId));
  }

  static findChildOrder(
    orders: BrokerOrder[],
    parentOrderId: string,
    childOrderId?: string | null,
  ): BrokerOrder | undefined {
    if (childOrderId) {
      const byChild = orders.find((o) => String(o.orderId) === String(childOrderId));
      if (byChild) return byChild;
    }
    return orders.find(
      (o) =>
        String(o.parentOrderId) === String(parentOrderId) ||
        String(o.orderId) === String(parentOrderId),
    );
  }

  static async persistChildOrderId(
    store: StateStore,
    tradeRow: any,
    childOrderId: string,
  ): Promise<void> {
    if (!childOrderId || tradeRow.broker_child_order_id === childOrderId) return;
    await store.pg.query(
      `UPDATE trades SET broker_child_order_id = $1 WHERE id = $2 AND user_id = $3`,
      [childOrderId, tradeRow.id, tradeRow.user_id],
    );
    tradeRow.broker_child_order_id = childOrderId;
  }
}

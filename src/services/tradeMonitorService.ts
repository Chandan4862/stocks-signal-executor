/*
  TradeMonitorService: Monitor pending entries and entered trades.

  monitorPendingEntries:
  Checks entry orders for TRIGGERED status, then looks up child orders
  via parentOrderId to determine if entry was FILLED or REJECTED.
  On FILLED: marks ENTERED (no OCO exit order).

  monitorEnteredTrades:
  Checks holdings for ENTERED trades (skips same-day entries).
  Compares lastTradedPrice with target/sl.
  If outside range: places Market SELL via placeSellAndClose().
*/

import type { AppConfig } from "../config/schema";
import type { BrokerOrder, BrokerPort } from "../modules/broker/brokerPort";
import {
  isFilledStatus,
  isRejectedOrCancelled,
  normalizeOrderStatus,
} from "../modules/broker/normalize";
import { StateStore } from "./stateStore";
import { AuditLogService } from "./auditLogService";
import { LifecycleEvents, TradeState } from "../enums/trade";
import { TradeHelpers } from "./tradeHelpers";
import { formatEntryCancelled } from "../telegram/ui/messageFormatter";

export class TradeMonitorService {
  constructor(private cfg: AppConfig) {}

  async monitorPendingEntries(
    store: StateStore,
    broker: BrokerPort,
    audit: AuditLogService,
    userId?: number,
  ): Promise<void> {
    try {
      const userFilter = userId ? ` AND user_id = ${userId}` : "";
      const pendingRes = await store.pg.query(
        `SELECT * FROM trades WHERE state = '${TradeState.AWAITING_ENTRY}' AND buy_order_id IS NOT NULL${userFilter}`,
      );
      if (pendingRes.rows.length === 0) return;

      const foreverOrders = await broker.getEntryOrders();
      if (!Array.isArray(foreverOrders)) return;
      const regularOrders = await broker.getOrders();

      for (const tradeRow of pendingRes.rows) {
        const foreverOrder = TradeHelpers.findForeverOrder(foreverOrders, tradeRow.buy_order_id);

        if (foreverOrder) {
          const status = normalizeOrderStatus(foreverOrder.orderStatus);
          if (status === "TRIGGERED") {
            await this.handleTriggeredEntry(store, broker, audit, tradeRow, regularOrders);
          } else if (status === "CANCELLED" || status === "EXPIRED") {
            await this.markCancelled(
              store,
              audit,
              tradeRow,
              `Entry Forever Order ${foreverOrder.orderStatus}`,
            );
          }
        } else {
          const childOrder = TradeHelpers.findChildOrder(
            regularOrders,
            tradeRow.buy_order_id,
            tradeRow.broker_child_order_id,
          );

          if (childOrder && isFilledStatus(childOrder.orderStatus)) {
            await TradeHelpers.persistChildOrderId(store, tradeRow, childOrder.orderId);
            const tradedPrice = TradeHelpers.resolveChildPrice(
              childOrder,
              Number(tradeRow.entry_price),
            );
            const qty = childOrder.filledQty || tradeRow.quantity;

            await TradeHelpers.markEntered(
              store,
              audit,
              tradeRow,
              tradedPrice,
              qty,
              "monitorPendingEntries — S5 child order recovery",
            );
          }
        }
      }
    } catch (err: any) {
      await audit.error(LifecycleEvents.ERROR_OCCURRED, {
        action: "monitorPendingEntries",
        error: err.message,
      });
    }
  }

  async monitorEnteredTrades(
    store: StateStore,
    broker: BrokerPort,
    audit: AuditLogService,
    userId?: number,
  ): Promise<void> {
    try {
      const userFilter = userId ? ` AND user_id = ${userId}` : "";
      const enteredRes = await store.pg.query(
        `SELECT * FROM trades WHERE state = '${TradeState.ENTERED}'${userFilter}`,
      );
      if (enteredRes.rows.length === 0) return;

      const holdings = await broker.getHoldings();
      if (!Array.isArray(holdings)) return;

      const today = new Date().toDateString();

      for (const tradeRow of enteredRes.rows) {
        if (tradeRow.entered_at) {
          const enteredDate = new Date(tradeRow.entered_at).toDateString();
          if (enteredDate === today) continue;
        }

        if (tradeRow.sell_order_id) continue;

        const holding = holdings.find(
          (h) => String(h.tradingSymbol).toUpperCase() === String(tradeRow.symbol).toUpperCase(),
        );

        if (!holding || holding.totalQty <= 0) continue;

        const lastTradedPrice = Number(holding.lastTradedPrice);
        if (!lastTradedPrice || lastTradedPrice <= 0) continue;

        await store.pg.query(`UPDATE trades SET ltp = $1 WHERE id = $2 AND user_id = $3`, [
          lastTradedPrice,
          tradeRow.id,
          tradeRow.user_id,
        ]);

        const target = Number(tradeRow.target) || null;
        const sl = Number(tradeRow.sl_trigger) || null;

        const sellReason = TradeHelpers.shouldSell(lastTradedPrice, target, sl);
        if (!sellReason) continue;

        await TradeHelpers.placeSellAndClose(this.cfg, {
          store,
          broker,
          audit,
          tradeRow,
          exitPrice: lastTradedPrice,
          source: `monitorEnteredTrades — ${sellReason}`,
        });
      }
    } catch (err: any) {
      await audit.error(LifecycleEvents.ERROR_OCCURRED, {
        action: "monitorEnteredTrades",
        error: err?.message ?? String(err),
      });
    }
  }

  private async handleTriggeredEntry(
    store: StateStore,
    _broker: BrokerPort,
    audit: AuditLogService,
    tradeRow: any,
    regularOrders: BrokerOrder[],
  ): Promise<void> {
    const childOrder = TradeHelpers.findChildOrder(
      regularOrders,
      tradeRow.buy_order_id,
      tradeRow.broker_child_order_id,
    );

    if (!childOrder) {
      return;
    }

    await TradeHelpers.persistChildOrderId(store, tradeRow, childOrder.orderId);

    if (isFilledStatus(childOrder.orderStatus)) {
      const tradedPrice = TradeHelpers.resolveChildPrice(childOrder, Number(tradeRow.entry_price));
      const qty = childOrder.filledQty || tradeRow.quantity;

      await TradeHelpers.markEntered(
        store,
        audit,
        tradeRow,
        tradedPrice,
        qty,
        "monitorPendingEntries",
      );
    } else if (isRejectedOrCancelled(childOrder.orderStatus)) {
      const reason = childOrder.errorDescription || `Child order ${childOrder.orderStatus}`;
      await this.markCancelled(store, audit, tradeRow, reason);
    }
  }

  private async markCancelled(
    store: StateStore,
    audit: AuditLogService,
    tradeRow: any,
    reason: string,
  ): Promise<void> {
    await store.pg.query(
      `UPDATE trades SET state = '${TradeState.CANCELLED}' WHERE id = $1 AND user_id = $2`,
      [tradeRow.id, tradeRow.user_id],
    );

    await audit.warn(LifecycleEvents.ERROR_OCCURRED, {
      id: tradeRow.id,
      action: "monitorPendingEntries",
      reason,
    });

    await audit.notify(formatEntryCancelled({ symbol: tradeRow.symbol, reason }), "HTML");
  }
}

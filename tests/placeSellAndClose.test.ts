import { describe, expect, it } from "vitest";
import { TradeHelpers } from "../src/services/tradeHelpers";
import { AuditLogService } from "../src/services/auditLogService";
import { StateStore } from "../src/services/stateStore";
import type { BrokerPort, OrderResult } from "../src/modules/broker/brokerPort";

const cfg = {
  dhan: { clientId: "TEST" },
  apis: { activeTradesUrl: "http://test/active", closedTradesUrl: "http://test/closed" },
  postgres: { host: "", port: 5432, database: "", user: "", password: "" },
  telegram: { botToken: "tok", loggerChatId: "chat" },
  env: "development",
} as any;

class RejectingBroker implements BrokerPort {
  readonly broker = "groww";
  setToken(): void {}
  async resolveInstrument() {
    return { instrumentId: "RELIANCE", tradingSymbol: "RELIANCE" };
  }
  async placeEntryOrder(): Promise<OrderResult> {
    return { orderId: "GTT", orderStatus: "PENDING" };
  }
  async cancelEntryOrder(): Promise<void> {}
  async getEntryOrders() {
    return [];
  }
  async getOrders() {
    return [];
  }
  async placeMarketSell(): Promise<OrderResult> {
    return { orderId: "SELL_REJ", orderStatus: "REJECTED" };
  }
  async getHoldings() {
    return [];
  }
  async getPositions() {
    return [];
  }
  async getLtp() {
    return 0;
  }
  async validateSession() {
    return true;
  }
}

function createStore(trade: Record<string, any>) {
  const executedQueries: { sql: string; params: any[] }[] = [];
  const store = {
    pg: {
      query: async (sql: string, params: any[] = []) => {
        executedQueries.push({ sql, params });
        if (sql.includes("sell_order_id") && sql.includes("RETURNING")) {
          if (!trade.sell_order_id) {
            trade.sell_order_id = params[0];
            return { rows: [{ id: trade.id }] };
          }
          return { rows: [] };
        }
        if (sql.includes("SET sell_order_id = NULL")) {
          trade.sell_order_id = null;
          return { rows: [] };
        }
        if (sql.includes("SET sell_order_id")) {
          trade.sell_order_id = params[0];
          return { rows: [] };
        }
        if (sql.includes("SET state")) {
          trade.state = params[0];
          return { rows: [] };
        }
        return { rows: [] };
      },
    },
    queries: executedQueries,
  };
  return { store: store as unknown as StateStore, trade, executedQueries };
}

describe("placeSellAndClose", () => {
  it("leaves the trade ENTERED and clears sell_order_id when sell status is REJECTED", async () => {
    const trade = {
      id: 101,
      user_id: 1,
      state: "ENTERED",
      symbol: "RELIANCE",
      security_id: "RELIANCE",
      quantity: 2,
      entry_price: 2500,
      sell_order_id: null,
    };
    const { store, executedQueries } = createStore(trade);
    const audit = new AuditLogService();

    const result = await TradeHelpers.placeSellAndClose(cfg, {
      store,
      broker: new RejectingBroker(),
      audit,
      tradeRow: trade,
      exitPrice: 2600,
      source: "test",
    });

    expect(result.success).toBe(false);
    expect(trade.state).toBe("ENTERED");
    expect(trade.sell_order_id).toBeNull();
    expect(executedQueries.some((q) => q.sql.includes("INTO pnl_records"))).toBe(false);
    expect(executedQueries.some((q) => q.sql.includes("SET state"))).toBe(false);
  });
});

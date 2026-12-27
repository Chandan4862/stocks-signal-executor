import { AuditLogService } from "../../services/auditLogService";
import { GrowwService } from "../../services/growwService";
import type {
  BrokerHolding,
  BrokerOrder,
  BrokerPort,
  BrokerPosition,
  OrderResult,
  PlaceEntryOrderParams,
  PlaceMarketSellParams,
} from "./brokerPort";
import { normalizeOrderStatus } from "./normalize";
import { brokerOrderRef } from "./orderRef";

export class GrowwBrokerAdapter implements BrokerPort {
  readonly broker = "groww";

  constructor(private groww: GrowwService) {}

  setToken(token: string): void {
    this.groww.setToken(token);
  }

  async resolveInstrument(symbol: string) {
    const tradingSymbol = symbol.toUpperCase();
    if (!tradingSymbol) return null;
    return { instrumentId: tradingSymbol, tradingSymbol };
  }

  async placeEntryOrder(params: PlaceEntryOrderParams): Promise<OrderResult> {
    const referenceId = sanitizeGrowwRef(params.correlationId);
    const payload = await this.groww.createGtt({
      reference_id: referenceId,
      smart_order_type: "GTT",
      segment: "CASH",
      trading_symbol: params.tradingSymbol,
      quantity: params.quantity,
      trigger_price: params.triggerPrice.toFixed(2),
      trigger_direction: params.triggerDirection,
      order: {
        order_type: "LIMIT",
        price: params.price.toFixed(2),
        transaction_type: "BUY",
      },
      product_type: "CNC",
      exchange: "NSE",
      duration: "DAY",
    });

    const orderId = String(payload?.smart_order_id ?? "");
    if (!orderId) {
      throw new Error("Groww GTT create response missing smart_order_id");
    }
    return {
      orderId,
      orderStatus: normalizeGrowwGttStatus(payload),
    };
  }

  async cancelEntryOrder(orderId: string): Promise<void> {
    await this.groww.cancelGtt(orderId);
  }

  async getEntryOrders(): Promise<BrokerOrder[]> {
    const orders = await this.groww.listGtts();
    return orders.map(mapGrowwGtt);
  }

  async getOrders(): Promise<BrokerOrder[]> {
    const [orders, gtts] = await Promise.all([this.groww.listOrders(), this.groww.listGtts()]);
    const refToGtt = new Map<string, string>();
    for (const gtt of gtts) {
      if (gtt?.reference_id && gtt?.smart_order_id) {
        refToGtt.set(String(gtt.reference_id), String(gtt.smart_order_id));
      }
    }
    return orders.map((order) => {
      const mapped = mapGrowwOrder(order);
      const gttId = order?.order_reference_id
        ? refToGtt.get(String(order.order_reference_id))
        : undefined;
      if (gttId) mapped.parentOrderId = gttId;
      return mapped;
    });
  }

  async placeMarketSell(params: PlaceMarketSellParams): Promise<OrderResult> {
    const payload = await this.groww.placeOrder({
      trading_symbol: params.tradingSymbol,
      quantity: params.quantity,
      price: 0,
      validity: "DAY",
      exchange: "NSE",
      segment: "CASH",
      product: "CNC",
      order_type: "MARKET",
      transaction_type: "SELL",
      order_reference_id: sanitizeGrowwRef(params.correlationId),
    });

    return {
      orderId: String(payload?.groww_order_id ?? ""),
      orderStatus: normalizeOrderStatus(payload?.order_status),
    };
  }

  async getHoldings(): Promise<BrokerHolding[]> {
    const holdings = await this.groww.getHoldings();
    const symbols = holdings
      .map((h: any) => String(h.trading_symbol ?? "").toUpperCase())
      .filter(Boolean);

    let ltpMap: Record<string, number> = {};
    try {
      ltpMap = await this.fetchLtpMap(symbols);
    } catch {
      ltpMap = {};
    }

    return holdings.map((h: any) => {
      const symbol = String(h.trading_symbol ?? "").toUpperCase();
      const qty = Number(h.quantity ?? 0) + Number(h.t1_quantity ?? 0);
      return {
        securityId: symbol,
        tradingSymbol: symbol,
        totalQty: qty,
        avgCostPrice: Number(h.average_price ?? 0),
        lastTradedPrice: ltpMap[symbol],
      };
    });
  }

  async getPositions(): Promise<BrokerPosition[]> {
    const positions = await this.groww.getPositions();
    return positions.map((p: any) => ({
      tradingSymbol: p.trading_symbol,
      securityId: p.trading_symbol,
      quantity: p.quantity,
      ...p,
    }));
  }

  async getLtp(symbol: string): Promise<number | null> {
    const map = await this.fetchLtpMap([symbol]);
    const value = map[symbol.toUpperCase()];
    return value != null ? Number(value) : null;
  }

  async validateSession(): Promise<boolean> {
    return this.groww.validateToken();
  }

  private async fetchLtpMap(symbols: string[]): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (let i = 0; i < symbols.length; i += 50) {
      const chunk = symbols.slice(i, i + 50);
      const payload = await this.groww.getLtp(chunk);
      for (const [key, value] of Object.entries(payload)) {
        const symbol = key.replace(/^NSE_/, "").toUpperCase();
        out[symbol] = Number(value);
      }
    }
    return out;
  }
}

export function createGrowwAdapter(audit: AuditLogService): GrowwBrokerAdapter {
  return new GrowwBrokerAdapter(new GrowwService(audit));
}

export function growwReferenceForTrade(kind: "buy" | "sell", tradeId: number | string): string {
  return brokerOrderRef(kind, tradeId);
}

function sanitizeGrowwRef(correlationId: string): string {
  const cleaned = correlationId.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 20);
  if (cleaned.length >= 8) return cleaned;
  return cleaned.padEnd(8, "0");
}

function normalizeGrowwGttStatus(order: any): string {
  if (order?.triggered_at) return "TRIGGERED";
  const status = String(order?.status ?? "").toUpperCase();
  if (status === "ACTIVE") return "PENDING";
  if (status === "COMPLETED") return "TRIGGERED";
  return normalizeOrderStatus(status);
}

function mapGrowwGtt(order: any): BrokerOrder {
  return {
    orderId: String(order.smart_order_id ?? ""),
    orderStatus: normalizeGrowwGttStatus(order),
    parentOrderId: String(order.smart_order_id ?? ""),
    childOrderId: order.groww_order_id ? String(order.groww_order_id) : undefined,
    tradingSymbol: order.trading_symbol,
    instrumentId: order.trading_symbol,
    errorDescription: order.remark,
  };
}

function mapGrowwOrder(order: any): BrokerOrder {
  return {
    orderId: String(order.groww_order_id ?? ""),
    orderStatus: normalizeOrderStatus(order.order_status),
    parentOrderId: order.order_reference_id ? String(order.order_reference_id) : undefined,
    childOrderId: String(order.groww_order_id ?? ""),
    filledQty: order.filled_quantity != null ? Number(order.filled_quantity) : undefined,
    averageTradedPrice:
      order.average_fill_price != null ? Number(order.average_fill_price) : undefined,
    price: order.price != null ? Number(order.price) : undefined,
    tradingSymbol: order.trading_symbol,
    instrumentId: order.trading_symbol,
    errorDescription: order.remark,
  };
}

import { AuditLogService } from "../../services/auditLogService";
import { GrowwService } from "../../services/growwService";
import { BrokerApiError } from "./brokerApiError";
import type {
  BrokerHolding,
  BrokerOrder,
  BrokerPort,
  BrokerPosition,
  NormalizedOrderStatus,
  OrderResult,
  PlaceEntryOrderParams,
  PlaceMarketSellParams,
} from "./brokerPort";
import type { GrowwGtt, GrowwHolding, GrowwOrder, GrowwPosition } from "./growwTypes";
import { logUnknownOrderStatus, normalizeOrderStatus } from "./normalize";
import { logWarn } from "../../services/logger";
import { brokerOrderRef } from "./orderRef";

const REJECTED_PLACE_STATUSES = new Set(["REJECTED", "FAILED", "CANCELLED", "CANCELED", "EXPIRED"]);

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

    if (!payload.smart_order_id) {
      throw new Error("Groww GTT create response missing smart_order_id");
    }

    const rawStatus = String(payload.status ?? "").toUpperCase();
    if (REJECTED_PLACE_STATUSES.has(rawStatus)) {
      throw new BrokerApiError({
        message: `Groww GTT create ${rawStatus}: ${payload.remark || payload.smart_order_id}`,
        broker: "groww",
        brokerMessage: payload.remark,
        responseBody: payload,
      });
    }

    return {
      orderId: payload.smart_order_id,
      orderStatus: normalizeGrowwGttStatus(payload),
    };
  }

  async cancelEntryOrder(orderId: string): Promise<void> {
    await this.groww.cancelGtt(orderId);
  }

  async getEntryOrders(): Promise<BrokerOrder[]> {
    const orders = await this.groww.listGtts();
    return orders.map((order) => {
      logUnknownOrderStatus("groww", order.status);
      return mapGrowwGtt(order);
    });
  }

  async getOrders(): Promise<BrokerOrder[]> {
    const [orders, gtts] = await Promise.all([this.groww.listOrders(), this.groww.listGtts()]);
    const refToGtt = new Map<string, string>();
    for (const gtt of gtts) {
      if (gtt.reference_id && gtt.smart_order_id) {
        refToGtt.set(gtt.reference_id, gtt.smart_order_id);
      }
    }
    const mapped: BrokerOrder[] = [];
    for (const order of orders) {
      logUnknownOrderStatus("groww", order.order_status);
      const mappedOrder = mapGrowwOrder(order);
      const ref = order.order_reference_id;
      let gttId = ref ? refToGtt.get(ref) : undefined;

      if (!gttId && ref) {
        try {
          await this.groww.getOrderByReference(ref);
        } catch {
          // Last-resort lookup failed; keep the original parent reference.
        }
      }

      if (gttId) mappedOrder.parentOrderId = gttId;
      mapped.push(mappedOrder);
    }
    return mapped;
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

    logUnknownOrderStatus("groww", payload.order_status);
    const rawStatus = String(payload.order_status ?? "").toUpperCase();
    if (REJECTED_PLACE_STATUSES.has(rawStatus)) {
      throw new BrokerApiError({
        message: `Groww sell ${rawStatus}: ${payload.remark || payload.groww_order_id}`,
        broker: "groww",
        brokerMessage: payload.remark,
        responseBody: payload,
      });
    }

    const orderStatus = normalizeOrderStatus(payload.order_status);
    if (!isAcceptedSellStatus(orderStatus)) {
      throw new BrokerApiError({
        message: `Groww sell was not accepted: ${payload.order_status}`,
        broker: "groww",
        responseBody: payload,
      });
    }

    return {
      orderId: payload.groww_order_id,
      orderStatus,
    };
  }

  async getHoldings(): Promise<BrokerHolding[]> {
    const holdings = await this.groww.getHoldings();
    const symbols = holdings.map((h) => h.trading_symbol.toUpperCase()).filter(Boolean);
    const ltpMap = await this.fetchLtpMap(symbols);

    return holdings.map((holding) => mapGrowwHolding(holding, ltpMap));
  }

  async getPositions(): Promise<BrokerPosition[]> {
    const positions = await this.groww.getPositions();
    return positions.map(mapGrowwPosition);
  }

  async getLtp(symbol: string): Promise<number> {
    const map = await this.fetchLtpMap([symbol]);
    const value = map[symbol.toUpperCase()];
    if (!Number.isFinite(value) || value <= 0) {
      throw new BrokerApiError({
        message: `Groww LTP unavailable for ${symbol}`,
        broker: "groww",
      });
    }
    return value;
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

function isAcceptedSellStatus(status: NormalizedOrderStatus): boolean {
  return status === "PENDING" || status === "FILLED";
}

function normalizeGrowwGttStatus(order: GrowwGtt): BrokerOrder["orderStatus"] {
  if (order.triggered_at) return "TRIGGERED";
  const status = String(order.status ?? "").toUpperCase();
  if (status === "ACTIVE") return "PENDING";
  if (status === "COMPLETED") return "TRIGGERED";
  return normalizeOrderStatus(status);
}

function mapGrowwGtt(order: GrowwGtt): BrokerOrder {
  return {
    orderId: order.smart_order_id,
    orderStatus: normalizeGrowwGttStatus(order),
    parentOrderId: order.smart_order_id,
    childOrderId: order.groww_order_id ?? "",
    filledQty: 0,
    averageTradedPrice: 0,
    price: Number(order.trigger_price) || 0,
    tradingSymbol: order.trading_symbol,
    instrumentId: order.trading_symbol,
    errorDescription: order.remark ?? "",
  };
}

function mapGrowwOrder(order: GrowwOrder): BrokerOrder {
  return {
    orderId: order.groww_order_id,
    orderStatus: normalizeOrderStatus(order.order_status),
    parentOrderId: order.order_reference_id ?? "",
    childOrderId: order.groww_order_id,
    filledQty: Number(order.filled_quantity) || 0,
    averageTradedPrice: Number(order.average_fill_price) || 0,
    price: Number(order.price) || 0,
    tradingSymbol: order.trading_symbol,
    instrumentId: order.trading_symbol,
    errorDescription: order.remark ?? "",
  };
}

function mapGrowwHolding(holding: GrowwHolding, ltpMap: Record<string, number>): BrokerHolding {
  const symbol = holding.trading_symbol.toUpperCase();
  const rawLtp = ltpMap[symbol];
  let lastTradedPrice = Number(rawLtp);
  if (!Number.isFinite(lastTradedPrice) || lastTradedPrice <= 0) {
    logWarn(`Groww holding ${symbol} is missing lastTradedPrice`);
    lastTradedPrice = 0;
  }

  const quantity = Number(holding.quantity ?? 0);
  const t1Quantity = Number(holding.t1_quantity ?? 0);
  const totalQty = quantity === 0 && t1Quantity > 0 ? t1Quantity : quantity;

  return {
    securityId: symbol,
    tradingSymbol: symbol,
    totalQty,
    avgCostPrice: Number(holding.average_price ?? 0),
    lastTradedPrice,
  };
}

function mapGrowwPosition(position: GrowwPosition): BrokerPosition {
  return {
    tradingSymbol: position.trading_symbol,
    securityId: position.trading_symbol,
    quantity: Number(position.quantity) || 0,
  };
}

import type { AppConfig } from "../../config/schema";
import { DhanApiError, DhanService } from "../../services/dhanService";
import { InstrumentLookupService } from "../../services/instrumentLookupService";
import { AuditLogService } from "../../services/auditLogService";
import { BrokerApiError } from "./brokerApiError";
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

export class DhanBrokerAdapter implements BrokerPort {
  readonly broker = "dhan";

  constructor(
    private dhan: DhanService,
    private instrumentLookup: InstrumentLookupService,
    private clientId: string,
  ) {}

  setToken(token: string): void {
    this.dhan.setToken(token);
  }

  async resolveInstrument(symbol: string) {
    const securityId = await this.instrumentLookup.resolveSecurityId(symbol);
    if (!securityId) return null;
    return { instrumentId: securityId, tradingSymbol: symbol.toUpperCase() };
  }

  async placeEntryOrder(params: PlaceEntryOrderParams): Promise<OrderResult> {
    try {
      const res = await this.dhan.placeForeverOrder({
        dhanClientId: this.clientId,
        correlationId: params.correlationId.slice(0, 30),
        orderFlag: "SINGLE",
        transactionType: "BUY",
        exchangeSegment: "NSE_EQ",
        productType: "CNC",
        orderType: "LIMIT",
        validity: "DAY",
        securityId: params.instrumentId,
        quantity: params.quantity,
        price: params.price,
        triggerPrice: params.triggerPrice,
      });
      return { orderId: res.orderId, orderStatus: normalizeOrderStatus(res.orderStatus) };
    } catch (err) {
      throw wrapDhanError(err);
    }
  }

  async cancelEntryOrder(orderId: string): Promise<void> {
    try {
      await this.dhan.cancelForeverOrder(orderId);
    } catch (err) {
      throw wrapDhanError(err);
    }
  }

  async getEntryOrders(): Promise<BrokerOrder[]> {
    try {
      const orders = await this.dhan.getForeverOrders();
      return orders.map(mapDhanEntryOrder);
    } catch (err) {
      throw wrapDhanError(err);
    }
  }

  async getOrders(): Promise<BrokerOrder[]> {
    try {
      const orders = await this.dhan.getOrders();
      return orders.map(mapDhanRegularOrder);
    } catch (err) {
      throw wrapDhanError(err);
    }
  }

  async placeMarketSell(params: PlaceMarketSellParams): Promise<OrderResult> {
    try {
      const res = await this.dhan.placeOrder({
        dhanClientId: this.clientId,
        correlationId: params.correlationId.slice(0, 30),
        transactionType: "SELL",
        exchangeSegment: "NSE_EQ",
        productType: "CNC",
        orderType: "MARKET",
        validity: "DAY",
        securityId: params.instrumentId,
        quantity: params.quantity,
      });
      return { orderId: res.orderId, orderStatus: normalizeOrderStatus(res.orderStatus) };
    } catch (err) {
      throw wrapDhanError(err);
    }
  }

  async getHoldings(): Promise<BrokerHolding[]> {
    try {
      const holdings = await this.dhan.getHoldings();
      return holdings.map((h: any) => ({
        securityId: String(h.securityId ?? ""),
        tradingSymbol: String(h.tradingSymbol ?? ""),
        totalQty: Number(h.totalQty ?? 0),
        avgCostPrice: Number(h.avgCostPrice ?? 0),
        lastTradedPrice: h.lastTradedPrice != null ? Number(h.lastTradedPrice) : undefined,
      }));
    } catch (err) {
      throw wrapDhanError(err);
    }
  }

  async getPositions(): Promise<BrokerPosition[]> {
    try {
      return await this.dhan.getPositions();
    } catch (err) {
      throw wrapDhanError(err);
    }
  }

  async validateSession(): Promise<boolean> {
    return this.dhan.validateToken();
  }
}

export function createDhanAdapter(opts: {
  cfg: AppConfig;
  audit: AuditLogService;
  instrumentLookup: InstrumentLookupService;
  clientId: string;
}): DhanBrokerAdapter {
  const dhan = new DhanService({ ...opts.cfg, dhan: { clientId: opts.clientId } }, opts.audit);
  return new DhanBrokerAdapter(dhan, opts.instrumentLookup, opts.clientId);
}

function mapDhanEntryOrder(order: any): BrokerOrder {
  return {
    orderId: String(order.orderId ?? ""),
    orderStatus: normalizeOrderStatus(order.orderStatus),
    parentOrderId: String(order.orderId ?? ""),
    filledQty: order.filledQty != null ? Number(order.filledQty) : undefined,
    averageTradedPrice:
      order.averageTradedPrice != null ? Number(order.averageTradedPrice) : undefined,
    price: order.price != null ? Number(order.price) : undefined,
    tradingSymbol: order.tradingSymbol,
    instrumentId: order.securityId != null ? String(order.securityId) : undefined,
    errorDescription: order.omsErrorDescription,
  };
}

function mapDhanRegularOrder(order: any): BrokerOrder {
  return {
    orderId: String(order.orderId ?? ""),
    orderStatus: normalizeOrderStatus(order.orderStatus),
    parentOrderId: order.algoId != null ? String(order.algoId) : undefined,
    childOrderId: String(order.orderId ?? ""),
    filledQty: order.filledQty != null ? Number(order.filledQty) : undefined,
    averageTradedPrice:
      order.averageTradedPrice != null ? Number(order.averageTradedPrice) : undefined,
    price: order.price != null ? Number(order.price) : undefined,
    tradingSymbol: order.tradingSymbol,
    instrumentId: order.securityId != null ? String(order.securityId) : undefined,
    errorDescription: order.omsErrorDescription,
  };
}

function wrapDhanError(err: unknown): never {
  if (err instanceof BrokerApiError) throw err;
  if (err instanceof DhanApiError) {
    throw new BrokerApiError({
      message: err.message,
      broker: "dhan",
      httpStatus: err.httpStatus,
      errorCode: err.dhanErrorCode,
      brokerMessage: err.dhanMessage,
      requestBody: err.requestBody,
      responseBody: err.responseBody,
      retryable: err.httpStatus === 429 || err.dhanErrorCode === "DH-904",
      authExpired: err.httpStatus === 401 || err.httpStatus === 403 || err.dhanErrorCode === "DH-901",
    });
  }
  throw err;
}

import type { AppConfig } from "../../config/schema";
import {
  DhanApiError,
  DhanService,
  type DhanForeverOrder,
  type DhanHolding,
  type DhanOrder,
  type DhanPosition,
} from "../../services/dhanService";
import { InstrumentLookupService } from "../../services/instrumentLookupService";
import { AuditLogService } from "../../services/auditLogService";
import { logWarn } from "../../services/logger";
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
import { logUnknownOrderStatus, normalizeOrderStatus } from "./normalize";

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
      return orders.map((order) => {
        logUnknownOrderStatus("dhan", order.orderStatus);
        return mapDhanEntryOrder(order);
      });
    } catch (err) {
      throw wrapDhanError(err);
    }
  }

  async getOrders(): Promise<BrokerOrder[]> {
    try {
      const orders = await this.dhan.getOrders();
      return orders.map((order) => {
        logUnknownOrderStatus("dhan", order.orderStatus);
        return mapDhanRegularOrder(order);
      });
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
      return holdings.map(mapDhanHolding);
    } catch (err) {
      throw wrapDhanError(err);
    }
  }

  async getPositions(): Promise<BrokerPosition[]> {
    try {
      const positions = await this.dhan.getPositions();
      return positions.map(mapDhanPosition);
    } catch (err) {
      throw wrapDhanError(err);
    }
  }

  async getLtp(symbol: string): Promise<number> {
    const holdings = await this.getHoldings();
    const match = holdings.find((h) => h.tradingSymbol.toUpperCase() === symbol.toUpperCase());
    if (!match || match.lastTradedPrice <= 0) {
      throw new BrokerApiError({
        message: `Dhan LTP unavailable for ${symbol}`,
        broker: "dhan",
      });
    }
    return match.lastTradedPrice;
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

function mapDhanEntryOrder(order: DhanForeverOrder): BrokerOrder {
  return {
    orderId: order.orderId,
    orderStatus: normalizeOrderStatus(order.orderStatus),
    parentOrderId: order.orderId,
    childOrderId: "",
    filledQty: order.filledQty,
    averageTradedPrice: order.averageTradedPrice,
    price: order.price,
    tradingSymbol: order.tradingSymbol,
    instrumentId: order.securityId,
    errorDescription: order.omsErrorDescription,
  };
}

function mapDhanRegularOrder(order: DhanOrder): BrokerOrder {
  return {
    orderId: order.orderId,
    orderStatus: normalizeOrderStatus(order.orderStatus),
    parentOrderId: order.algoId,
    childOrderId: order.orderId,
    filledQty: order.filledQty,
    averageTradedPrice: order.averageTradedPrice,
    price: order.price,
    tradingSymbol: order.tradingSymbol,
    instrumentId: order.securityId,
    errorDescription: order.omsErrorDescription,
  };
}

function mapDhanHolding(holding: DhanHolding): BrokerHolding {
  let lastTradedPrice = holding.lastTradedPrice;
  if (!Number.isFinite(lastTradedPrice) || lastTradedPrice <= 0) {
    logWarn(`Dhan holding ${holding.tradingSymbol} is missing lastTradedPrice`);
    lastTradedPrice = 0;
  }
  return {
    securityId: holding.securityId,
    tradingSymbol: holding.tradingSymbol,
    totalQty: holding.totalQty,
    avgCostPrice: holding.avgCostPrice,
    lastTradedPrice,
  };
}

function mapDhanPosition(position: DhanPosition): BrokerPosition {
  return {
    tradingSymbol: position.tradingSymbol,
    securityId: position.securityId,
    quantity: position.netQty,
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
      authExpired:
        err.httpStatus === 401 || err.httpStatus === 403 || err.dhanErrorCode === "DH-901",
    });
  }
  throw err;
}

/**
 * Broker-neutral trading port and session lifecycle.
 * Trade services depend on BrokerPort only. Auth lives on BrokerSession
 * so later brokers can add session modes without changing the state machine.
 */

export type BrokerCode = string;
export type SessionMode = string;
export type NormalizedOrderStatus =
  | "PENDING"
  | "TRIGGERED"
  | "FILLED"
  | "REJECTED"
  | "CANCELLED"
  | "EXPIRED";

export interface PlaceEntryOrderParams {
  correlationId: string;
  instrumentId: string;
  tradingSymbol: string;
  quantity: number;
  price: number;
  triggerPrice: number;
  triggerDirection: "UP" | "DOWN";
  lastPrice: number;
}

export interface PlaceMarketSellParams {
  correlationId: string;
  instrumentId: string;
  tradingSymbol: string;
  quantity: number;
}

export interface OrderResult {
  orderId: string;
  orderStatus: NormalizedOrderStatus;
}

export interface BrokerOrder {
  orderId: string;
  orderStatus: NormalizedOrderStatus;
  parentOrderId: string;
  childOrderId: string;
  filledQty: number;
  averageTradedPrice: number;
  price: number;
  tradingSymbol: string;
  instrumentId: string;
  errorDescription: string;
}

export interface BrokerHolding {
  securityId: string;
  tradingSymbol: string;
  totalQty: number;
  avgCostPrice: number;
  lastTradedPrice: number;
}

export interface BrokerPosition {
  tradingSymbol: string;
  securityId: string;
  quantity: number;
}

export interface BrokerPort {
  readonly broker: BrokerCode;
  setToken(token: string): void;
  resolveInstrument(
    symbol: string,
  ): Promise<{ instrumentId: string; tradingSymbol: string } | null>;
  placeEntryOrder(params: PlaceEntryOrderParams): Promise<OrderResult>;
  cancelEntryOrder(orderId: string): Promise<void>;
  getEntryOrders(): Promise<BrokerOrder[]>;
  getOrders(): Promise<BrokerOrder[]>;
  placeMarketSell(params: PlaceMarketSellParams): Promise<OrderResult>;
  getHoldings(): Promise<BrokerHolding[]>;
  getPositions(): Promise<BrokerPosition[]>;
  getLtp(symbol: string): Promise<number>;
  validateSession(): Promise<boolean>;
}

export type SessionEnsureResult =
  | { status: "ready"; token: string; expiresAt?: Date }
  | { status: "user_action_required"; action: string; hint: string };

export interface SessionVerifyResult {
  valid: boolean;
  accountId?: string;
}

export interface BrokerSession {
  readonly broker: BrokerCode;
  readonly sessionMode: SessionMode;
  ensureSession(user: {
    id: number;
    broker?: string | null;
    dhan_client_id?: string | null;
    broker_account_id?: string | null;
    dhan_credentials_enc?: Buffer | null;
    dhan_credentials_iv?: Buffer | null;
  }): Promise<SessionEnsureResult>;
  validateSession(token: string): Promise<boolean>;
  verifySession?(token: string): Promise<SessionVerifyResult>;
  renewSession?(
    token: string,
    user: { id: number; dhan_client_id?: string | null },
  ): Promise<SessionEnsureResult>;
}

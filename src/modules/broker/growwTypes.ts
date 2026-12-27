/**
 * Raw Groww Trade API types matching official curl docs:
 * https://groww.in/trade-api/docs/curl
 */

export interface GrowwEnvelope<T> {
  status: "SUCCESS" | "FAILURE";
  payload: T;
  error?: {
    code: string;
    message: string;
    metadata: unknown;
  };
}

export interface GrowwTokenResponse {
  token: string;
  tokenRefId: string;
  sessionName: string;
  expiry: string;
  isActive: boolean;
}

export interface GrowwUserDetail {
  vendor_user_id: string;
  ucc: string;
  nse_enabled: boolean;
  bse_enabled: boolean;
  ddpi_enabled: boolean;
  active_segments: string[];
}

export interface GrowwCreateGttRequest {
  reference_id: string;
  smart_order_type: "GTT";
  segment: "CASH";
  trading_symbol: string;
  quantity: number;
  trigger_price: string;
  trigger_direction: "UP" | "DOWN";
  order: {
    order_type: "LIMIT";
    price: string;
    transaction_type: "BUY";
  };
  product_type: "CNC";
  exchange: "NSE";
  duration: "DAY";
}

export interface GrowwGtt {
  smart_order_id: string;
  smart_order_type: string;
  status: string;
  trading_symbol: string;
  exchange?: string;
  quantity?: number;
  product_type?: string;
  duration?: string;
  trigger_price?: string;
  trigger_direction?: string;
  reference_id?: string;
  triggered_at?: string | null;
  remark?: string;
  groww_order_id?: string;
}

export interface GrowwGttListPayload {
  orders: GrowwGtt[];
}

export interface GrowwCancelGttResult {
  smart_order_id: string;
  smart_order_type: string;
  status: string;
}

export interface GrowwPlaceOrderRequest {
  trading_symbol: string;
  quantity: number;
  price: number;
  validity: "DAY";
  exchange: "NSE";
  segment: "CASH";
  product: "CNC";
  order_type: "MARKET" | "LIMIT";
  transaction_type: "BUY" | "SELL";
  order_reference_id: string;
}

export interface GrowwPlaceOrderResult {
  groww_order_id: string;
  order_status: string;
  order_reference_id: string;
  remark: string;
}

export interface GrowwOrder {
  groww_order_id: string;
  trading_symbol: string;
  order_status: string;
  remark: string;
  quantity: number;
  price: number;
  trigger_price: number;
  filled_quantity: number;
  remaining_quantity: number;
  average_fill_price: number;
  deliverable_quantity: number;
  amo_status: string;
  validity: string;
  exchange: string;
  order_type: string;
  transaction_type: string;
  segment: string;
  product: string;
  created_at: string;
  exchange_time: string;
  trade_date: string;
  order_reference_id: string;
}

export interface GrowwOrderListPayload {
  order_list: GrowwOrder[];
}

export interface GrowwOrderStatus {
  groww_order_id: string;
  order_status: string;
  remark: string;
  filled_quantity: number;
  order_reference_id: string;
}

export interface GrowwHolding {
  isin: string;
  trading_symbol: string;
  quantity: number;
  average_price: number;
  pledge_quantity: number;
  demat_locked_quantity: number;
  groww_locked_quantity: number;
  repledge_quantity: number;
  t1_quantity: number;
  demat_free_quantity: number;
  corporate_action_additional_quantity: number;
  active_demat_transfer_quantity: number;
}

export interface GrowwHoldingsPayload {
  holdings: GrowwHolding[];
}

export interface GrowwPosition {
  trading_symbol: string;
  credit_quantity: number;
  credit_price: number;
  debit_quantity: number;
  debit_price: number;
  carry_forward_credit_quantity: number;
  carry_forward_credit_price: number;
  carry_forward_debit_quantity: number;
  carry_forward_debit_price: number;
  exchange: string;
  symbol_isin: string;
  quantity: number;
  product: string;
  net_carry_forward_quantity: number;
  net_price: number;
  net_carry_forward_price: number;
  realised_pnl: number;
}

export interface GrowwPositionsPayload {
  positions: GrowwPosition[];
}

export interface GrowwLtpMap {
  [exchangeSymbol: string]: number;
}

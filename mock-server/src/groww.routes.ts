/*
  Groww Trade API mock routes.
  In-memory simulation of token, GTT, orders, holdings, positions, and LTP.
  Response payloads match src/modules/broker/growwTypes.ts.
*/

import { Router } from "express";

interface GrowwGtt {
  smart_order_id: string;
  smart_order_type: string;
  status: string;
  trading_symbol: string;
  exchange: string;
  quantity: number;
  product_type: string;
  duration: string;
  trigger_price: string;
  trigger_direction: string;
  reference_id: string;
  triggered_at: string | null;
  remark: string;
  groww_order_id: string;
}

interface GrowwOrder {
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

interface GrowwHolding {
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

const DEFAULT_LTP = 100;
const ORDER_REMARK = "Order placed successfully";

const gtts: GrowwGtt[] = [];
const orders: GrowwOrder[] = [];
const holdings: GrowwHolding[] = [];
const ltpBySymbol = new Map<string, number>();
let seq = 1;

function ok(payload: unknown) {
  return { status: "SUCCESS", payload };
}

function nowIso(): string {
  return new Date().toISOString();
}

function today(): string {
  return nowIso().slice(0, 10);
}

function mockIsin(symbol: string): string {
  const cleaned = symbol
    .replace(/[^A-Z0-9]/gi, "")
    .toUpperCase()
    .slice(0, 9);
  return `INE${cleaned.padEnd(9, "0")}`;
}

function positivePrice(value: unknown, fallback = DEFAULT_LTP): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function findHolding(symbol: string): GrowwHolding | undefined {
  const key = symbol.toUpperCase();
  return holdings.find((h) => h.trading_symbol.toUpperCase() === key);
}

function upsertHolding(symbol: string, quantity: number, averagePrice: number): void {
  const tradingSymbol = symbol.toUpperCase();
  const existing = findHolding(tradingSymbol);
  if (existing) {
    const totalCost = existing.average_price * existing.quantity + averagePrice * quantity;
    existing.quantity += quantity;
    existing.demat_free_quantity += quantity;
    existing.average_price = existing.quantity > 0 ? totalCost / existing.quantity : averagePrice;
  } else {
    holdings.push({
      isin: mockIsin(tradingSymbol),
      trading_symbol: tradingSymbol,
      quantity,
      average_price: averagePrice,
      pledge_quantity: 0,
      demat_locked_quantity: 0,
      groww_locked_quantity: 0,
      repledge_quantity: 0,
      t1_quantity: 0,
      demat_free_quantity: quantity,
      corporate_action_additional_quantity: 0,
      active_demat_transfer_quantity: 0,
    });
  }
  if (!ltpBySymbol.has(tradingSymbol)) {
    ltpBySymbol.set(tradingSymbol, positivePrice(averagePrice) * 1.02);
  }
}

function reduceHolding(symbol: string, quantity: number): void {
  const holding = findHolding(symbol);
  if (!holding) return;
  holding.quantity = Math.max(0, holding.quantity - quantity);
  holding.demat_free_quantity = Math.max(0, holding.demat_free_quantity - quantity);
  if (holding.quantity <= 0 && holding.t1_quantity <= 0) {
    const idx = holdings.indexOf(holding);
    if (idx >= 0) holdings.splice(idx, 1);
    ltpBySymbol.delete(holding.trading_symbol.toUpperCase());
  }
}

function buildOrder(params: {
  growwOrderId: string;
  tradingSymbol: string;
  quantity: number;
  price: number;
  transactionType: string;
  orderReferenceId: string;
  orderType?: string;
  triggerPrice?: number;
}): GrowwOrder {
  const quantity = Number(params.quantity) || 0;
  const price = Number(params.price) || 0;
  const ts = nowIso();
  return {
    groww_order_id: params.growwOrderId,
    trading_symbol: params.tradingSymbol,
    order_status: "EXECUTED",
    remark: ORDER_REMARK,
    quantity,
    price,
    trigger_price: Number(params.triggerPrice) || 0,
    filled_quantity: quantity,
    remaining_quantity: 0,
    average_fill_price: price,
    deliverable_quantity: quantity,
    amo_status: "NA",
    validity: "DAY",
    exchange: "NSE",
    order_type: params.orderType || "MARKET",
    transaction_type: params.transactionType,
    segment: "CASH",
    product: "CNC",
    created_at: ts,
    exchange_time: ts,
    trade_date: today(),
    order_reference_id: params.orderReferenceId,
  };
}

export function resetGrowwState(): void {
  gtts.length = 0;
  orders.length = 0;
  holdings.length = 0;
  ltpBySymbol.clear();
  seq = 1;
}

export function dumpGrowwState() {
  return {
    gtts: [...gtts],
    orders: [...orders],
    holdings: [...holdings],
    ltp: Object.fromEntries(ltpBySymbol),
  };
}

const router = Router();

router.post("/v1/token/api/access", (_req, res) => {
  res.json({
    token: "groww-mock-token",
    tokenRefId: "ref-mock",
    sessionName: "mock",
    expiry: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    isActive: true,
  });
});

router.get("/v1/user/detail", (_req, res) => {
  res.json(
    ok({
      vendor_user_id: "mock-user",
      ucc: "MOCK01",
      nse_enabled: true,
      bse_enabled: true,
      ddpi_enabled: true,
      active_segments: ["CASH"],
    }),
  );
});

router.post("/v1/order-advance/create", (req, res) => {
  const id = `gtt_mock_${seq++}`;
  const gtt: GrowwGtt = {
    smart_order_id: id,
    smart_order_type: req.body.smart_order_type || "GTT",
    status: "ACTIVE",
    trading_symbol: String(req.body.trading_symbol || "").toUpperCase(),
    exchange: req.body.exchange || "NSE",
    quantity: Number(req.body.quantity) || 1,
    product_type: req.body.product_type || "CNC",
    duration: req.body.duration || "DAY",
    trigger_price: String(req.body.trigger_price ?? "0"),
    trigger_direction: req.body.trigger_direction || "UP",
    reference_id: String(req.body.reference_id || ""),
    triggered_at: null,
    remark: ORDER_REMARK,
    groww_order_id: "",
  };
  gtts.push(gtt);
  res.status(201).json(ok(gtt));
});

router.get("/v1/order-advance/list", (req, res) => {
  const status = String(req.query.status || "ACTIVE").toUpperCase();
  const page = Number(req.query.page || 0);
  const pageSize = Number(req.query.page_size || 50);
  const filtered = gtts.filter((g) => g.status === status);
  const start = page * pageSize;
  res.json(ok({ orders: filtered.slice(start, start + pageSize) }));
});

router.get("/v1/order-advance/status/:segment/:type/internal/:id", (req, res) => {
  const gtt = gtts.find((g) => g.smart_order_id === req.params.id);
  if (!gtt) {
    res.status(404).json({ status: "FAILURE", error: { code: "GA004", message: "Not found" } });
    return;
  }
  res.json(ok(gtt));
});

router.post("/v1/order-advance/cancel/:segment/:type/:id", (req, res) => {
  const gtt = gtts.find((g) => g.smart_order_id === req.params.id);
  if (gtt) gtt.status = "CANCELLED";
  res
    .status(202)
    .json(ok({ smart_order_id: req.params.id, smart_order_type: "GTT", status: "CANCELLED" }));
});

router.post("/v1/order/create", (req, res) => {
  const id = `GMKMOCK${seq++}`;
  const tradingSymbol = String(req.body.trading_symbol || "").toUpperCase();
  const quantity = Number(req.body.quantity) || 1;
  const price = positivePrice(
    req.body.price,
    findHolding(tradingSymbol)?.average_price || DEFAULT_LTP,
  );
  const transactionType = String(req.body.transaction_type || "BUY").toUpperCase();
  const order = buildOrder({
    growwOrderId: id,
    tradingSymbol,
    quantity,
    price,
    transactionType,
    orderReferenceId: String(req.body.order_reference_id || ""),
    orderType: req.body.order_type || "MARKET",
  });
  orders.push(order);

  if (transactionType === "SELL") {
    reduceHolding(tradingSymbol, quantity);
  } else if (transactionType === "BUY") {
    upsertHolding(tradingSymbol, quantity, price);
  }

  res.json(
    ok({
      groww_order_id: id,
      order_status: "EXECUTED",
      order_reference_id: order.order_reference_id,
      remark: ORDER_REMARK,
    }),
  );
});

router.get("/v1/order/list", (req, res) => {
  const page = Number(req.query.page || 0);
  const pageSize = Number(req.query.page_size || 100);
  const start = page * pageSize;
  res.json(ok({ order_list: orders.slice(start, start + pageSize) }));
});

router.get("/v1/order/status/reference/:ref", (req, res) => {
  const order = orders.find((o) => o.order_reference_id === req.params.ref);
  if (!order) {
    res.status(404).json({ status: "FAILURE", error: { code: "GA004", message: "Not found" } });
    return;
  }
  res.json(
    ok({
      groww_order_id: order.groww_order_id,
      order_status: order.order_status,
      remark: order.remark,
      filled_quantity: order.filled_quantity,
      order_reference_id: order.order_reference_id,
    }),
  );
});

router.get("/v1/holdings/user", (_req, res) => {
  res.json(ok({ holdings }));
});

router.get("/v1/positions/user", (_req, res) => {
  res.json(ok({ positions: [] }));
});

router.get("/v1/live-data/ltp", (req, res) => {
  const symbols = String(req.query.exchange_symbols || "")
    .split(",")
    .filter(Boolean);
  const payload: Record<string, number> = {};
  for (const key of symbols) {
    const symbol = key.replace(/^NSE_/, "").toUpperCase();
    const holding = findHolding(symbol);
    const stored = ltpBySymbol.get(symbol);
    payload[key] = positivePrice(stored ?? holding?.average_price, DEFAULT_LTP);
  }
  res.json(ok(payload));
});

router.post("/admin/groww/trigger/:id", (req, res) => {
  const gtt = gtts.find((g) => g.smart_order_id === req.params.id);
  if (!gtt) {
    res.status(404).json({ error: "GTT not found" });
    return;
  }
  gtt.status = "COMPLETED";
  gtt.triggered_at = nowIso();
  const childId = `GMKMOCK${seq++}`;
  const fillPrice = positivePrice(gtt.trigger_price);
  gtt.groww_order_id = childId;
  orders.push(
    buildOrder({
      growwOrderId: childId,
      tradingSymbol: gtt.trading_symbol,
      quantity: gtt.quantity,
      price: fillPrice,
      transactionType: "BUY",
      orderReferenceId: gtt.reference_id,
      orderType: "LIMIT",
      triggerPrice: fillPrice,
    }),
  );
  upsertHolding(gtt.trading_symbol, gtt.quantity, fillPrice);
  ltpBySymbol.set(gtt.trading_symbol.toUpperCase(), fillPrice * 1.02);
  res.json({ triggered: true, childOrderId: childId });
});

router.post("/admin/groww/holding-ltp", (req, res) => {
  const symbol = String(req.body.tradingSymbol || req.body.trading_symbol || "").toUpperCase();
  const lastTradedPrice = Number(req.body.lastTradedPrice);
  if (!symbol || !Number.isFinite(lastTradedPrice) || lastTradedPrice <= 0) {
    res.status(400).json({ error: "tradingSymbol and positive lastTradedPrice are required" });
    return;
  }
  ltpBySymbol.set(symbol, lastTradedPrice);
  res.json({ updated: true, symbol, lastTradedPrice });
});

export default router;

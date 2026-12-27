/*
  Groww Trade API mock routes.
  Minimal in-memory simulation of token, GTT, orders, holdings, and LTP.
*/

import { Router } from "express";

interface GrowwGtt {
  smart_order_id: string;
  status: string;
  trading_symbol: string;
  quantity: number;
  trigger_price: string;
  trigger_direction: string;
  reference_id: string;
  triggered_at: string | null;
}

interface GrowwOrder {
  groww_order_id: string;
  order_status: string;
  trading_symbol: string;
  quantity: number;
  filled_quantity: number;
  average_fill_price: number;
  price: number;
  transaction_type: string;
  order_reference_id: string;
}

const gtts: GrowwGtt[] = [];
const orders: GrowwOrder[] = [];
const holdings: any[] = [];
let seq = 1;

function ok(payload: unknown) {
  return { status: "SUCCESS", payload };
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
    status: "ACTIVE",
    trading_symbol: req.body.trading_symbol,
    quantity: req.body.quantity,
    trigger_price: String(req.body.trigger_price),
    trigger_direction: req.body.trigger_direction,
    reference_id: req.body.reference_id,
    triggered_at: null,
  };
  gtts.push(gtt);
  res.status(201).json(ok(gtt));
});

router.get("/v1/order-advance/list", (_req, res) => {
  res.json(ok({ orders: gtts }));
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
  res.status(202).json(ok({ smart_order_id: req.params.id, smart_order_type: "GTT", status: "CANCELLED" }));
});

router.post("/v1/order/create", (req, res) => {
  const id = `GMKMOCK${seq++}`;
  const order: GrowwOrder = {
    groww_order_id: id,
    order_status: "EXECUTED",
    trading_symbol: req.body.trading_symbol,
    quantity: req.body.quantity,
    filled_quantity: req.body.quantity,
    average_fill_price: req.body.price || 0,
    price: req.body.price || 0,
    transaction_type: req.body.transaction_type,
    order_reference_id: req.body.order_reference_id,
  };
  orders.push(order);
  res.json(ok({ groww_order_id: id, order_status: "EXECUTED", order_reference_id: order.order_reference_id }));
});

router.get("/v1/order/list", (_req, res) => {
  res.json(ok({ order_list: orders }));
});

router.get("/v1/order/status/reference/:ref", (req, res) => {
  const order = orders.find((o) => o.order_reference_id === req.params.ref);
  if (!order) {
    res.status(404).json({ status: "FAILURE", error: { code: "GA004", message: "Not found" } });
    return;
  }
  res.json(ok(order));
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
  for (const key of symbols) payload[key] = 100;
  res.json(ok(payload));
});

router.post("/admin/groww/trigger/:id", (req, res) => {
  const gtt = gtts.find((g) => g.smart_order_id === req.params.id);
  if (!gtt) {
    res.status(404).json({ error: "GTT not found" });
    return;
  }
  gtt.status = "COMPLETED";
  gtt.triggered_at = new Date().toISOString();
  const childId = `GMKMOCK${seq++}`;
  orders.push({
    groww_order_id: childId,
    order_status: "EXECUTED",
    trading_symbol: gtt.trading_symbol,
    quantity: gtt.quantity,
    filled_quantity: gtt.quantity,
    average_fill_price: Number(gtt.trigger_price),
    price: Number(gtt.trigger_price),
    transaction_type: "BUY",
    order_reference_id: gtt.reference_id,
  });
  holdings.push({
    trading_symbol: gtt.trading_symbol,
    quantity: gtt.quantity,
    average_price: Number(gtt.trigger_price),
    t1_quantity: 0,
  });
  res.json({ triggered: true, childOrderId: childId });
});

export default router;

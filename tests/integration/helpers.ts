/**
 * Shared helpers for integration tests.
 *
 * Provides: test config, MockDhanService (BrokerPort), DB create/drop/clean utilities,
 * and a getTradeState helper.
 */

import { Client } from "pg";
import type { AppConfig } from "../../src/config/schema";
import { StateStore } from "../../src/services/stateStore";
import { AuditLogService } from "../../src/services/auditLogService";
import { DhanService, PlaceOrderResponse } from "../../src/services/dhanService";
import type {
  BrokerHolding,
  BrokerOrder,
  BrokerPort,
  BrokerPosition,
  OrderResult,
  PlaceEntryOrderParams,
  PlaceMarketSellParams,
} from "../../src/modules/broker/brokerPort";
import { normalizeOrderStatus } from "../../src/modules/broker/normalize";

export const TEST_DB = "stocks_executor_test";

export const cfg: AppConfig = {
  dhan: { clientId: "TEST_CLIENT" },
  apis: {
    activeTradesUrl: "http://mock/active",
    closedTradesUrl: "http://mock/closed",
  },
  postgres: {
    host: process.env.PG_HOST || "localhost",
    port: Number(process.env.PG_PORT) || 7432,
    database: TEST_DB,
    user: process.env.PG_USER || "postgres",
    password: process.env.PG_PASSWORD || "postgres",
  },
  telegram: { botToken: "fake", loggerChatId: "fake" },
  env: "test",
} as any;

export interface MockDhanState {
  foreverOrders: any[];
  regularOrders: any[];
  holdings: any[];
  placeForeverOrderResult: () => PlaceOrderResponse | Error;
  placeOrderResult: () => PlaceOrderResponse | Error;
  cancelForeverOrderResult: () => any | Error;
}

export class MockDhanService extends DhanService implements BrokerPort {
  readonly broker = "dhan";
  public state: MockDhanState;
  public calls: { method: string; args: any[] }[] = [];

  constructor(dhanState: MockDhanState) {
    super(cfg, {} as any, new AuditLogService(null));
    this.state = dhanState;
  }

  async resolveInstrument(symbol: string) {
    const map: Record<string, string> = {
      HDFCBANK: "1333",
      INFY: "2222",
      TCS: "3333",
      RELIANCE: "4444",
      WIPRO: "5555",
      SBIN: "6666",
      AXISBANK: "7777",
      ITC: "8888",
      TATASTEEL: "9999",
      BHARTIARTL: "1010",
      LT: "1111",
      MARUTI: "1212",
      BAJAJ: "1313",
      EXPENSIVE: "9015",
      NEWSTOCK: "9016",
      NEWSTOCK2: "9017",
    };
    const tradingSymbol = symbol.toUpperCase();
    return { instrumentId: map[tradingSymbol] ?? tradingSymbol, tradingSymbol };
  }

  async placeEntryOrder(params: PlaceEntryOrderParams): Promise<OrderResult> {
    this.calls.push({ method: "placeForeverOrder", args: [params] });
    const result = this.state.placeForeverOrderResult();
    if (result instanceof Error) throw result;
    return result as PlaceOrderResponse;
  }

  async cancelEntryOrder(orderId: string): Promise<void> {
    this.calls.push({ method: "cancelForeverOrder", args: [orderId] });
    const result = this.state.cancelForeverOrderResult();
    if (result instanceof Error) throw result;
  }

  async getEntryOrders(): Promise<BrokerOrder[]> {
    this.calls.push({ method: "getForeverOrders", args: [] });
    return this.state.foreverOrders.map((o) => ({
      orderId: String(o.orderId),
      orderStatus: normalizeOrderStatus(o.orderStatus),
      parentOrderId: String(o.orderId),
    }));
  }

  async getOrders(): Promise<any[]> {
    this.calls.push({ method: "getOrders", args: [] });
    return this.state.regularOrders.map((o) => ({
      ...o,
      orderId: String(o.orderId ?? o.algoId ?? ""),
      orderStatus: normalizeOrderStatus(o.orderStatus),
      parentOrderId: o.algoId != null ? String(o.algoId) : o.parentOrderId,
      filledQty: o.filledQty,
      averageTradedPrice: o.averageTradedPrice,
      price: o.price,
    }));
  }

  async placeMarketSell(params: PlaceMarketSellParams): Promise<OrderResult> {
    this.calls.push({ method: "placeOrder", args: [params] });
    const result = this.state.placeOrderResult();
    if (result instanceof Error) throw result;
    return result as PlaceOrderResponse;
  }

  async getHoldings(): Promise<any[]> {
    this.calls.push({ method: "getHoldings", args: [] });
    return this.state.holdings;
  }

  async getForeverOrders(): Promise<any[]> {
    return this.getEntryOrders();
  }

  async placeForeverOrder(req: any): Promise<PlaceOrderResponse> {
    return this.placeEntryOrder({
      correlationId: req.correlationId ?? "buy00000",
      instrumentId: req.securityId ?? req.instrumentId,
      tradingSymbol: req.tradingSymbol ?? "TEST",
      quantity: req.quantity,
      price: req.price,
      triggerPrice: req.triggerPrice,
      triggerDirection: "UP",
    });
  }

  async placeOrder(req: any): Promise<PlaceOrderResponse> {
    return this.placeMarketSell({
      correlationId: req.correlationId ?? "sell0000",
      instrumentId: req.securityId ?? req.instrumentId,
      tradingSymbol: req.tradingSymbol ?? "TEST",
      quantity: req.quantity,
    });
  }

  async cancelForeverOrder(orderId: string): Promise<any> {
    await this.cancelEntryOrder(orderId);
    return { orderId, orderStatus: "CANCELLED" };
  }

  async getPositions(): Promise<BrokerPosition[]> {
    return [];
  }

  async validateSession(): Promise<boolean> {
    return true;
  }
}

export function createDefaultDhanState(): MockDhanState {
  return {
    foreverOrders: [],
    regularOrders: [],
    holdings: [],
    placeForeverOrderResult: () => ({
      orderId: "FO_123",
      orderStatus: "PENDING",
    }),
    placeOrderResult: () => ({ orderId: "SELL_456", orderStatus: "TRADED" }),
    cancelForeverOrderResult: () => ({
      orderId: "X",
      orderStatus: "CANCELLED",
    }),
  };
}

export async function createTestDb() {
  const adminPg = new Client({
    host: cfg.postgres.host,
    port: cfg.postgres.port,
    database: "postgres",
    user: cfg.postgres.user,
    password: cfg.postgres.password,
  });
  await adminPg.connect();

  await adminPg.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [TEST_DB],
  );
  await adminPg.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await adminPg.query(`CREATE DATABASE ${TEST_DB}`);
  await adminPg.end();

  const schemaPg = new Client({
    host: cfg.postgres.host,
    port: cfg.postgres.port,
    database: TEST_DB,
    user: cfg.postgres.user,
    password: cfg.postgres.password,
  });
  await schemaPg.connect();

  const fs = await import("fs");
  const path = await import("path");
  const schemaDir = path.resolve(__dirname, "../../db");
  const schema = fs.readFileSync(path.join(schemaDir, "schema.sql"), "utf-8");
  await schemaPg.query(schema);

  const migrationsDir = path.join(schemaDir, "migrations");
  const migrations = fs.readdirSync(migrationsDir).sort();
  for (const m of migrations) {
    const sql = fs.readFileSync(path.join(migrationsDir, m), "utf-8");
    await schemaPg.query(sql);
  }

  await schemaPg.end();
}

export async function dropTestDb() {
  const admin = new Client({
    host: cfg.postgres.host,
    port: cfg.postgres.port,
    database: "postgres",
    user: cfg.postgres.user,
    password: cfg.postgres.password,
  });
  await admin.connect();
  await admin.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [TEST_DB],
  );
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB}`);
  await admin.end();
}

export async function cleanTables(store: StateStore) {
  await store.pg.query("DELETE FROM pnl_records");
  await store.pg.query("DELETE FROM audit_logs");
  await store.pg.query("DELETE FROM idempotency");
  await store.pg.query("DELETE FROM trades");
  await store.pg.query("DELETE FROM app_config");
}

export async function getTradeState(store: StateStore, id: number) {
  const res = await store.pg.query("SELECT * FROM trades WHERE id = $1", [id]);
  return res.rows[0] ?? null;
}

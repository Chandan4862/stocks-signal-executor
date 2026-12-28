import { describe, expect, it, vi } from "vitest";
import { GrowwBrokerAdapter } from "../src/modules/broker/growwBrokerAdapter";
import { DhanBrokerAdapter } from "../src/modules/broker/dhanBrokerAdapter";
import { BrokerApiError } from "../src/modules/broker/brokerApiError";
import type { GrowwService } from "../src/services/growwService";
import type { DhanService } from "../src/services/dhanService";
import type { InstrumentLookupService } from "../src/services/instrumentLookupService";

function growwStub(overrides: Partial<GrowwService> = {}): GrowwService {
  return {
    setToken: vi.fn(),
    listGtts: vi.fn().mockResolvedValue([]),
    listOrders: vi.fn().mockResolvedValue([]),
    getOrderByReference: vi.fn(),
    getHoldings: vi.fn().mockResolvedValue([]),
    getLtp: vi.fn().mockResolvedValue({}),
    placeOrder: vi.fn(),
    createGtt: vi.fn(),
    ...overrides,
  } as unknown as GrowwService;
}

describe("GrowwBrokerAdapter", () => {
  it("rewrites child parentOrderId to smart_order_id after a GTT completes", async () => {
    const groww = growwStub({
      listGtts: vi.fn().mockResolvedValue([
        {
          smart_order_id: "gtt_123",
          status: "COMPLETED",
          trading_symbol: "RELIANCE",
          reference_id: "buy101000",
          triggered_at: "2026-12-27T10:00:00Z",
        },
      ]),
      listOrders: vi.fn().mockResolvedValue([
        {
          groww_order_id: "GMK1",
          order_status: "EXECUTED",
          trading_symbol: "RELIANCE",
          filled_quantity: 2,
          average_fill_price: 2500,
          price: 2500,
          order_reference_id: "buy101000",
          remark: "",
        },
      ]),
    });

    const adapter = new GrowwBrokerAdapter(groww);
    const entries = await adapter.getEntryOrders();
    const orders = await adapter.getOrders();

    expect(entries[0].orderStatus).toBe("TRIGGERED");
    expect(orders[0].parentOrderId).toBe("gtt_123");
    expect(orders[0].orderStatus).toBe("FILLED");
  });

  it("returns lastTradedPrice 0 for a missing LTP without failing holdings", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const groww = growwStub({
      getHoldings: vi.fn().mockResolvedValue([
        { trading_symbol: "RELIANCE", quantity: 2, average_price: 2500, t1_quantity: 0 },
        { trading_symbol: "INFY", quantity: 1, average_price: 1500, t1_quantity: 0 },
      ]),
      getLtp: vi.fn().mockResolvedValue({ NSE_RELIANCE: 2510 }),
    });

    const adapter = new GrowwBrokerAdapter(groww);
    const holdings = await adapter.getHoldings();

    expect(holdings).toHaveLength(2);
    expect(holdings[0].lastTradedPrice).toBe(2510);
    expect(holdings[1].lastTradedPrice).toBe(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("uses quantity as totalQty and falls back to t1_quantity when quantity is 0", async () => {
    const groww = growwStub({
      getHoldings: vi.fn().mockResolvedValue([
        { trading_symbol: "RELIANCE", quantity: 5, average_price: 2500, t1_quantity: 5 },
        { trading_symbol: "INFY", quantity: 0, average_price: 1500, t1_quantity: 3 },
      ]),
      getLtp: vi.fn().mockResolvedValue({ NSE_RELIANCE: 2510, NSE_INFY: 1510 }),
    });

    const adapter = new GrowwBrokerAdapter(groww);
    const holdings = await adapter.getHoldings();

    expect(holdings[0].totalQty).toBe(5);
    expect(holdings[1].totalQty).toBe(3);
  });

  it("throws when a market sell is rejected", async () => {
    const groww = growwStub({
      placeOrder: vi.fn().mockResolvedValue({
        groww_order_id: "SELL1",
        order_status: "REJECTED",
        order_reference_id: "sell101000",
        remark: "insufficient qty",
      }),
    });

    const adapter = new GrowwBrokerAdapter(groww);
    await expect(
      adapter.placeMarketSell({
        correlationId: "sell101000",
        instrumentId: "RELIANCE",
        tradingSymbol: "RELIANCE",
        quantity: 2,
      }),
    ).rejects.toBeInstanceOf(BrokerApiError);
  });
});

describe("DhanBrokerAdapter holdings", () => {
  it("returns lastTradedPrice 0 for a missing LTP without failing holdings", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dhan = {
      getHoldings: vi.fn().mockResolvedValue([
        {
          securityId: "2885",
          tradingSymbol: "RELIANCE",
          totalQty: 2,
          avgCostPrice: 2500,
          lastTradedPrice: 2510,
        },
        {
          securityId: "1594",
          tradingSymbol: "INFY",
          totalQty: 1,
          avgCostPrice: 1500,
          lastTradedPrice: 0,
        },
      ]),
    } as unknown as DhanService;

    const adapter = new DhanBrokerAdapter(dhan, {} as InstrumentLookupService, "CLIENT");
    const holdings = await adapter.getHoldings();

    expect(holdings).toHaveLength(2);
    expect(holdings[0].lastTradedPrice).toBe(2510);
    expect(holdings[1].lastTradedPrice).toBe(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const requestMock = vi.fn();

vi.mock("axios", () => {
  return {
    default: {
      create: () => ({
        request: requestMock,
        interceptors: {
          request: { use: () => undefined },
          response: { use: () => undefined },
        },
      }),
    },
    AxiosError: class AxiosError extends Error {},
  };
});

import { GrowwService } from "../src/services/growwService";
import { AuditLogService } from "../src/services/auditLogService";

function gtt(id: string, status: string, referenceId: string) {
  return {
    smart_order_id: id,
    smart_order_type: "GTT",
    status,
    trading_symbol: "RELIANCE",
    reference_id: referenceId,
    trigger_price: "2500.00",
  };
}

function ok(payload: unknown) {
  return { data: { status: "SUCCESS", payload } };
}

describe("GrowwService GTT and order listing", () => {
  beforeEach(() => {
    requestMock.mockReset();
  });

  afterEach(() => {
    requestMock.mockReset();
  });

  it("lists ACTIVE, COMPLETED, and CANCELLED GTTs and paginates each status", async () => {
    const activePage0 = Array.from({ length: 50 }, (_, i) =>
      gtt(`gtt_active_${i}`, "ACTIVE", `buy${i}`),
    );
    const activePage1 = [gtt("gtt_active_50", "ACTIVE", "buy50")];

    requestMock.mockImplementation(async ({ url }: { url: string }) => {
      if (url.includes("status=ACTIVE") && url.includes("page=0")) {
        return ok({ orders: activePage0 });
      }
      if (url.includes("status=ACTIVE") && url.includes("page=1")) {
        return ok({ orders: activePage1 });
      }
      if (url.includes("status=COMPLETED")) {
        return ok({ orders: [gtt("gtt_done", "COMPLETED", "buyDone")] });
      }
      if (url.includes("status=CANCELLED")) {
        return ok({ orders: [gtt("gtt_cancel", "CANCELLED", "buyCancel")] });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const svc = new GrowwService(new AuditLogService());
    svc.setToken("tok");
    const gtts = await svc.listGtts();

    expect(gtts).toHaveLength(53);
    expect(gtts.map((g) => g.smart_order_id)).toContain("gtt_done");
    expect(gtts.map((g) => g.smart_order_id)).toContain("gtt_cancel");
    expect(requestMock).toHaveBeenCalledTimes(4);
  });

  it("paginates cash orders beyond the first page of 100", async () => {
    const page0 = Array.from({ length: 100 }, (_, i) => ({
      groww_order_id: `ord_${i}`,
      order_status: "EXECUTED",
      trading_symbol: "INFY",
      order_reference_id: `ref${i}`,
    }));
    const page1 = [
      {
        groww_order_id: "ord_100",
        order_status: "EXECUTED",
        trading_symbol: "INFY",
        order_reference_id: "ref100",
      },
    ];

    requestMock.mockImplementation(async ({ url }: { url: string }) => {
      if (url.includes("page=0")) return ok({ order_list: page0 });
      if (url.includes("page=1")) return ok({ order_list: page1 });
      throw new Error(`unexpected url ${url}`);
    });

    const svc = new GrowwService(new AuditLogService());
    svc.setToken("tok");
    const orders = await svc.listOrders();

    expect(orders).toHaveLength(101);
    expect(orders[100].groww_order_id).toBe("ord_100");
    expect(requestMock).toHaveBeenCalledTimes(2);
  });
});

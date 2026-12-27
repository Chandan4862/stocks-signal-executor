import { describe, it, expect } from "vitest";
import { normalizeOrderStatus, isFilledStatus } from "../src/modules/broker/normalize";
import { brokerOrderRef } from "../src/modules/broker/orderRef";
import { BrokerRegistry } from "../src/modules/broker/brokerRegistry";

describe("broker normalization", () => {
  it("maps Dhan and Groww fill statuses to FILLED", () => {
    expect(normalizeOrderStatus("TRADED")).toBe("FILLED");
    expect(normalizeOrderStatus("EXECUTED")).toBe("FILLED");
    expect(normalizeOrderStatus("COMPLETED")).toBe("FILLED");
    expect(isFilledStatus("TRADED")).toBe(true);
  });

  it("maps pending and triggered statuses", () => {
    expect(normalizeOrderStatus("PENDING")).toBe("PENDING");
    expect(normalizeOrderStatus("ACTIVE")).toBe("PENDING");
    expect(normalizeOrderStatus("TRIGGERED")).toBe("TRIGGERED");
  });

  it("builds Groww-safe order references", () => {
    const buy = brokerOrderRef("buy", 101);
    const sell = brokerOrderRef("sell", 7);
    expect(buy.length).toBeGreaterThanOrEqual(8);
    expect(buy.length).toBeLessThanOrEqual(20);
    expect(sell.length).toBeGreaterThanOrEqual(8);
  });

  it("registers dhan and groww and leaves room for later brokers", () => {
    expect(BrokerRegistry.registeredBrokers()).toEqual(["dhan", "groww"]);
    expect(BrokerRegistry.isRegistered("kite")).toBe(false);
    expect(BrokerRegistry.resolveBrokerCode({ broker: "groww" })).toBe("groww");
    expect(BrokerRegistry.resolveBrokerCode({ broker: undefined })).toBe("dhan");
  });
});

import { describe, expect, it } from "vitest";
import {
  escapeHtml,
  formatBuyOrderFailed,
  formatBuyOrderPlaced,
  formatEntryCancelled,
  formatExitOrderFailed,
  formatExitOrderRetrying,
  formatIpBlockedAlert,
  formatPositionClosed,
  formatPositionClosedExternally,
  formatPostbackExitRejected,
  formatStaleEntryClosed,
  formatTradeEntered,
  friendlyErrorMessage,
  maskAccountId,
} from "../src/telegram/ui/messageFormatter";

describe("messageFormatter", () => {
  it("escapes HTML characters in stock symbols safely", () => {
    expect(escapeHtml("M&M<TEST>")).toBe("M&amp;M&lt;TEST&gt;");
    const msg = formatBuyOrderPlaced({
      symbol: "M&M",
      quantity: 2,
      price: 2900,
      target: 3100,
      stopLoss: 2750,
    });
    expect(msg).toContain("<b>Buy Order Placed</b> (M&amp;M)");
    expect(msg).toContain("Pending — waiting for trigger price to hit.");
    expect(msg).not.toContain("Rationale:");
    expect(msg).not.toContain("AWAITING ENTRY");
    expect(msg).not.toContain("Order:");
  });

  it("includes escaped rationale when present on buy order notification", () => {
    const msg = formatBuyOrderPlaced({
      symbol: "TCS",
      quantity: 5,
      price: 3800,
      target: 4100,
      stopLoss: 3650,
      rationale: "Breakout above resistance\r\n& volume > avg",
    });
    expect(msg).toContain("Rationale: Breakout above resistance &amp; volume &gt; avg");
    expect(msg).toContain("Pending — waiting for trigger price to hit.");
  });

  it("removes internal source metadata from entry and exit notifications", () => {
    const entry = formatTradeEntered({
      symbol: "TCS",
      quantity: 5,
      entryPrice: 3800,
      target: 4100,
      stopLoss: 3650,
    });
    expect(entry).not.toContain("Source:");
    expect(entry).not.toContain("monitorPendingEntries");

    const targetExit = formatPositionClosed({
      symbol: "TCS",
      quantity: 5,
      entryPrice: 3800,
      exitPrice: 4100,
      source: "monitorEnteredTrades — TARGET",
    });
    expect(targetExit).toContain("Reason: Target hit");
    expect(targetExit).not.toContain("Source:");
    expect(targetExit).not.toContain("monitorEnteredTrades");

    const unknownExit = formatPositionClosed({
      symbol: "TCS",
      quantity: 5,
      entryPrice: 3800,
      exitPrice: 3700,
      source: "internal_job_v2",
    });
    expect(unknownExit).not.toContain("Reason:");
    expect(unknownExit).not.toContain("internal_job_v2");
  });

  it("uses dynamic broker names instead of hardcoding Dhan", () => {
    expect(formatStaleEntryClosed({ symbol: "INFY", broker: "groww" })).toContain("Groww");
    expect(formatPositionClosedExternally({ symbol: "INFY", broker: "groww" })).toContain("Groww");
    expect(formatExitOrderRetrying({ symbol: "INFY", quantity: 3, broker: "groww" })).toContain(
      "Groww",
    );
    expect(formatExitOrderRetrying({ symbol: "INFY", quantity: 3, broker: "groww" })).not.toContain(
      "sell_order_id",
    );
    expect(formatPostbackExitRejected({ symbol: "INFY", quantity: 3, broker: "groww" })).toContain(
      "Groww",
    );
    expect(
      formatExitOrderFailed({
        symbol: "INFY",
        quantity: 3,
        broker: "groww",
        holdingsAuthRequired: true,
      }),
    ).toContain("CDSL/EDIS");
  });

  it("maps raw technical errors to friendly user-facing hints", () => {
    expect(friendlyErrorMessage("Request failed with status code 401")).toContain(
      "Invalid credentials",
    );
    expect(friendlyErrorMessage("Insufficient margin available")).toContain("Insufficient funds");
    expect(friendlyErrorMessage("ECONNRESET socket hang up")).toContain("Couldn't reach");
    expect(friendlyErrorMessage("weird internal stack trace: foo.ts:42")).toBe(
      "Please check your broker app and try again.",
    );

    const buyFail = formatBuyOrderFailed({ symbol: "SBIN", error: "weird internal stack trace" });
    expect(buyFail).not.toContain("stack trace");

    const cancelled = formatEntryCancelled({
      symbol: "SBIN",
      reason: "Entry Forever Order EXPIRED",
    });
    expect(cancelled).toContain("Order expired before triggering.");
    expect(cancelled).not.toContain("Forever Order");

    const ipBlocked = formatIpBlockedAlert({ error: "IP modify cooldown active" });
    expect(ipBlocked).toContain("cooldown");
  });

  it("masks broker account IDs safely", () => {
    expect(maskAccountId("1100123456")).toBe("1100••••56");
    expect(maskAccountId("1234")).toBe("••••");
    expect(maskAccountId(null)).toBe("Not set");
  });
});

/**
 * User-facing Telegram notification formatters.
 *
 * Uses Telegram HTML parse mode so NSE symbols containing "&", "-", "_", or "."
 * render safely without MarkdownV2 escaping pitfalls.
 */

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function formatBrokerName(broker?: string | null): string {
  const code = String(broker ?? "")
    .trim()
    .toLowerCase();
  if (code === "dhan") return "Dhan";
  if (code === "groww") return "Groww";
  if (code === "kite") return "Kite";
  return code ? code.charAt(0).toUpperCase() + code.slice(1) : "your broker";
}

export function maskAccountId(id?: string | null): string {
  if (!id) return "Not set";
  const trimmed = id.trim();
  if (trimmed.length <= 4) return "••••";
  if (trimmed.length <= 6) return `${trimmed.slice(0, 2)}••${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-2)}`;
}

export function formatInr(value: number | string | null | undefined): string {
  const num = Number(value);
  if (value == null || Number.isNaN(num)) return "—";
  return `₹${num.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatSignedInr(value: number): string {
  const sign = value >= 0 ? "+" : "-";
  return `${sign}${formatInr(Math.abs(value))}`;
}

export function mapExitReason(source?: string | null): string | null {
  if (!source) return null;
  const s = source.toLowerCase();
  if (s.includes("target")) return "Target hit";
  if (s.includes("stoploss") || s.includes("stop loss") || s.includes("sl")) return "Stop-loss hit";
  if (s.includes("analyst") || s.includes("closedtrades")) return "Signal closed";
  return null;
}

export function friendlyErrorMessage(
  raw?: string | null,
  fallback = "Please check your broker app and try again.",
): string {
  if (!raw) return fallback;
  const lower = raw.toLowerCase();

  if (lower.includes("insufficient") || lower.includes("margin") || lower.includes("fund")) {
    return "Insufficient funds in your broker account.";
  }
  if (
    lower.includes("edis") ||
    lower.includes("cdsl") ||
    lower.includes("holdings auth") ||
    lower.includes("authoris") ||
    lower.includes("authoriz")
  ) {
    return "Please authorize holdings in your broker app (CDSL/EDIS).";
  }
  if (
    lower.includes("ip") &&
    (lower.includes("whitelist") ||
      lower.includes("allow") ||
      lower.includes("static") ||
      lower.includes("cooldown"))
  ) {
    if (lower.includes("cooldown") || lower.includes("7 day") || lower.includes("modify")) {
      return "Your broker's IP update cooldown is active. Please wait and retry later.";
    }
    return "Your server IP isn't whitelisted with the broker yet.";
  }
  if (
    lower.includes("invalid pin") ||
    lower.includes("invalid totp") ||
    lower.includes("totp") ||
    lower.includes("wrong pin") ||
    lower.includes("401") ||
    lower.includes("unauthorized") ||
    lower.includes("invalid credentials") ||
    lower.includes("invalid token") ||
    lower.includes("api key")
  ) {
    return "Invalid credentials or expired session. Please double-check your inputs.";
  }
  if (lower.includes("expired")) {
    return "Order expired before triggering.";
  }
  if (
    lower.includes("timeout") ||
    lower.includes("econn") ||
    lower.includes("network") ||
    lower.includes("503") ||
    lower.includes("502")
  ) {
    return "Couldn't reach the broker right now. Please try again in a moment.";
  }
  if (lower.includes("missing accesstoken") || lower.includes("missing token")) {
    return "Broker didn't return a session token. Please double-check your credentials.";
  }
  if (lower.includes("market") && lower.includes("closed")) {
    return "Market is currently closed.";
  }
  if (lower.includes("rejected")) {
    return "Order was rejected by the broker.";
  }

  return fallback;
}

/* ------------------------------------------------------------------ */
/*  Trade & Account Notification Templates (HTML)                     */
/* ------------------------------------------------------------------ */

export function formatBuyOrderPlaced(params: {
  symbol: string;
  quantity: number;
  price: number;
  target?: number | null;
  stopLoss?: number | null;
  rationale?: string | null;
}): string {
  const sym = escapeHtml(params.symbol);
  const targetStr = params.target != null ? formatInr(params.target) : "—";
  const slStr = params.stopLoss != null ? formatInr(params.stopLoss) : "—";
  const cleanRationale = params.rationale?.replace(/\s+/g, " ").trim() ?? "";
  const rationaleText =
    cleanRationale.length > 500 ? `${cleanRationale.slice(0, 497)}…` : cleanRationale;

  const lines = [
    `📥 <b>Buy Order Placed</b> (${sym})`,
    `Qty: ${params.quantity} @ ${formatInr(params.price)}`,
    `Target: ${targetStr} · Stop-Loss: ${slStr}`,
  ];
  if (rationaleText) {
    lines.push(`Rationale: ${escapeHtml(rationaleText)}`);
  }
  lines.push(`Pending — waiting for trigger price to hit.`);
  return lines.join("\n");
}

export function formatBuyOrderFailed(params: { symbol: string; error?: string | null }): string {
  const sym = escapeHtml(params.symbol || "unknown");
  const hint = escapeHtml(friendlyErrorMessage(params.error));
  return `❌ <b>Buy Order Failed</b> (${sym})\n${hint}`;
}

export function formatTradeEntered(params: {
  symbol: string;
  quantity: number;
  entryPrice: number;
  target?: number | null;
  stopLoss?: number | null;
}): string {
  const sym = escapeHtml(params.symbol);
  const targetStr = params.target != null ? formatInr(params.target) : "—";
  const slStr = params.stopLoss != null ? formatInr(params.stopLoss) : "—";
  return (
    `✅ <b>Trade Entered</b> (${sym})\n` +
    `Qty: ${params.quantity} @ ${formatInr(params.entryPrice)}\n` +
    `Target: ${targetStr} · Stop-Loss: ${slStr}`
  );
}

export function formatPositionClosed(params: {
  symbol: string;
  quantity: number;
  entryPrice: number;
  exitPrice: number;
  source?: string | null;
}): string {
  const sym = escapeHtml(params.symbol);
  const pnl = (params.exitPrice - params.entryPrice) * params.quantity;
  const cost = params.entryPrice * params.quantity;
  const pct = cost > 0 ? (pnl / cost) * 100 : null;
  const pctStr = pct != null ? ` (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%)` : "";
  const emoji = pnl >= 0 ? "🟢" : "🔴";
  const reason = mapExitReason(params.source);

  const lines = [
    `${emoji} <b>Position Closed</b> (${sym})`,
    `Entry: ${formatInr(params.entryPrice)} → Exit: ${formatInr(params.exitPrice)}`,
    `Qty: ${params.quantity} · P&amp;L: ${formatSignedInr(pnl)}${pctStr}`,
  ];
  if (reason) lines.push(`Reason: ${escapeHtml(reason)}`);
  return lines.join("\n");
}

export function formatExitOrderFailed(params: {
  symbol: string;
  quantity: number;
  broker?: string | null;
  holdingsAuthRequired?: boolean;
  error?: string | null;
}): string {
  const sym = escapeHtml(params.symbol);
  const brokerName = escapeHtml(formatBrokerName(params.broker));
  const hint = params.holdingsAuthRequired
    ? "Please authorize holdings in your broker app (CDSL/EDIS)."
    : escapeHtml(friendlyErrorMessage(params.error));

  return (
    `🚨 <b>Exit Order Failed</b> (${sym})\n` +
    `Qty: ${params.quantity} — position is still open.\n` +
    `${hint}\n` +
    `We'll retry automatically. You can also exit in ${brokerName}.`
  );
}

export function formatEntryCancelled(params: { symbol: string; reason?: string | null }): string {
  const sym = escapeHtml(params.symbol);
  const reason = escapeHtml(
    friendlyErrorMessage(params.reason, "Order was cancelled before triggering."),
  );
  return `⛔ <b>Buy Order Cancelled</b> (${sym})\nReason: ${reason}`;
}

export function formatEntryRejected(params: { symbol: string; reason?: string | null }): string {
  const sym = escapeHtml(params.symbol);
  const reason = escapeHtml(
    friendlyErrorMessage(params.reason, "Order was rejected by the broker."),
  );
  return `⛔ <b>Buy Order Rejected</b> (${sym})\nReason: ${reason}`;
}

export function formatStaleEntryClosed(params: { symbol: string; broker?: string | null }): string {
  const sym = escapeHtml(params.symbol);
  const brokerName = escapeHtml(formatBrokerName(params.broker));
  return (
    `⛔ <b>Buy Order Closed</b> (${sym})\n` +
    `This pending order is no longer active at ${brokerName} and has been removed.`
  );
}

export function formatPositionClosedExternally(params: {
  symbol: string;
  broker?: string | null;
}): string {
  const sym = escapeHtml(params.symbol);
  const brokerName = escapeHtml(formatBrokerName(params.broker));
  return (
    `ℹ️ <b>Position Closed Externally</b> (${sym})\n` +
    `This holding is no longer in your ${brokerName} account, so we've marked the trade closed.`
  );
}

export function formatExitOrderRetrying(params: {
  symbol: string;
  quantity: number;
  broker?: string | null;
}): string {
  const sym = escapeHtml(params.symbol);
  const brokerName = escapeHtml(formatBrokerName(params.broker));
  return (
    `⚠️ <b>Exit Order Retrying</b> (${sym})\n` +
    `Qty: ${params.quantity} is still open after an earlier exit attempt didn't go through.\n` +
    `We'll retry automatically. For an immediate exit, close it in ${brokerName}.`
  );
}

export function formatPendingOrderCancelled(params: { symbol: string }): string {
  const sym = escapeHtml(params.symbol);
  return (
    `🔄 <b>Pending Order Cancelled</b> (${sym})\n` +
    `This signal closed before entry, so your pending buy order was cancelled.`
  );
}

export function formatPostbackExitRejected(params: {
  symbol: string;
  quantity: number;
  broker?: string | null;
}): string {
  const sym = escapeHtml(params.symbol);
  const brokerName = escapeHtml(formatBrokerName(params.broker));
  return (
    `🚨 <b>Exit Order Rejected</b> (${sym})\n` +
    `Qty: ${params.quantity} is currently unprotected.\n` +
    `Please check your ${brokerName} app and take manual action.`
  );
}

export function formatIpBlockedAlert(params: { error?: string | null }): string {
  const hint = escapeHtml(
    friendlyErrorMessage(params.error, "Your server IP couldn't be updated on Dhan right now."),
  );
  return (
    `🚫 <b>Trading Paused — IP Not Authorized</b>\n` +
    `${hint}\n` +
    `Open <b>IP Status</b> from /start to check or retry.`
  );
}

export function formatInstrumentLabel(type: string): string {
  const norm = String(type ?? "")
    .trim()
    .toLowerCase();
  if (norm === "cash") return "Cash / Equity";
  if (norm === "options") return "Options";
  if (norm === "futures") return "Futures";
  if (!norm) return "Other";
  return norm
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function formatTradeAlert(signal: {
  id: number;
  reco_id?: number;
  sc_symbol: string;
  instrument_type?: string;
  reco_type?: string;
  entry_condition?: string;
  entry_price: number;
  entry_price_2?: number | null;
  target_price_1?: number;
  target_price_2?: number | null;
  stoploss_price?: number;
  rationale?: string;
}): string {
  const sym = escapeHtml(String(signal.sc_symbol || "UNKNOWN").toUpperCase());
  const action = String(signal.reco_type || "buy").toUpperCase();
  const instLabel = escapeHtml(formatInstrumentLabel(signal.instrument_type || "cash"));
  const recoId =
    signal.reco_id != null && Number.isFinite(Number(signal.reco_id))
      ? Number(signal.reco_id)
      : signal.id;

  const entryStr =
    signal.entry_condition === "between" && signal.entry_price_2 != null
      ? `${formatInr(signal.entry_price)} – ${formatInr(signal.entry_price_2)}`
      : formatInr(signal.entry_price);

  const targets: string[] = [];
  if (signal.target_price_1 != null && signal.target_price_1 > 0) {
    targets.push(formatInr(signal.target_price_1));
  }
  if (signal.target_price_2 != null && signal.target_price_2 > 0) {
    targets.push(formatInr(signal.target_price_2));
  }
  const targetStr = targets.length > 0 ? targets.join(" / ") : "—";
  const slStr =
    signal.stoploss_price != null && signal.stoploss_price > 0
      ? formatInr(signal.stoploss_price)
      : "—";

  const lines = [
    `🔔 <b>Trade Alert: ${action} ${sym}</b> (${instLabel})`,
    `Entry: ${entryStr}`,
    `Target: ${targetStr} · Stop-Loss: ${slStr}`,
  ];

  const cleanRationale = signal.rationale?.replace(/\s+/g, " ").trim() ?? "";
  if (cleanRationale) {
    const truncated =
      cleanRationale.length > 500 ? `${cleanRationale.slice(0, 497)}…` : cleanRationale;
    lines.push(`Rationale: ${escapeHtml(truncated)}`);
  }

  lines.push(`<i>Ref: #${recoId}</i>`);
  return lines.join("\n");
}

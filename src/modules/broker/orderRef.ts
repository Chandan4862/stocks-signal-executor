/**
 * Build a broker-safe client reference.
 * Groww requires 8-20 alphanumeric characters with at most two hyphens.
 */
export function brokerOrderRef(kind: "buy" | "sell", tradeId: number | string): string {
  const raw = `${kind}${String(tradeId).replace(/[^a-zA-Z0-9]/g, "")}`;
  if (raw.length >= 8) return raw.slice(0, 20);
  return raw.padEnd(8, "0");
}

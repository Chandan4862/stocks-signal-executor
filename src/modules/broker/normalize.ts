import type { NormalizedOrderStatus } from "./brokerPort";

const PENDING = new Set([
  "PENDING",
  "TRANSIT",
  "NEW",
  "ACKED",
  "APPROVED",
  "TRIGGER_PENDING",
  "OPEN",
  "ACTIVE",
  "INITIATED",
]);

const TRIGGERED = new Set(["TRIGGERED"]);
const FILLED = new Set(["TRADED", "FILLED", "EXECUTED", "COMPLETED", "COMPLETE"]);
const REJECTED = new Set(["REJECTED", "FAILED"]);
const CANCELLED = new Set(["CANCELLED", "CANCELED"]);
const EXPIRED = new Set(["EXPIRED"]);

export function normalizeOrderStatus(raw: unknown): NormalizedOrderStatus | string {
  const value = String(raw ?? "").toUpperCase();
  if (PENDING.has(value)) return "PENDING";
  if (TRIGGERED.has(value)) return "TRIGGERED";
  if (FILLED.has(value)) return "FILLED";
  if (REJECTED.has(value)) return "REJECTED";
  if (CANCELLED.has(value)) return "CANCELLED";
  if (EXPIRED.has(value)) return "EXPIRED";
  return value || "PENDING";
}

export function isFilledStatus(status: unknown): boolean {
  return normalizeOrderStatus(status) === "FILLED";
}

export function isRejectedOrCancelled(status: unknown): boolean {
  const normalized = normalizeOrderStatus(status);
  return normalized === "REJECTED" || normalized === "CANCELLED" || normalized === "EXPIRED";
}

import type { NormalizedOrderStatus } from "./brokerPort";
import { logWarn } from "../../services/logger";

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
  "CANCELLATION_REQUESTED",
  "MODIFICATION_REQUESTED",
]);

const TRIGGERED = new Set(["TRIGGERED"]);
const FILLED = new Set([
  "TRADED",
  "FILLED",
  "EXECUTED",
  "COMPLETED",
  "COMPLETE",
  "DELIVERY_AWAITED",
]);
const REJECTED = new Set(["REJECTED", "FAILED"]);
const CANCELLED = new Set(["CANCELLED", "CANCELED"]);
const EXPIRED = new Set(["EXPIRED"]);

export function isKnownOrderStatus(raw: unknown): boolean {
  const value = String(raw ?? "").toUpperCase();
  return (
    PENDING.has(value) ||
    TRIGGERED.has(value) ||
    FILLED.has(value) ||
    REJECTED.has(value) ||
    CANCELLED.has(value) ||
    EXPIRED.has(value)
  );
}

export function logUnknownOrderStatus(broker: string, raw: unknown): void {
  if (raw == null || String(raw).trim() === "") return;
  if (isKnownOrderStatus(raw)) return;
  logWarn(`[${broker}] Unknown order status treated as PENDING: ${String(raw)}`);
}

export function normalizeOrderStatus(raw: unknown): NormalizedOrderStatus {
  const value = String(raw ?? "").toUpperCase();
  if (PENDING.has(value)) return "PENDING";
  if (TRIGGERED.has(value)) return "TRIGGERED";
  if (FILLED.has(value)) return "FILLED";
  if (REJECTED.has(value)) return "REJECTED";
  if (CANCELLED.has(value)) return "CANCELLED";
  if (EXPIRED.has(value)) return "EXPIRED";
  return "PENDING";
}

export function isFilledStatus(status: unknown): boolean {
  return normalizeOrderStatus(status) === "FILLED";
}

export function isRejectedOrCancelled(status: unknown): boolean {
  const normalized = normalizeOrderStatus(status);
  return normalized === "REJECTED" || normalized === "CANCELLED" || normalized === "EXPIRED";
}

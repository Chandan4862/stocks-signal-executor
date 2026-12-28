/*
  Process logger: daily files with 7-day retention, optional console output,
  and request context from AsyncLocalStorage.

  Audit events use the same logger stream, level, and line format as
  every other process log.
*/

import fs from "fs";
import path from "path";
import util from "util";
import { AsyncLocalStorage } from "async_hooks";
import winston from "winston";
import DailyRotateFile from "winston-daily-rotate-file";
import { DateTime } from "luxon";

export interface LogContext {
  userId?: number;
  tradeId?: number | string;
  traceId?: string;
  jobId?: string;
  broker?: string;
  symbol?: string;
}

export type AuditLevel = "DEBUG" | "INFO" | "WARN" | "ERROR" | "CRITICAL";

export interface AuditEventInput {
  level: AuditLevel;
  event: string;
  userId?: number | null;
  tradeId?: number | string | null;
  payload: Record<string, unknown>;
}

const CONTEXT_KEYS: (keyof LogContext)[] = [
  "userId",
  "tradeId",
  "traceId",
  "jobId",
  "broker",
  "symbol",
];

const COMPACT_DETAIL_KEYS = [
  "orderId",
  "qty",
  "quantity",
  "price",
  "entryPrice",
  "triggerPrice",
  "state",
  "reason",
  "httpStatus",
  "status",
  "durationMs",
  "method",
  "path",
  "action",
  "error",
  "channel",
  "phase",
] as const;

const SKIP_DETAIL_KEYS = new Set([
  "id",
  "userId",
  "tradeId",
  "traceId",
  "jobId",
  "broker",
  "symbol",
  "securityId",
  "payload",
  "requestBody",
  "responseBody",
  "url",
  "quantity",
  "entryPrice",
  "triggerPrice",
]);

const logContext = new AsyncLocalStorage<LogContext>();

let logger: winston.Logger | null = null;
let consolePatched = false;

const originalConsole = {
  log: console.log.bind(console),
  info: console.info.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};

function envFlag(name: string, defaultValue: boolean): boolean {
  const raw = process.env[name];
  if (raw == null || raw === "") return defaultValue;
  return !["0", "false", "no", "off"].includes(raw.toLowerCase());
}

function formatIstTimestamp(): string {
  return DateTime.now().setZone("Asia/Kolkata").toISO() ?? new Date().toISOString();
}

function sanitizeContext(context: LogContext): LogContext {
  const next: LogContext = {};
  if (context.userId != null && context.userId > 0) next.userId = context.userId;
  if (context.tradeId != null && context.tradeId !== "") next.tradeId = context.tradeId;
  if (context.traceId) next.traceId = context.traceId;
  if (context.jobId) next.jobId = context.jobId;
  if (context.broker) next.broker = context.broker;
  if (context.symbol) next.symbol = String(context.symbol).toUpperCase();
  return next;
}

function contextSuffix(): string {
  const store = logContext.getStore() ?? {};
  return CONTEXT_KEYS.flatMap((key) => {
    const value = store[key];
    return value != null && value !== "" ? [` ${key}=${value}`] : [];
  }).join("");
}

function buildFormat(role: string): winston.Logform.Format {
  return winston.format.printf((info) => {
    const message = typeof info.message === "string" ? info.message : util.format(info.message);
    return `${formatIstTimestamp()} [${role}] ${info.level}${contextSuffix()} ${message}`;
  });
}

function resolveLogDir(): string {
  return path.resolve(process.cwd(), process.env.LOG_DIR || "logs");
}

function resolveFilename(role: "app" | "worker"): string {
  const hostname = process.env.HOSTNAME?.replace(/[^a-zA-Z0-9._-]/g, "");
  const inDocker = fs.existsSync("/.dockerenv");
  if (role === "worker" && inDocker && hostname) {
    return `worker-${hostname}-%DATE%.log`;
  }
  return `${role}-%DATE%.log`;
}

function retentionMaxFiles(): string {
  const retentionDays = Number(process.env.LOG_RETENTION_DAYS || 7);
  return `${Number.isFinite(retentionDays) && retentionDays > 0 ? retentionDays : 7}d`;
}

function patchConsole(): void {
  if (consolePatched) return;
  consolePatched = true;

  const write = (level: "info" | "warn" | "error", args: unknown[]) => {
    const message = util.format(...args);
    if (logger) {
      logger.log(level, message);
      return;
    }
    originalConsole[level === "info" ? "log" : level](...args);
  };

  console.log = (...args: unknown[]) => write("info", args);
  console.info = (...args: unknown[]) => write("info", args);
  console.warn = (...args: unknown[]) => write("warn", args);
  console.error = (...args: unknown[]) => write("error", args);
}

function writeProcessLog(level: "debug" | "info" | "warn" | "error", args: unknown[]): void {
  const message = util.format(...args);
  if (logger) {
    logger.log(level, message);
    return;
  }
  // Use the live console so unit tests that spy on console.* still observe writes.
  if (level === "debug" || level === "info") console.log(message);
  else if (level === "warn") console.warn(message);
  else console.error(message);
}

export function logDebug(...args: unknown[]): void {
  writeProcessLog("debug", args);
}

export function logInfo(...args: unknown[]): void {
  writeProcessLog("info", args);
}

export function logWarn(...args: unknown[]): void {
  writeProcessLog("warn", args);
}

export function logError(...args: unknown[]): void {
  writeProcessLog("error", args);
}

export function initLogger(role: "app" | "worker"): winston.Logger {
  if (logger) return logger;

  const logDir = resolveLogDir();
  fs.mkdirSync(logDir, { recursive: true });

  const maxFiles = retentionMaxFiles();
  const transports: winston.transport[] = [
    new DailyRotateFile({
      dirname: logDir,
      filename: resolveFilename(role),
      datePattern: "YYYY-MM-DD",
      maxFiles,
      maxSize: "20m",
      zippedArchive: true,
      watchLog: true,
    }),
  ];

  if (envFlag("LOG_TO_CONSOLE", true)) {
    transports.push(new winston.transports.Console());
  }

  logger = winston.createLogger({
    level: process.env.LOG_LEVEL || "info",
    format: buildFormat(role),
    transports,
  });

  patchConsole();
  return logger;
}

function auditWinstonLevel(level: AuditLevel): "debug" | "info" | "warn" | "error" {
  if (level === "DEBUG") return "debug";
  if (level === "WARN") return "warn";
  if (level === "ERROR" || level === "CRITICAL") return "error";
  return "info";
}

function truncateJson(value: unknown, maxLen: number): string {
  try {
    const str = typeof value === "string" ? value : JSON.stringify(value);
    return str.length > maxLen ? `${str.slice(0, maxLen)}…` : str;
  } catch {
    return String(value).slice(0, maxLen);
  }
}

function formatScalar(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const text = String(value);
    return text.includes(" ") ? JSON.stringify(text) : text;
  }
  return null;
}

function formatAuditDetails(payload: Record<string, unknown>, level: AuditLevel): string {
  const details: Record<string, unknown> = { ...payload };
  if (details.qty == null && details.quantity != null) details.qty = details.quantity;
  if (details.price == null) {
    details.price = details.entryPrice ?? details.triggerPrice ?? details.price;
  }

  const parts: string[] = [];
  const used = new Set<string>();

  for (const key of COMPACT_DETAIL_KEYS) {
    if (key === "quantity" || key === "entryPrice" || key === "triggerPrice") continue;
    const formatted = formatScalar(details[key]);
    if (formatted == null) continue;
    parts.push(`${key}=${formatted}`);
    used.add(key);
  }

  const includeBodies = level === "WARN" || level === "ERROR" || level === "CRITICAL";
  for (const [key, value] of Object.entries(payload)) {
    if (used.has(key) || SKIP_DETAIL_KEYS.has(key)) continue;
    const formatted = formatScalar(value);
    if (formatted != null) {
      parts.push(`${key}=${formatted}`);
      continue;
    }
    if (includeBodies) {
      parts.push(`${key}=${truncateJson(value, 300)}`);
    }
  }

  if (includeBodies) {
    if (payload.requestBody != null)
      parts.push(`requestBody=${truncateJson(payload.requestBody, 300)}`);
    if (payload.responseBody != null) {
      parts.push(`responseBody=${truncateJson(payload.responseBody, 300)}`);
    }
  }

  return parts.join(" ");
}

function contextFromAudit(entry: AuditEventInput): LogContext {
  const payload = entry.payload ?? {};
  const symbol =
    (typeof payload.symbol === "string" && payload.symbol) ||
    (typeof payload.securityId === "string" && payload.securityId) ||
    undefined;
  return sanitizeContext({
    userId: entry.userId != null && entry.userId > 0 ? entry.userId : undefined,
    tradeId: entry.tradeId ?? undefined,
    broker: typeof payload.broker === "string" ? payload.broker : undefined,
    symbol,
  });
}

export function writeAuditEvent(entry: AuditEventInput): void {
  const winstonLevel = auditWinstonLevel(entry.level);
  const details = formatAuditDetails(entry.payload ?? {}, entry.level);
  const message = details ? `${entry.event} ${details}` : entry.event;
  const patch = contextFromAudit(entry);

  const emit = () => {
    if (logger) {
      logger.log(winstonLevel, message);
      return;
    }
    // Tests often skip initLogger; keep the event visible instead of dropping it.
    writeProcessLog(winstonLevel, [message]);
  };

  if (Object.keys(patch).length > 0) {
    runWithLogContext(patch, emit);
    return;
  }
  emit();
}

export function runWithLogContext<T>(context: LogContext, fn: () => T): T {
  const merged = { ...getLogContext(), ...sanitizeContext(context) };
  return logContext.run(merged, fn);
}

export function getLogContext(): LogContext {
  return logContext.getStore() ?? {};
}

export function jobLogContext(job: {
  id?: string | number;
  data?: { userId?: number; traceId?: string };
}): LogContext {
  return sanitizeContext({
    userId: job.data?.userId,
    traceId: job.data?.traceId,
    jobId: job.id != null ? String(job.id) : undefined,
  });
}

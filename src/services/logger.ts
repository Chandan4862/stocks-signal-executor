/*
  Process logger: daily files with 7-day retention, optional console output,
  and userId from AsyncLocalStorage when a user is in context.

  App/worker process logs stay human-readable. Audit events go to a separate
  JSON stream: logs/audit-%DATE%.log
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
}

export type AuditLevel = "DEBUG" | "INFO" | "WARN" | "ERROR" | "CRITICAL";

export interface AuditEventInput {
  level: AuditLevel;
  event: string;
  userId?: number | null;
  tradeId?: number | string | null;
  payload: Record<string, unknown>;
}

const logContext = new AsyncLocalStorage<LogContext>();

let logger: winston.Logger | null = null;
let auditLogger: winston.Logger | null = null;
let processRole: "app" | "worker" | null = null;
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

function contextSuffix(): string {
  const userId = logContext.getStore()?.userId;
  return userId != null && userId > 0 ? ` userId=${userId}` : "";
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

function writeProcessLog(level: "info" | "warn" | "error", args: unknown[]): void {
  const message = util.format(...args);
  if (logger) {
    logger.log(level, message);
    return;
  }
  // Use the live console so unit tests that spy on console.* still observe writes.
  if (level === "info") console.log(message);
  else if (level === "warn") console.warn(message);
  else console.error(message);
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

  processRole = role;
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

  auditLogger = winston.createLogger({
    level: "debug",
    format: winston.format.printf((info) =>
      typeof info.message === "string" ? info.message : util.format(info.message),
    ),
    transports: [
      new DailyRotateFile({
        dirname: logDir,
        filename: "audit-%DATE%.log",
        datePattern: "YYYY-MM-DD",
        maxFiles,
        maxSize: "20m",
        zippedArchive: true,
      }),
    ],
  });

  patchConsole();
  return logger;
}

export function writeAuditEvent(entry: AuditEventInput): void {
  if (!auditLogger) return;

  const contextUserId = logContext.getStore()?.userId;
  const userId =
    entry.userId != null && entry.userId > 0
      ? entry.userId
      : contextUserId != null && contextUserId > 0
        ? contextUserId
        : null;

  const line = JSON.stringify({
    ts: formatIstTimestamp(),
    role: processRole,
    category: "audit",
    level: entry.level,
    event: entry.event,
    userId,
    tradeId: entry.tradeId ?? null,
    payload: entry.payload,
  });

  const winstonLevel =
    entry.level === "DEBUG"
      ? "debug"
      : entry.level === "WARN"
        ? "warn"
        : entry.level === "ERROR" || entry.level === "CRITICAL"
          ? "error"
          : "info";

  auditLogger.log(winstonLevel, line);
}

export function runWithLogContext<T>(context: LogContext, fn: () => T): T {
  const userId = context.userId != null && context.userId > 0 ? context.userId : undefined;
  return logContext.run(userId != null ? { userId } : {}, fn);
}

export function getLogContext(): LogContext {
  return logContext.getStore() ?? {};
}

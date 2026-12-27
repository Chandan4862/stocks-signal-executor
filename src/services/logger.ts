/*
  Process logger: daily files with 7-day retention, optional console output,
  and userId from AsyncLocalStorage when a user is in context.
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

export function initLogger(role: "app" | "worker"): winston.Logger {
  if (logger) return logger;

  const logDir = resolveLogDir();
  fs.mkdirSync(logDir, { recursive: true });

  const retentionDays = Number(process.env.LOG_RETENTION_DAYS || 7);
  const transports: winston.transport[] = [
    new DailyRotateFile({
      dirname: logDir,
      filename: resolveFilename(role),
      datePattern: "YYYY-MM-DD",
      maxFiles: `${Number.isFinite(retentionDays) && retentionDays > 0 ? retentionDays : 7}d`,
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

  patchConsole();
  return logger;
}

export function runWithLogContext<T>(context: LogContext, fn: () => T): T {
  const userId = context.userId != null && context.userId > 0 ? context.userId : undefined;
  return logContext.run(userId != null ? { userId } : {}, fn);
}

export function getLogContext(): LogContext {
  return logContext.getStore() ?? {};
}

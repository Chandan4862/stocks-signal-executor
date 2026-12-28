import { AppConfig, AppConfigSchema } from "./schema";
import { logError } from "../services/logger";

/**
 * Load infrastructure config from environment variables.
 * Trading params (capital, TSL, etc.) are loaded from DB via ConfigService.
 */
export function loadConfig(): AppConfig {
  const env = process.env;

  const parseResult = AppConfigSchema.safeParse({
    dhan: env.DHAN_CLIENT_ID
      ? {
          clientId: env.DHAN_CLIENT_ID,
          pin: env.DHAN_PIN || undefined,
          totpSecret: env.DHAN_TOTP_SECRET || undefined,
        }
      : undefined,
    apis: {
      activeTradesUrl: env.ACTIVE_TRADES_URL,
      closedTradesUrl: env.CLOSED_TRADES_URL,
    },
    postgres: {
      host: env.PG_HOST,
      port: Number(env.PG_PORT || 5432),
      database: env.PG_DATABASE,
      user: env.PG_USER,
      password: env.PG_PASSWORD,
    },
    redis: {
      host: env.REDIS_HOST || "localhost",
      port: Number(env.REDIS_PORT || 6379),
      password: env.REDIS_PASSWORD || undefined,
      db: Number(env.REDIS_DB || 0),
    },
    telegram: {
      botToken: env.TELEGRAM_BOT_TOKEN,
      loggerChatId: env.TELEGRAM_LOGGER_CHAT_ID,
      opsChatId: env.TELEGRAM_OPS_CHAT_ID || undefined,
      adminUserId:
        env.TELEGRAM_ADMIN_USER_ID ||
        env.TELEGRAM_ADMIN_CHAT_ID ||
        env.TELEGRAM_TRADES_CHAT_ID ||
        undefined,
    },
    masterEncryptionKey: env.MASTER_ENCRYPTION_KEY,
    postbackPort: env.POSTBACK_PORT ? Number(env.POSTBACK_PORT) : undefined,
    logging: {
      dir: env.LOG_DIR || "logs",
      retentionDays: Number(env.LOG_RETENTION_DAYS || 7),
      toConsole: !["0", "false", "no", "off"].includes(
        (env.LOG_TO_CONSOLE || "true").toLowerCase(),
      ),
      level: env.LOG_LEVEL || "info",
    },
    env: (env.NODE_ENV as any) || "development",
  });

  if (!parseResult.success) {
    logError("Invalid configuration:", parseResult.error.format());
    throw new Error("Config validation failed");
  }

  return parseResult.data;
}

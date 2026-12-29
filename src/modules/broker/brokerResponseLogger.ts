import type { AxiosInstance, AxiosResponse } from "axios";
import { logInfo, runWithLogContext } from "../../services/logger";

const SENSITIVE_KEY_PATTERN =
  /^(authorization|proxy-?authorization|access[-_]?token|refresh[-_]?token|auth[-_]?token|api[-_]?key|client[-_]?secret|totp[-_]?secret|totp|pin|password|secret|cookie|set-?cookie|x[-_]?api[-_]?key|x[-_]?auth[-_]?token|token)$/i;

const SENSITIVE_QUERY_PARAM_PATTERN =
  /^(access[-_]?token|refresh[-_]?token|auth[-_]?token|token|api[-_]?key|secret|totp|pin|password)$/i;

const BEARER_PATTERN = /^Bearer\s+.+/i;

export interface BrokerApiResponseLogEntry {
  broker: string;
  method: string;
  endpoint: string;
  status: number | null;
  headers?: unknown;
  body: unknown;
  error?: string;
}

type ErrorLike = {
  config?: { method?: string; url?: string };
  response?: { status?: number; data?: unknown };
  message?: string;
};

export function isBrokerApiResponseLoggingEnabled(): boolean {
  const raw = process.env.LOG_BROKER_API_RESPONSES;
  if (raw == null || raw === "") return false;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

export function sanitizeEndpoint(url?: string): string {
  if (!url) return "";
  const qIndex = url.indexOf("?");
  if (qIndex === -1) return url;

  const base = url.slice(0, qIndex);
  const query = url.slice(qIndex + 1);
  const redacted = query
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq === -1) return pair;
      const key = pair.slice(0, eq);
      let decodedKey = key;
      try {
        decodedKey = decodeURIComponent(key);
      } catch {
        // Keep raw key if malformed percent-encoding
      }
      return SENSITIVE_QUERY_PARAM_PATTERN.test(decodedKey) ? `${key}=[REDACTED]` : pair;
    })
    .join("&");

  return `${base}?${redacted}`;
}

export function redactSensitive(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value == null) return value;

  if (typeof value === "string") {
    if (BEARER_PATTERN.test(value)) return "Bearer [REDACTED]";
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return redactSensitive(JSON.parse(trimmed), seen);
      } catch {
        return value;
      }
    }
    return value;
  }

  if (typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SENSITIVE_KEY_PATTERN.test(key) ? "[REDACTED]" : redactSensitive(val, seen);
  }
  return out;
}

export function logBrokerApiResponse(entry: BrokerApiResponseLogEntry): void {
  if (!isBrokerApiResponseLoggingEnabled()) return;

  try {
    const payload: Record<string, unknown> = {
      broker: entry.broker,
      method: entry.method.toUpperCase(),
      endpoint: sanitizeEndpoint(entry.endpoint),
      status: entry.status,
      body: redactSensitive(entry.body),
    };
    if (entry.headers !== undefined) {
      payload.headers = redactSensitive(entry.headers);
    }
    if (entry.error) {
      payload.error = entry.error;
    }

    runWithLogContext({ broker: entry.broker }, () => {
      logInfo(`BROKER_API_RESPONSE ${JSON.stringify(payload)}`);
    });
  } catch {
    // Response logging must never disrupt broker API calls.
  }
}

function logBrokerApiError(broker: string, method: string, endpoint: string, error: unknown): void {
  const err = error as ErrorLike | undefined;
  logBrokerApiResponse({
    broker,
    method: method || err?.config?.method || "GET",
    endpoint: endpoint || err?.config?.url || "",
    status: err?.response?.status ?? null,
    body: err?.response?.data ?? null,
    error: err?.message,
  });
}

export function attachBrokerResponseLogger(http: AxiosInstance, broker: string): AxiosInstance {
  http.interceptors.response.use(
    (response) => {
      logBrokerApiResponse({
        broker,
        method: response.config.method || "GET",
        endpoint: response.config.url || "",
        status: response.status,
        body: response.data ?? null,
      });
      return response;
    },
    (error: unknown) => {
      const err = error as ErrorLike | undefined;
      logBrokerApiError(broker, err?.config?.method || "GET", err?.config?.url || "", error);
      return Promise.reject(error);
    },
  );

  return http;
}

export async function loggedApiCall<T>(
  broker: string,
  method: string,
  endpoint: string,
  call: () => Promise<AxiosResponse<T>>,
): Promise<AxiosResponse<T>> {
  try {
    const response = await call();
    logBrokerApiResponse({
      broker,
      method,
      endpoint,
      status: response.status,
      body: response.data ?? null,
    });
    return response;
  } catch (error: unknown) {
    logBrokerApiError(broker, method, endpoint, error);
    throw error;
  }
}

/*
  GrowwService: HTTP client for Groww Trade API v1.
  Auth: Authorization Bearer <token> + X-API-VERSION 1.0
*/

import axios, { AxiosError, AxiosInstance } from "axios";
import { AuditLogService } from "./auditLogService";
import { LifecycleEvents } from "../enums/trade";
import { BrokerApiError } from "../modules/broker/brokerApiError";

const RATE_LIMIT_RETRY_DELAY_MS = 1000;
const MAX_RATE_LIMIT_RETRIES = 2;

export class GrowwService {
  private http?: AxiosInstance;
  private currentToken?: string;

  constructor(private audit: AuditLogService) {}

  setToken(token: string): void {
    this.currentToken = token;
    this.http = undefined;
  }

  async createGtt(body: Record<string, unknown>): Promise<any> {
    return this.request("POST", "/v1/order-advance/create", body);
  }

  async listGtts(): Promise<any[]> {
    const data = await this.request(
      "GET",
      "/v1/order-advance/list?segment=CASH&smart_order_type=GTT&page=0&page_size=50",
    );
    return data?.orders ?? data?.payload?.orders ?? [];
  }

  async getGtt(smartOrderId: string): Promise<any> {
    return this.request(
      "GET",
      `/v1/order-advance/status/CASH/GTT/internal/${encodeURIComponent(smartOrderId)}`,
    );
  }

  async cancelGtt(smartOrderId: string): Promise<any> {
    return this.request(
      "POST",
      `/v1/order-advance/cancel/CASH/GTT/${encodeURIComponent(smartOrderId)}`,
    );
  }

  async placeOrder(body: Record<string, unknown>): Promise<any> {
    return this.request("POST", "/v1/order/create", body);
  }

  async listOrders(): Promise<any[]> {
    const data = await this.request("GET", "/v1/order/list?segment=CASH&page=0&page_size=100");
    return data?.order_list ?? data?.payload?.order_list ?? [];
  }

  async getOrderByReference(referenceId: string): Promise<any> {
    return this.request(
      "GET",
      `/v1/order/status/reference/${encodeURIComponent(referenceId)}?segment=CASH`,
    );
  }

  async getHoldings(): Promise<any[]> {
    const data = await this.request("GET", "/v1/holdings/user");
    return data?.holdings ?? data?.payload?.holdings ?? [];
  }

  async getPositions(): Promise<any[]> {
    const data = await this.request("GET", "/v1/positions/user?segment=CASH");
    return data?.positions ?? data?.payload?.positions ?? [];
  }

  async getLtp(symbols: string[]): Promise<Record<string, number>> {
    if (symbols.length === 0) return {};
    const exchangeSymbols = symbols.map((s) => `NSE_${s.toUpperCase()}`).join(",");
    const data = await this.request(
      "GET",
      `/v1/live-data/ltp?segment=CASH&exchange_symbols=${encodeURIComponent(exchangeSymbols)}`,
    );
    return (data?.payload ?? data ?? {}) as Record<string, number>;
  }

  async getUserDetail(): Promise<any> {
    return this.request("GET", "/v1/user/detail");
  }

  async validateToken(): Promise<boolean> {
    try {
      await this.getUserDetail();
      return true;
    } catch {
      return false;
    }
  }

  private async request(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<any> {
    let rateLimitRetries = 0;

    const attempt = async (): Promise<any> => {
      try {
        const http = this.ensureHttp();
        const res = await http.request({ method, url: path, data: body });
        return unwrapGroww(res.data);
      } catch (err) {
        if (err instanceof AxiosError && err.response?.status === 429 && rateLimitRetries < MAX_RATE_LIMIT_RETRIES) {
          rateLimitRetries++;
          await sleep(RATE_LIMIT_RETRY_DELAY_MS);
          return attempt();
        }
        throw toGrowwError(err, body);
      }
    };

    return attempt();
  }

  private ensureHttp(): AxiosInstance {
    const token = this.currentToken;
    if (!token) throw new Error("Missing Groww access token — call setToken() first");

    if (!this.http) {
      const baseURL = process.env.GROWW_API_BASE_URL || "https://api.groww.in";
      this.http = axios.create({
        baseURL,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "X-API-VERSION": "1.0",
        },
        timeout: 10_000,
      });

      this.http.interceptors.request.use((config) => {
        this.audit
          .info(LifecycleEvents.DHAN_API_CALL, {
            broker: "groww",
            method: config.method?.toUpperCase() || "GET",
            url: `${config.baseURL || ""}${config.url || ""}`,
            payload: config.data ?? null,
          })
          .catch(() => {});
        return config;
      });
    }

    return this.http;
  }
}

function unwrapGroww(data: any): any {
  if (data && typeof data === "object" && "payload" in data) {
    if (String(data.status).toUpperCase() === "FAILURE") {
      throw new BrokerApiError({
        message: data.error?.message || "Groww API failure",
        broker: "groww",
        errorCode: data.error?.code,
        brokerMessage: data.error?.message,
        responseBody: data,
        authExpired: data.error?.code === "GA005",
      });
    }
    return data.payload;
  }
  return data;
}

function toGrowwError(err: unknown, requestBody?: unknown): BrokerApiError | unknown {
  if (err instanceof BrokerApiError) return err;
  if (err instanceof AxiosError) {
    const status = err.response?.status;
    const body = err.response?.data as any;
    const code = body?.error?.code;
    const message = body?.error?.message || err.message;
    return new BrokerApiError({
      message: `Groww API ${status ?? "?"}: ${message}`,
      broker: "groww",
      httpStatus: status,
      errorCode: code,
      brokerMessage: message,
      requestBody,
      responseBody: body,
      retryable: status === 429,
      authExpired: status === 401 || status === 403 || code === "GA005",
    });
  }
  return err;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

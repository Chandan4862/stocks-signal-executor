/*
  GrowwService: HTTP client for Groww Trade API v1.
  Auth: Authorization Bearer <token> + X-API-VERSION 1.0
  Returns official raw Groww payload types only.
*/

import axios, { AxiosError, AxiosInstance } from "axios";
import { AuditLogService } from "./auditLogService";
import { LifecycleEvents } from "../enums/trade";
import { BrokerApiError } from "../modules/broker/brokerApiError";
import { attachBrokerResponseLogger } from "../modules/broker/brokerResponseLogger";
import type {
  GrowwCancelGttResult,
  GrowwCreateGttRequest,
  GrowwEnvelope,
  GrowwGtt,
  GrowwGttListPayload,
  GrowwHolding,
  GrowwHoldingsPayload,
  GrowwLtpMap,
  GrowwOrder,
  GrowwOrderListPayload,
  GrowwOrderStatus,
  GrowwPlaceOrderRequest,
  GrowwPlaceOrderResult,
  GrowwPosition,
  GrowwPositionsPayload,
  GrowwUserDetail,
} from "../modules/broker/growwTypes";

const RATE_LIMIT_RETRY_DELAY_MS = 1000;
const MAX_RATE_LIMIT_RETRIES = 2;
const GTT_PAGE_SIZE = 50;
const ORDER_PAGE_SIZE = 100;
const GTT_LIST_STATUSES = ["ACTIVE", "COMPLETED", "CANCELLED"] as const;

export class GrowwService {
  private http?: AxiosInstance;
  private currentToken?: string;

  constructor(private audit: AuditLogService) {}

  setToken(token: string): void {
    this.currentToken = token;
    this.http = undefined;
  }

  async createGtt(body: GrowwCreateGttRequest): Promise<GrowwGtt> {
    return this.request<GrowwGtt>("POST", "/v1/order-advance/create", body);
  }

  async listGtts(): Promise<GrowwGtt[]> {
    const all: GrowwGtt[] = [];
    const seen = new Set<string>();

    for (const status of GTT_LIST_STATUSES) {
      let page = 0;
      while (true) {
        const data = await this.request<GrowwGttListPayload>(
          "GET",
          `/v1/order-advance/list?segment=CASH&smart_order_type=GTT&status=${status}&page=${page}&page_size=${GTT_PAGE_SIZE}`,
        );
        const orders = data.orders ?? [];
        for (const gtt of orders) {
          const id = gtt.smart_order_id;
          if (id && seen.has(id)) continue;
          if (id) seen.add(id);
          all.push(gtt);
        }
        if (orders.length < GTT_PAGE_SIZE) break;
        page += 1;
      }
    }

    return all;
  }

  async getGtt(smartOrderId: string): Promise<GrowwGtt> {
    return this.request<GrowwGtt>(
      "GET",
      `/v1/order-advance/status/CASH/GTT/internal/${encodeURIComponent(smartOrderId)}`,
    );
  }

  async cancelGtt(smartOrderId: string): Promise<GrowwCancelGttResult> {
    return this.request<GrowwCancelGttResult>(
      "POST",
      `/v1/order-advance/cancel/CASH/GTT/${encodeURIComponent(smartOrderId)}`,
    );
  }

  async placeOrder(body: GrowwPlaceOrderRequest): Promise<GrowwPlaceOrderResult> {
    return this.request<GrowwPlaceOrderResult>("POST", "/v1/order/create", body);
  }

  async listOrders(): Promise<GrowwOrder[]> {
    const all: GrowwOrder[] = [];
    let page = 0;

    while (true) {
      const data = await this.request<GrowwOrderListPayload>(
        "GET",
        `/v1/order/list?segment=CASH&page=${page}&page_size=${ORDER_PAGE_SIZE}`,
      );
      const orders = data.order_list ?? [];
      all.push(...orders);
      if (orders.length < ORDER_PAGE_SIZE) break;
      page += 1;
    }

    return all;
  }

  async getOrderByReference(referenceId: string): Promise<GrowwOrderStatus> {
    return this.request<GrowwOrderStatus>(
      "GET",
      `/v1/order/status/reference/${encodeURIComponent(referenceId)}?segment=CASH`,
    );
  }

  async getHoldings(): Promise<GrowwHolding[]> {
    const data = await this.request<GrowwHoldingsPayload>("GET", "/v1/holdings/user");
    return data.holdings ?? [];
  }

  async getPositions(): Promise<GrowwPosition[]> {
    const data = await this.request<GrowwPositionsPayload>(
      "GET",
      "/v1/positions/user?segment=CASH",
    );
    return data.positions ?? [];
  }

  async getLtp(symbols: string[]): Promise<GrowwLtpMap> {
    if (symbols.length === 0) return {};
    const exchangeSymbols = symbols.map((s) => `NSE_${s.toUpperCase()}`).join(",");
    return this.request<GrowwLtpMap>(
      "GET",
      `/v1/live-data/ltp?segment=CASH&exchange_symbols=${encodeURIComponent(exchangeSymbols)}`,
    );
  }

  async getUserDetail(): Promise<GrowwUserDetail> {
    return this.request<GrowwUserDetail>("GET", "/v1/user/detail");
  }

  async validateToken(): Promise<boolean> {
    try {
      await this.getUserDetail();
      return true;
    } catch {
      return false;
    }
  }

  private async request<T>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
  ): Promise<T> {
    let rateLimitRetries = 0;

    const attempt = async (): Promise<T> => {
      const started = Date.now();
      try {
        const http = this.ensureHttp();
        const res = await http.request<GrowwEnvelope<T> | T>({ method, url: path, data: body });
        this.audit
          .info(LifecycleEvents.BROKER_API, {
            broker: "groww",
            method,
            path,
            status: res.status,
            durationMs: Date.now() - started,
          })
          .catch(() => {});
        return unwrapGroww<T>(res.data);
      } catch (err) {
        if (
          err instanceof AxiosError &&
          err.response?.status === 429 &&
          rateLimitRetries < MAX_RATE_LIMIT_RETRIES
        ) {
          rateLimitRetries++;
          await sleep(RATE_LIMIT_RETRY_DELAY_MS);
          return attempt();
        }
        this.audit
          .warn(LifecycleEvents.BROKER_API, {
            broker: "groww",
            method,
            path,
            httpStatus: err instanceof AxiosError ? err.response?.status : undefined,
            durationMs: Date.now() - started,
            error: err instanceof Error ? err.message : String(err),
            requestBody: body ?? null,
            responseBody: err instanceof AxiosError ? (err.response?.data ?? null) : null,
          })
          .catch(() => {});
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
      attachBrokerResponseLogger(this.http, "groww");
    }

    return this.http;
  }
}

function unwrapGroww<T>(data: GrowwEnvelope<T> | T): T {
  if (data && typeof data === "object" && "payload" in data) {
    const envelope = data as GrowwEnvelope<T>;
    if (String(envelope.status).toUpperCase() === "FAILURE") {
      throw new BrokerApiError({
        message: envelope.error?.message || "Groww API failure",
        broker: "groww",
        errorCode: envelope.error?.code,
        brokerMessage: envelope.error?.message,
        responseBody: envelope,
        authExpired: envelope.error?.code === "GA005",
      });
    }
    return envelope.payload;
  }
  return data as T;
}

function toGrowwError(err: unknown, requestBody?: unknown): BrokerApiError | unknown {
  if (err instanceof BrokerApiError) return err;
  if (err instanceof AxiosError) {
    const status = err.response?.status;
    const body = err.response?.data as GrowwEnvelope<unknown> | undefined;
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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AxiosInstance, AxiosResponse } from "axios";
import {
  attachBrokerResponseLogger,
  isBrokerApiResponseLoggingEnabled,
  logBrokerApiResponse,
  loggedApiCall,
  redactSensitive,
  sanitizeEndpoint,
} from "../src/modules/broker/brokerResponseLogger";

const ORIGINAL_FLAG = process.env.LOG_BROKER_API_RESPONSES;

function restoreFlag() {
  if (ORIGINAL_FLAG === undefined) delete process.env.LOG_BROKER_API_RESPONSES;
  else process.env.LOG_BROKER_API_RESPONSES = ORIGINAL_FLAG;
}

describe("brokerResponseLogger", () => {
  beforeEach(() => {
    delete process.env.LOG_BROKER_API_RESPONSES;
  });

  afterEach(() => {
    restoreFlag();
    vi.restoreAllMocks();
  });

  describe("isBrokerApiResponseLoggingEnabled", () => {
    it("defaults to false and only enables for explicit truthy values", () => {
      expect(isBrokerApiResponseLoggingEnabled()).toBe(false);

      for (const value of ["", "false", "0", "no", "off", "fals", "maybe"]) {
        process.env.LOG_BROKER_API_RESPONSES = value;
        expect(isBrokerApiResponseLoggingEnabled()).toBe(false);
      }

      for (const value of ["true", "TRUE", "1", "yes", "on", " true "]) {
        process.env.LOG_BROKER_API_RESPONSES = value;
        expect(isBrokerApiResponseLoggingEnabled()).toBe(true);
      }
    });
  });

  describe("sanitizeEndpoint", () => {
    it("redacts sensitive query parameters while preserving non-sensitive ones", () => {
      const url = "/app/generateAccessToken?dhanClientId=12345&pin=1111&totp=999999&status=ACTIVE";
      expect(sanitizeEndpoint(url)).toBe(
        "/app/generateAccessToken?dhanClientId=12345&pin=[REDACTED]&totp=[REDACTED]&status=ACTIVE",
      );
      expect(sanitizeEndpoint("/orders")).toBe("/orders");
      expect(sanitizeEndpoint(undefined)).toBe("");
    });
  });

  describe("redactSensitive", () => {
    it("redacts sensitive keys recursively without mutating the source object", () => {
      const raw = {
        orderId: "ORD1",
        accessToken: "jwt-secret",
        "access-token": "header-secret",
        nested: {
          Authorization: "Bearer super-secret",
          api_key: "key-123",
          price: 2500,
          authHeader: "Bearer inline-token",
        },
        items: [{ token: "item-token", symbol: "SBIN" }],
      };

      const redacted = redactSensitive(raw);

      expect(redacted).toEqual({
        orderId: "ORD1",
        accessToken: "[REDACTED]",
        "access-token": "[REDACTED]",
        nested: {
          Authorization: "[REDACTED]",
          api_key: "[REDACTED]",
          price: 2500,
          authHeader: "Bearer [REDACTED]",
        },
        items: [{ token: "[REDACTED]", symbol: "SBIN" }],
      });
      // Original must remain untouched
      expect(raw.accessToken).toBe("jwt-secret");
      expect(raw.nested.Authorization).toBe("Bearer super-secret");
    });

    it("parses and redacts JSON string bodies", () => {
      const raw = JSON.stringify({ status: "SUCCESS", payload: { token: "abc123", id: 7 } });
      expect(redactSensitive(raw)).toEqual({
        status: "SUCCESS",
        payload: { token: "[REDACTED]", id: 7 },
      });
    });

    it("handles circular references safely", () => {
      const obj: Record<string, unknown> = { ok: true };
      obj.self = obj;
      expect(redactSensitive(obj)).toEqual({ ok: true, self: "[Circular]" });
    });
  });

  describe("logBrokerApiResponse", () => {
    it("does not log when disabled", () => {
      const spy = vi.spyOn(console, "log").mockImplementation(() => {});
      logBrokerApiResponse({
        broker: "dhan",
        method: "post",
        endpoint: "/orders",
        status: 200,
        body: { orderId: "1" },
      });
      expect(spy).not.toHaveBeenCalled();
    });

    it("logs structured JSON via logger when enabled and redacts headers/tokens", () => {
      process.env.LOG_BROKER_API_RESPONSES = "true";
      const spy = vi.spyOn(console, "log").mockImplementation(() => {});

      logBrokerApiResponse({
        broker: "dhan",
        method: "post",
        endpoint: "/orders",
        status: 200,
        headers: { "access-token": "secret", "content-type": "application/json" },
        body: { orderId: "1", token: "tok-1" },
      });

      expect(spy).toHaveBeenCalledTimes(1);
      const line = String(spy.mock.calls[0][0]);
      expect(line.startsWith("BROKER_API_RESPONSE ")).toBe(true);
      const parsed = JSON.parse(line.slice("BROKER_API_RESPONSE ".length));
      expect(parsed).toEqual({
        broker: "dhan",
        method: "POST",
        endpoint: "/orders",
        status: 200,
        headers: { "access-token": "[REDACTED]", "content-type": "application/json" },
        body: { orderId: "1", token: "[REDACTED]" },
      });
    });
  });

  describe("attachBrokerResponseLogger", () => {
    it("logs success and error responses without altering return values or thrown errors", async () => {
      process.env.LOG_BROKER_API_RESPONSES = "true";
      const spy = vi.spyOn(console, "log").mockImplementation(() => {});

      let onFulfilled!: (res: AxiosResponse) => AxiosResponse;
      let onRejected!: (err: unknown) => Promise<never>;
      const fakeHttp = {
        interceptors: {
          response: {
            use: (f: typeof onFulfilled, r: typeof onRejected) => {
              onFulfilled = f;
              onRejected = r;
            },
          },
        },
      } as unknown as AxiosInstance;

      attachBrokerResponseLogger(fakeHttp, "groww");

      const okRes = {
        status: 200,
        data: { status: "SUCCESS", payload: { id: "g1" } },
        config: { method: "get", url: "/v1/user/detail" },
      } as AxiosResponse;
      expect(onFulfilled(okRes)).toBe(okRes);

      const err = Object.assign(new Error("Request failed"), {
        config: { method: "post", url: "/v1/order/create" },
        response: { status: 429, data: { error: { code: "RL", message: "Too many" } } },
      });
      await expect(onRejected(err)).rejects.toBe(err);

      expect(spy).toHaveBeenCalledTimes(2);
      const first = JSON.parse(String(spy.mock.calls[0][0]).slice("BROKER_API_RESPONSE ".length));
      expect(first).toEqual({
        broker: "groww",
        method: "GET",
        endpoint: "/v1/user/detail",
        status: 200,
        body: { status: "SUCCESS", payload: { id: "g1" } },
      });
      const second = JSON.parse(String(spy.mock.calls[1][0]).slice("BROKER_API_RESPONSE ".length));
      expect(second).toEqual({
        broker: "groww",
        method: "POST",
        endpoint: "/v1/order/create",
        status: 429,
        body: { error: { code: "RL", message: "Too many" } },
        error: "Request failed",
      });
    });
  });

  describe("loggedApiCall", () => {
    it("logs success and error responses for direct axios calls and preserves behavior", async () => {
      process.env.LOG_BROKER_API_RESPONSES = "true";
      const spy = vi.spyOn(console, "log").mockImplementation(() => {});

      const okRes = {
        status: 200,
        data: { accessToken: "secret-jwt", expiryTime: "2026-12-30" },
      } as AxiosResponse;
      const result = await loggedApiCall("dhan", "GET", "/RenewToken", async () => okRes);
      expect(result).toBe(okRes);

      const boom = Object.assign(new Error("Unauthorized"), {
        response: { status: 401, data: { errorCode: "DH-901" } },
      });
      await expect(
        loggedApiCall("dhan", "GET", "/ip/getIP", async () => {
          throw boom;
        }),
      ).rejects.toBe(boom);

      expect(spy).toHaveBeenCalledTimes(2);
      const first = JSON.parse(String(spy.mock.calls[0][0]).slice("BROKER_API_RESPONSE ".length));
      expect(first).toEqual({
        broker: "dhan",
        method: "GET",
        endpoint: "/RenewToken",
        status: 200,
        body: { accessToken: "[REDACTED]", expiryTime: "2026-12-30" },
      });
      const second = JSON.parse(String(spy.mock.calls[1][0]).slice("BROKER_API_RESPONSE ".length));
      expect(second).toEqual({
        broker: "dhan",
        method: "GET",
        endpoint: "/ip/getIP",
        status: 401,
        body: { errorCode: "DH-901" },
        error: "Unauthorized",
      });
    });
  });
});

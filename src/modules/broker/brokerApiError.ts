/**
 * Broker-neutral API error used by trade services and audit logging.
 */

export class BrokerApiError extends Error {
  public readonly broker: string;
  public readonly httpStatus: number | undefined;
  public readonly errorCode: string | undefined;
  public readonly brokerMessage: string | undefined;
  public readonly requestBody: unknown;
  public readonly responseBody: unknown;
  public readonly retryable: boolean;
  public readonly authExpired: boolean;
  public readonly holdingsAuthRequired: boolean;

  constructor(opts: {
    message: string;
    broker: string;
    httpStatus?: number;
    errorCode?: string;
    brokerMessage?: string;
    requestBody?: unknown;
    responseBody?: unknown;
    retryable?: boolean;
    authExpired?: boolean;
    holdingsAuthRequired?: boolean;
  }) {
    super(opts.message);
    this.name = "BrokerApiError";
    this.broker = opts.broker;
    this.httpStatus = opts.httpStatus;
    this.errorCode = opts.errorCode;
    this.brokerMessage = opts.brokerMessage;
    this.requestBody = opts.requestBody;
    this.responseBody = opts.responseBody;
    this.retryable = opts.retryable ?? false;
    this.authExpired = opts.authExpired ?? false;
    this.holdingsAuthRequired = opts.holdingsAuthRequired ?? false;
  }

  toAuditPayload(): Record<string, unknown> {
    return {
      error: this.message,
      broker: this.broker,
      httpStatus: this.httpStatus,
      errorCode: this.errorCode,
      brokerMessage: this.brokerMessage,
      retryable: this.retryable,
      authExpired: this.authExpired,
      holdingsAuthRequired: this.holdingsAuthRequired,
      requestBody: this.requestBody,
      responseBody: this.responseBody,
    };
  }
}

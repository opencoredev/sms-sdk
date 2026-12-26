/**
 * SMSBoosting adapter for the A2P SMS Boosting v1 API
 * (`POST https://login.smsboosting.com/sms-boot/sms/boosting/v1/messages/simple`).
 *
 * This adapter is intentionally a *secondary* upstream. The SDK's fallback
 * semantics mean it is only reached after a primary provider proves a known
 * rejection, so teams can evaluate an additional route for selected
 * destinations without replacing their existing provider.
 *
 * @packageDocumentation
 */

import type {
  AdapterMessage,
  AdapterSendOutcome,
  ProviderOptionValue,
  ProviderOptionsOf,
  ProviderOptionsSpec,
  RejectionCategory,
  SmsAdapter,
  SmsCapabilities,
  ValidationIssue,
} from "../core/adapters.js";
import { ConfigurationError } from "../core/errors.js";
import {
  bearerAuthorization,
  exchange,
  freezeCapabilities,
  freezeProviderOptionsSpec,
  isRecord,
  parseJson,
  parseRetryAfter,
  providerInfo,
  readCode,
  readString,
  resolveBaseUrl,
  resolveFetcher,
  unknownForStatus,
  type FetchLike,
} from "../core/http.js";

/** Exported for the doctor CLI catalog (same shape as other adapters' SUPPORT_NOTES). */
export const SMSBOOSTING_SUPPORT_NOTES: readonly string[] = [
  "Public API contract documents send, status and history; webhook signature verification and inbound parsing are not documented, so those capabilities are disabled.",
  "Rejection codes are mapped conservatively: undocumented codes fall back to `request`, which does not trigger failover.",
];

/** Options for {@link smsboosting}. */
export type SmsBoostingOptions = {
  /** Bearer API key issued by the SMSBoosting account. */
  readonly apiKey: string;
  /** Default sender ID. Destination-market sender rules are applied upstream. */
  readonly from?: string;
  /** API origin. Default `https://login.smsboosting.com/sms-boot/sms/boosting/v1`. */
  readonly baseUrl?: string;
  /** Custom `fetch`, for tests or runtimes without a global one. */
  readonly fetch?: FetchLike;
};

/**
 * Only capabilities confirmed by the public API contract are enabled.
 * Anything not documented is `false`, per CONTRIBUTING.md.
 */
export const SMSBOOSTING_CAPABILITIES: SmsCapabilities = freezeCapabilities({
  sendText: true,
  mms: false,
  scheduling: false,
  validityPeriod: null,
  webhookUrlOverride: false,
  inbound: false,
  deliveryReceipts: true,
  senderTypes: ["alphanumeric", "long_code"],
  nativeIdempotency: false,
});

const SMSBOOSTING_SPEC_SOURCE = {
  options: {},
  reserved: ["to", "from", "text"],
} as const satisfies ProviderOptionsSpec;

/** SMSBoosting-specific send options: `providerOptions.smsboosting`. */
export const SMSBOOSTING_PROVIDER_OPTIONS = freezeProviderOptionsSpec(SMSBOOSTING_SPEC_SOURCE);
export type SmsBoostingSendOptions = ProviderOptionsOf<typeof SMSBOOSTING_PROVIDER_OPTIONS>;

declare module "../index.js" {
  interface SmsProviderOptions {
    /** Applies only when the `smsboosting` adapter sends. */
    readonly smsboosting?: SmsBoostingSendOptions;
  }
}

export type SmsBoostingMessageRequest = {
  [option: string]: ProviderOptionValue | undefined;
  to: string;
  from?: string;
  text: string;
};

/** Builds the JSON body for `POST /messages/simple`. */
export function buildSmsBoostingRequest(message: AdapterMessage): SmsBoostingMessageRequest {
  const request: SmsBoostingMessageRequest = { to: message.to, text: message.body };
  if (message.from.kind !== "messaging_service") {
    request.from = message.from.value;
  }
  for (const field of message.providerFields ?? []) {
    request[field.wire] = field.value;
  }
  return request;
}

function validateSmsBoostingMessage(message: AdapterMessage): ValidationIssue[] {
  if (message.mediaUrls.length > 0) {
    return [{ code: "unsupported_field", field: "mediaUrls", message: "SMSBoosting documents text SMS only; MMS is not supported." }];
  }
  if (message.sendAt !== undefined) {
    return [{ code: "unsupported_field", field: "sendAt", message: "SMSBoosting does not document scheduled sending." }];
  }
  return [];
}

/** Maps a 4xx to a rejection category. Only categories where another provider could plausibly accept the same message trigger fallback. */
export function smsBoostingRejectionCategory(status: number, code: string | undefined): RejectionCategory {
  if (status === 401 || status === 403 || code === "AUTH" || code === "INVALID_KEY") return "auth";
  if (status === 429 || code === "RATE_LIMIT") return "rate_limited";
  if (code === "INVALID_SENDER" || code === "SENDER_NOT_ALLOWED") return "sender";
  if (code === "ACCOUNT_DISABLED" || code === "INSUFFICIENT_BALANCE") return "account";
  if (code === "OPT_OUT" || code === "BLOCKED" || code === "COMPLIANCE") return "compliance";
  return "request";
}

/** Maps the HTTP response to an adapter outcome. `accepted` only with a documented message id; 5xx / network / malformed are `unknown`. */
export function interpretSmsBoostingResponse(status: number, text: string, headers: Headers): AdapterSendOutcome {
  const requestId = headers.get("x-request-id");
  const body = parseJson(text);
  if (status >= 200 && status < 300) {
    const data = isRecord(body) ? (isRecord(body["data"]) ? body["data"] : body) : undefined;
    const id = data === undefined ? undefined : (readString(data, "messageId") ?? readString(data, "id") ?? readString(data, "msgId"));
    if (id === undefined) {
      return { kind: "unknown", reason: "malformed_response", details: providerInfo({ provider: "smsboosting", httpStatus: status, requestId }) };
    }
    return { kind: "accepted", providerId: id, delivery: "queued" };
  }
  if (status >= 400 && status < 500) {
    const err = isRecord(body) ? (isRecord(body["error"]) ? body["error"] : body) : undefined;
    const code = err === undefined ? undefined : (readCode(err, "code") ?? readCode(err, "errorCode"));
    const message = err === undefined ? undefined : (readString(err, "message") ?? readString(err, "msg"));
    const category = smsBoostingRejectionCategory(status, code);
    if (status === 429 && category !== "rate_limited") return unknownForStatus("smsboosting", status, requestId);
    const retryAfterMs = category === "rate_limited" ? parseRetryAfter(headers.get("retry-after")) : undefined;
    return {
      kind: "rejected",
      category,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      details: providerInfo({ provider: "smsboosting", httpStatus: status, code, message, requestId }),
    };
  }
  return unknownForStatus("smsboosting", status, requestId);
}

/** Creates an SMSBoosting adapter. */
export function smsboosting(options: SmsBoostingOptions): SmsAdapter {
  if (options.apiKey.length === 0) throw new ConfigurationError("smsboosting requires apiKey");
  const fetcher = resolveFetcher(options.fetch);
  const url = resolveBaseUrl(options.baseUrl, "https://login.smsboosting.com/sms-boot/sms/boosting/v1", "smsboosting");
  const authorization = bearerAuthorization(options.apiKey, "smsboosting");
  return {
    name: "smsboosting",
    capabilities: SMSBOOSTING_CAPABILITIES,
    support: {
      status: "partial",
      notes: SMSBOOSTING_SUPPORT_NOTES,
    },
    providerOptions: SMSBOOSTING_PROVIDER_OPTIONS,
    validate: validateSmsBoostingMessage,
    async send(message, context) {
      const response = await exchange(fetcher, `${url}/messages/simple`, {
        method: "POST",
        headers: { Authorization: authorization, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(buildSmsBoostingRequest(message)),
        signal: context.signal,
      });
      if (response.kind === "failed") return { kind: "unknown", reason: response.reason, cause: response.cause };
      return interpretSmsBoostingResponse(response.status, response.text, response.headers);
    },
  };
}

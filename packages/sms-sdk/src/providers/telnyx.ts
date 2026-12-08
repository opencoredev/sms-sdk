/**
 * Telnyx adapter for the Messaging API v2 (`POST /v2/messages`).
 *
 * @see https://developers.telnyx.com/api/messaging/send-message
 * @packageDocumentation
 */

import type {
  AdapterMessage,
  AdapterSendOutcome,
  Delivery,
  MessageLookupOutcome,
  ProviderOptionValue,
  ProviderOptionsOf,
  ProviderOptionsSpec,
  RejectionCategory,
  SmsAdapter,
  SmsCapabilities,
  SmsFrom,
  ValidationIssue,
} from "../core/adapters.js";
import { ConfigurationError } from "../core/errors.js";
import {
  bearerAuthorization,
  exchange,
  foundMessage,
  freezeCapabilities,
  freezeProviderOptionsSpec,
  isRecord,
  lookupFailureForStatus,
  malformedLookup,
  parseJson,
  parseRetryAfter,
  providerInfo,
  readCode,
  readString,
  resolveBaseUrl,
  resolveFetcher,
  unknownForStatus,
  type FetchLike,
  freezeSender,
} from "../core/http.js";

/** Options for {@link telnyx}. */
export type TelnyxOptions = {
  /** API v2 key, sent as a Bearer token. */
  readonly apiKey: string;
  /** Default sender: a Telnyx number, short code, alphanumeric ID, or `{ messagingService: profileId }` for a number pool. */
  readonly from?: SmsFrom;
  /**
   * Messaging profile ID sent with every message. Telnyx requires it for
   * alphanumeric sender IDs.
   */
  readonly messagingProfileId?: string;
  /** API origin. Default `https://api.telnyx.com`. */
  readonly baseUrl?: string;
  /** Custom `fetch`, for tests or runtimes without a global one. */
  readonly fetch?: FetchLike;
};

// Telnyx documents validity_period_secs in milliseconds with no explicit min/max bounds;
// cap seconds so validityPeriodSec * 1000 stays within JS safe integers.
const TELNYX_MAX_VALIDITY_PERIOD_SEC = Math.floor(Number.MAX_SAFE_INTEGER / 1000);

/** Static capabilities of the Telnyx adapter. */
export const TELNYX_CAPABILITIES: SmsCapabilities = freezeCapabilities({
  sendText: true,
  mms: true,
  scheduling: true,
  validityPeriod: { minSec: 1, maxSec: TELNYX_MAX_VALIDITY_PERIOD_SEC },
  webhookUrlOverride: true,
  inbound: true,
  deliveryReceipts: true,
  senderTypes: ["long_code", "toll_free", "short_code", "alphanumeric", "messaging_service"],
  nativeIdempotency: false,
});

const TELNYX_SPEC_SOURCE = {
  options: {
    /** `subject`: subject of a multimedia message. */
    subject: { type: "string", wire: "subject" },
    /** `webhook_failover_url`: backup URL for this message's webhooks when `webhookUrl` fails. */
    webhookFailoverUrl: { type: "string", wire: "webhook_failover_url", pattern: /^https?:\/\// },
    /** `use_profile_webhooks`: also send webhooks to the messaging profile's URLs. Telnyx defaults to `true`. */
    useProfileWebhooks: { type: "boolean", wire: "use_profile_webhooks" },
    /** `auto_detect`: flag unusually long SMS that exceed the recommended number of parts. */
    autoDetect: { type: "boolean", wire: "auto_detect" },
    /** `encoding`: `"gsm7"` fails with a 400 on characters outside GSM-7; `"ucs2"` turns off smart encoding. Default `"auto"`. */
    encoding: { type: "enum", wire: "encoding", values: ["auto", "gsm7", "ucs2"] },
  },
  reserved: ["to", "from", "messaging_profile_id", "text", "media_urls", "type", "webhook_url", "send_at", "validity_period_secs"],
} as const satisfies ProviderOptionsSpec;

/**
 * Telnyx `POST /v2/messages` parameters accepted in `providerOptions.telnyx`,
 * from the Send a message reference. Parameters the SDK sets from portable
 * fields or adapter options are reserved.
 *
 * @see https://developers.telnyx.com/api/messaging/send-message
 */
export const TELNYX_PROVIDER_OPTIONS = freezeProviderOptionsSpec(TELNYX_SPEC_SOURCE);

/** Telnyx-specific send options: `providerOptions.telnyx`. */
export type TelnyxSendOptions = ProviderOptionsOf<typeof TELNYX_PROVIDER_OPTIONS>;

declare module "../index.js" {
  interface SmsProviderOptions {
    /** Telnyx send parameters. Applies only when the `telnyx` adapter sends. */
    readonly telnyx?: TelnyxSendOptions;
  }
}

/** Request body for `POST /v2/messages`. Provider options add their own keys. */
export type TelnyxMessageRequest = {
  [option: string]: ProviderOptionValue | string[] | undefined;
  to: string;
  from?: string;
  messaging_profile_id?: string;
  text?: string;
  media_urls?: string[];
  type?: "SMS" | "MMS";
  webhook_url?: string;
  send_at?: string;
  validity_period_secs?: number;
};

/**
 * Creates a Telnyx adapter.
 *
 * Sends JSON to `POST /v2/messages` with `Authorization: Bearer <apiKey>`.
 * A `{ messagingService }` sender is sent as `messaging_profile_id` with no
 * `from`, which uses the profile's number pool. `getMessage` fetches
 * `GET /v2/messages/{id}`.
 *
 * @throws {ConfigurationError} when `apiKey` is empty.
 */
export function telnyx(options: TelnyxOptions): SmsAdapter {
  if (!isRecord(options)) {
    throw new ConfigurationError("Telnyx options must be an object.");
  }
  let rawApiKey: unknown;
  let messagingProfileId: string | undefined;
  let rawBaseUrl: unknown;
  let rawFetch: unknown;
  let rawFrom: SmsFrom | undefined;
  try {
    rawApiKey = options.apiKey;
    messagingProfileId = options.messagingProfileId;
    rawBaseUrl = options.baseUrl;
    rawFetch = options.fetch;
    rawFrom = freezeSender(options.from);
  } catch {
    throw new ConfigurationError("Telnyx options could not be read.");
  }
  if (typeof rawApiKey !== "string" || rawApiKey.length === 0) {
    throw new ConfigurationError("Telnyx apiKey is required.");
  }
  if (messagingProfileId !== undefined && typeof messagingProfileId !== "string") {
    throw new ConfigurationError("Telnyx messagingProfileId must be a string.");
  }
  const baseUrl = resolveBaseUrl(rawBaseUrl as string | undefined, "https://api.telnyx.com", "Telnyx");
  const url = `${baseUrl}/v2/messages`;
  const fetcher: FetchLike = resolveFetcher(rawFetch as FetchLike | undefined, "Telnyx");
  const authorization = bearerAuthorization(rawApiKey, "Telnyx");

  return {
    name: "telnyx",
    capabilities: TELNYX_CAPABILITIES,
    support: { status: "supported", notes: [] },
    // A private copy: Object.freeze cannot stop RegExp.prototype.compile on exported patterns.
    providerOptions: freezeProviderOptionsSpec(TELNYX_SPEC_SOURCE),
    ...(rawFrom === undefined ? {} : { defaultFrom: rawFrom }),

    validate(message) {
      return validateTelnyxMessage(message, messagingProfileId);
    },

    async send(message, context) {
      const response = await exchange(fetcher, url, {
        method: "POST",
        headers: {
          Authorization: authorization,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(buildTelnyxRequest(message, messagingProfileId)),
        signal: context.signal,
      });
      if (response.kind === "failed") {
        return { kind: "unknown", reason: response.reason, cause: response.cause };
      }
      return interpretTelnyxResponse(response.status, response.text, response.headers);
    },

    async getMessage(providerId, context) {
      const response = await exchange(fetcher, `${url}/${encodeURIComponent(providerId)}`, {
        method: "GET",
        headers: { Authorization: authorization, Accept: "application/json" },
        signal: context.signal,
      });
      if (response.kind === "failed") {
        return { kind: "failed", reason: response.reason, cause: response.cause };
      }
      return interpretTelnyxLookup(providerId, response.status, response.text, response.headers);
    },
  };
}

/** Builds the JSON body for `POST /v2/messages`. */
export function buildTelnyxRequest(message: AdapterMessage, messagingProfileId: string | undefined): TelnyxMessageRequest {
  const request: TelnyxMessageRequest = { to: message.to };
  if (message.from.kind === "messaging_service") {
    request.messaging_profile_id = message.from.value;
  } else {
    request.from = message.from.value;
    if (messagingProfileId !== undefined) {
      request.messaging_profile_id = messagingProfileId;
    }
  }
  if (message.body.length > 0) {
    request.text = message.body;
  }
  if (message.mediaUrls.length > 0) {
    request.media_urls = [...message.mediaUrls];
    request.type = "MMS";
  }
  if (message.webhookUrl !== undefined) {
    request.webhook_url = message.webhookUrl;
  }
  if (message.sendAt !== undefined) {
    request.send_at = message.sendAt.toISOString();
  }
  if (message.validityPeriodSec !== undefined) {
    request.validity_period_secs = message.validityPeriodSec * 1000;
  }
  for (const field of message.providerFields ?? []) {
    request[field.wire] = field.value;
  }
  return request;
}

function validateTelnyxMessage(message: AdapterMessage, messagingProfileId: string | undefined): ValidationIssue[] {
  if (message.from.kind === "alphanumeric" && messagingProfileId === undefined) {
    return [
      {
        code: "invalid_sender",
        field: "from",
        message: "Telnyx requires messagingProfileId on the adapter to send from an alphanumeric sender ID.",
      },
    ];
  }
  return [];
}

/** Maps a Telnyx HTTP response to an adapter outcome. */
export function interpretTelnyxResponse(status: number, text: string, headers: Headers): AdapterSendOutcome {
  const requestId = headers.get("x-request-id");
  const body = parseJson(text);

  if (status >= 200 && status < 300) {
    const data = isRecord(body) && isRecord(body["data"]) ? body["data"] : undefined;
    const id = data === undefined ? undefined : readString(data, "id");
    if (data === undefined || id === undefined) {
      return {
        kind: "unknown",
        reason: "malformed_response",
        details: providerInfo({ provider: "telnyx", httpStatus: status, requestId }),
      };
    }
    return { kind: "accepted", providerId: id, delivery: telnyxDelivery(firstRecipientStatus(data)) };
  }

  if (status >= 400 && status < 500) {
    const firstError = firstTelnyxError(body);
    const code = firstError === undefined ? undefined : readCode(firstError, "code");
    const message = firstError === undefined ? undefined : (readString(firstError, "detail") ?? readString(firstError, "title"));
    const category = telnyxRejectionCategory(status, code);
    if (status === 429 && category !== "rate_limited") {
      // Only a documented rate-limit error proves the message was not created.
      // A bare 429, for example from a proxy, is unknown.
      return unknownForStatus("telnyx", status, requestId);
    }
    const retryAfterMs = category === "rate_limited" ? parseRetryAfter(headers.get("retry-after")) : undefined;
    return {
      kind: "rejected",
      category,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      details: providerInfo({ provider: "telnyx", httpStatus: status, code, message, requestId }),
    };
  }

  return unknownForStatus("telnyx", status, requestId);
}

/** Maps a Telnyx message retrieve response to a lookup outcome. A 404 is `not_found`. */
export function interpretTelnyxLookup(providerId: string, status: number, text: string, headers: Headers): MessageLookupOutcome {
  const requestId = headers.get("x-request-id");
  const body = parseJson(text);
  if (status >= 200 && status < 300) {
    const data = isRecord(body) && isRecord(body["data"]) ? body["data"] : undefined;
    if (data === undefined || readString(data, "id") === undefined) {
      return malformedLookup("telnyx", status, requestId);
    }
    const providerStatus = firstRecipientStatus(data);
    const firstError = firstTelnyxError(data);
    const errorCode = firstError === undefined ? undefined : readCode(firstError, "code");
    return foundMessage({
      provider: "telnyx",
      providerId,
      delivery: telnyxDelivery(providerStatus, errorCode),
      providerStatus,
      errorCode,
    });
  }
  if (status === 404) {
    return { kind: "not_found" };
  }
  const firstError = firstTelnyxError(body);
  return lookupFailureForStatus({
    provider: "telnyx",
    status,
    requestId,
    code: firstError === undefined ? undefined : readCode(firstError, "code"),
    message: firstError === undefined ? undefined : (readString(firstError, "detail") ?? readString(firstError, "title")),
  });
}

/**
 * Rejection category for a Telnyx 4xx, from the error codes in Telnyx's
 * published error catalog. Unlisted codes are `request`. Only codes 10011 and
 * 40318 are `rate_limited`; the HTTP status alone proves nothing.
 */
export function telnyxRejectionCategory(status: number, code: string | undefined): RejectionCategory {
  switch (code) {
    case "10009":
    case "10010":
    case "20001":
    case "20002":
    case "20003":
    case "20006":
    case "20008":
      return "auth";
    case "10011":
    case "40318":
      return "rate_limited";
    case "40300":
    case "40322":
      return "compliance";
    case "40310":
    case "40301":
    case "40319":
      return "recipient";
    case "40305":
    case "40306":
    case "40308":
    case "40315":
    case "40320":
    case "40321":
    case "40329":
    case "40330":
      return "sender";
    case "20013":
    case "20100":
    case "40309":
    case "40312":
    case "40314":
    case "40331":
    case "40333":
      return "account";
    default:
      break;
  }
  if (status === 401 || status === 403) {
    return "auth";
  }
  return "request";
}

const TELNYX_FILTERED_CODES = new Set(["40002", "40003", "40322"]);

/** Delivery value for a Telnyx recipient `status`, mapping carrier-filter codes to `filtered`. */
export function telnyxDelivery(status: string | undefined, errorCode?: string): Delivery {
  switch (status) {
    case "queued":
    case "sending":
      return "queued";
    case "sent":
    case "delivery_unconfirmed":
      return "sent";
    case "delivered":
      return "delivered";
    case "sending_failed":
    case "delivery_failed":
    case "expired":
      return errorCode !== undefined && TELNYX_FILTERED_CODES.has(errorCode) ? "filtered" : "undelivered";
    default:
      return "unknown";
  }
}

function firstRecipientStatus(data: Record<string, unknown>): string | undefined {
  const recipients = data["to"];
  if (!Array.isArray(recipients)) {
    return undefined;
  }
  const first: unknown = recipients[0];
  return isRecord(first) ? readString(first, "status") : undefined;
}

function firstTelnyxError(body: unknown): Record<string, unknown> | undefined {
  if (!isRecord(body) || !Array.isArray(body["errors"])) {
    return undefined;
  }
  const first: unknown = body["errors"][0];
  return isRecord(first) ? first : undefined;
}

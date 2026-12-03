import { ConfigurationError, WebhookPayloadError, WebhookSignatureError } from "../core/errors.js";
import { hmac, sha256Hex, timingSafeEqual, toBase64 } from "../core/crypto.js";
import { isRecord } from "../core/http.js";
import { inboundEvent, type MessageStatusType, type SmsEvent, type SmsEventBase } from "./events.js";
import {
  paramsToRecord,
  readFormParams,
  readHeaderString,
  readWebhookRequest,
  requireField,
  resolveSignedUrl,
  skipVerification,
  snapshotWebhookOptions,
  type SignedUrlOptions,
  type WebhookCommonOptions,
} from "./shared.js";

/** Options for {@link parseTwilioWebhook}. */
export type TwilioWebhookOptions = WebhookCommonOptions &
  SignedUrlOptions & {
    /** The primary Auth Token of the account that owns the number. */
    readonly credentials: { readonly authToken: string };
  };

/**
 * Computes `X-Twilio-Signature`: Base64(HMAC-SHA1(authToken, url + sorted
 * params)). Parameters are sorted by name (case-sensitive), repeated names
 * by value, and each name and value appended with no delimiter.
 */
export async function computeTwilioSignature(input: {
  readonly authToken: string;
  readonly url: string;
  readonly params: ReadonlyArray<readonly [string, string]>;
}): Promise<string> {
  let authToken: unknown;
  let url: unknown;
  let params: unknown;
  try {
    if (!isRecord(input)) {
      throw new ConfigurationError("Twilio signature verification requires a non-empty authToken.");
    }
    authToken = input.authToken;
    url = input.url;
    params = input.params;
  } catch (error) {
    if (error instanceof ConfigurationError) {
      throw error;
    }
    throw new ConfigurationError("Twilio signature verification requires valid options.");
  }
  if (typeof authToken !== "string" || authToken.length === 0) {
    throw new ConfigurationError("Twilio signature verification requires a non-empty authToken.");
  }
  validateTwilioUrl(url);
  const safeParams = snapshotTwilioParams(params);
  const grouped = new Map<string, string[]>();
  for (const [key, value] of safeParams) {
    grouped.set(key, [...(grouped.get(key) ?? []), value]);
  }
  let data = url as string;
  for (const key of [...grouped.keys()].sort()) {
    for (const value of (grouped.get(key) ?? []).sort()) {
      data += key + value;
    }
  }
  return toBase64(await hmac("SHA-1", authToken, data));
}

function snapshotTwilioParams(rawParams: unknown): readonly (readonly [string, string])[] {
  try {
    if (!Array.isArray(rawParams)) {
      throw new ConfigurationError("Twilio signature verification requires params as an array of [name, value] pairs.");
    }
    const pairs: Array<readonly [string, string]> = [];
    for (const pair of rawParams) {
      if (!Array.isArray(pair) || pair.length !== 2) {
        throw new ConfigurationError("Twilio signature verification requires params as an array of [name, value] string pairs.");
      }
      const key: unknown = pair[0];
      const value: unknown = pair[1];
      if (typeof key !== "string" || typeof value !== "string") {
        throw new ConfigurationError("Twilio signature verification requires params as an array of [name, value] string pairs.");
      }
      pairs.push([key, value]);
    }
    return pairs;
  } catch (error) {
    if (error instanceof ConfigurationError) {
      throw error;
    }
    throw new ConfigurationError("Twilio signature verification requires params as an array of [name, value] string pairs.");
  }
}

/**
 * Checks `X-Twilio-Signature`. Twilio may sign the URL with or without the
 * default port, so both forms are tried.
 */
export async function verifyTwilioSignature(input: {
  readonly authToken: string;
  readonly url: string;
  readonly params: ReadonlyArray<readonly [string, string]>;
  readonly signature: string;
}): Promise<boolean> {
  let authToken: unknown;
  let url: unknown;
  let params: unknown;
  let signature: unknown;
  try {
    if (!isRecord(input)) {
      throw new ConfigurationError("Twilio signature verification requires a non-empty authToken.");
    }
    authToken = input.authToken;
    url = input.url;
    params = input.params;
    signature = input.signature;
  } catch (error) {
    if (error instanceof ConfigurationError) {
      throw error;
    }
    throw new ConfigurationError("Twilio signature verification requires valid options.");
  }
  if (typeof authToken !== "string" || authToken.length === 0) {
    throw new ConfigurationError("Twilio signature verification requires a non-empty authToken.");
  }
  const safeParams = snapshotTwilioParams(params);
  if (typeof signature !== "string") {
    throw new ConfigurationError("Twilio signature verification requires a string signature.");
  }
  for (const candidateUrl of urlVariants(url as string)) {
    const expected = await computeTwilioSignature({
      authToken,
      url: candidateUrl,
      params: safeParams,
    });
    if (timingSafeEqual(expected, signature)) {
      return true;
    }
  }
  return false;
}

/**
 * Verifies and normalizes a Twilio Messaging webhook (inbound message or
 * status callback).
 *
 * Form-encoded requests are signed over the URL plus sorted POST parameters.
 * JSON requests carry `bodySHA256` in the query string; the body hash is
 * checked and the signature covers the URL alone.
 *
 * @throws {WebhookSignatureError} when verification fails.
 * @throws {WebhookPayloadError} when required fields are missing.
 */
export async function parseTwilioWebhook(rawOptions: TwilioWebhookOptions): Promise<SmsEvent> {
  const options = snapshotWebhookOptions<TwilioWebhookOptions>(
    rawOptions,
    ["request", "credentials", "publicUrl", "trustProxy", "unsafeSkipVerification", "detectKeywords", "now"],
    ["authToken"],
  );
  const skip = skipVerification(options);
  const { request } = options;
  const req = await readWebhookRequest(request, "twilio");
  const { rawBody } = req;
  const url = resolveSignedUrl(req, options, "twilio");
  const bodyHash = new URL(url).searchParams.get("bodySHA256");
  const contentType = readHeaderString(req.headers, "content-type", "twilio") ?? "";
  const mediaType = (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();
  const isJson = req.method.toUpperCase() !== "GET" && mediaType === "application/json";
  const jsonMode = isJson && (bodyHash !== null || skip);

  // JSON signatures cover the URL alone, so the body is parsed only after the
  // signature and body hash pass. Form parameters are part of the signature.
  const formParams = isJson ? [] : readFormParams(req, rawBody);

  if (!skip) {
    if (!isRecord(options.credentials) || typeof options.credentials.authToken !== "string" || options.credentials.authToken.length === 0) {
      throw new ConfigurationError("Twilio webhook credentials require a non-empty authToken.");
    }
    const signature = readHeaderString(req.headers, "x-twilio-signature", "twilio");
    if (signature === null || signature.length === 0) {
      throw new WebhookSignatureError("Missing X-Twilio-Signature header.", { reason: "missing_signature", provider: "twilio" });
    }
    if (isJson && bodyHash === null) {
      throw new WebhookSignatureError("Twilio JSON webhooks require a bodySHA256 query parameter.", {
        reason: "body_hash_mismatch",
        provider: "twilio",
      });
    }
    if (jsonMode && bodyHash !== null && !timingSafeEqual(await sha256Hex(rawBody), bodyHash.toLowerCase())) {
      throw new WebhookSignatureError("Twilio bodySHA256 does not match the request body.", {
        reason: "body_hash_mismatch",
        provider: "twilio",
      });
    }
    const signedParams = req.method.toUpperCase() === "GET" ? [] : formParams;
    const valid = await verifyTwilioSignature({
      authToken: options.credentials.authToken,
      url,
      params: signedParams,
      signature,
    });
    if (!valid) {
      throw new WebhookSignatureError(
        "Invalid X-Twilio-Signature. Check the auth token and that publicUrl matches the URL configured in Twilio.",
        { reason: "invalid_signature", provider: "twilio" },
      );
    }
  }

  const params = jsonMode ? jsonParams(rawBody) : formParams;
  return interpretTwilioParams(paramsToRecord(params), options.detectKeywords ?? true);
}

/** Normalizes verified Twilio webhook fields. */
export function interpretTwilioParams(fields: Record<string, string>, detectKeywords: boolean): SmsEvent {
  const messageSid = fields["MessageSid"] ?? fields["SmsSid"];
  if (messageSid === undefined || messageSid.length === 0) {
    throw new WebhookPayloadError("The twilio webhook is missing MessageSid.", { provider: "twilio" });
  }
  const status = fields["MessageStatus"] ?? fields["SmsStatus"];
  const isInbound = "Body" in fields && (status === undefined || status === "received" || status === "receiving");

  if (isInbound) {
    const base: SmsEventBase = { provider: "twilio", dedupeKey: `twilio:${messageSid}:received`, raw: fields };
    const optOutType = fields["OptOutType"]?.toUpperCase();
    return inboundEvent({
      base,
      providerId: messageSid,
      from: requireField("twilio", fields, "From"),
      to: requireField("twilio", fields, "To"),
      body: fields["Body"] ?? "",
      mediaUrls: twilioMediaUrls(fields),
      providerSignal:
        optOutType === "STOP" ? "opted_out" : optOutType === "START" ? "opted_in" : optOutType === "HELP" ? "help" : undefined,
      ...(optOutType === undefined ? {} : { providerKeyword: optOutType }),
      detectKeywords,
    });
  }

  if (status === undefined) {
    throw new WebhookPayloadError("The twilio webhook has neither Body nor MessageStatus.", { provider: "twilio" });
  }
  const base: SmsEventBase = { provider: "twilio", dedupeKey: `twilio:${messageSid}:${status}`, raw: fields };
  const errorCode = fields["ErrorCode"];
  const type = twilioStatusType(status, errorCode);
  if (type === undefined) {
    return { ...base, type: "unrecognized", providerEventType: status };
  }
  return {
    ...base,
    type,
    providerId: messageSid,
    providerStatus: status,
    ...(errorCode === undefined || errorCode.length === 0 ? {} : { errorCode }),
    ...(fields["From"] === undefined ? {} : { from: fields["From"] }),
    ...(fields["To"] === undefined ? {} : { to: fields["To"] }),
  };
}

/** Maps a Twilio `MessageStatus`; error 30007 ("Message filtered") becomes `message.filtered`. */
function twilioStatusType(status: string, errorCode: string | undefined): MessageStatusType | undefined {
  switch (status) {
    case "queued":
    case "accepted":
    case "scheduled":
    case "sending":
      return "message.queued";
    case "sent":
      return "message.sent";
    case "delivered":
      return "message.delivered";
    case "undelivered":
    case "failed":
      return errorCode === "30007" ? "message.filtered" : "message.undelivered";
    default:
      return undefined;
  }
}

function twilioMediaUrls(fields: Record<string, string>): string[] {
  const rawCount = Number(fields["NumMedia"] ?? "0");
  const count = Number.isInteger(rawCount) && rawCount > 0 ? Math.min(rawCount, 10) : 0;
  const urls: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const url = fields[`MediaUrl${index}`];
    if (url !== undefined) {
      urls.push(url);
    }
  }
  return urls;
}

function jsonParams(rawBody: string): Array<[string, string]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new WebhookPayloadError("The twilio webhook body is not valid JSON.", { provider: "twilio" });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new WebhookPayloadError("The twilio webhook JSON body is not an object.", { provider: "twilio" });
  }
  return Object.entries(parsed).flatMap(([key, value]): Array<[string, string]> =>
    typeof value === "string" ? [[key, value]] : typeof value === "number" ? [[key, String(value)]] : [],
  );
}

function validateTwilioUrl(url: unknown): URL {
  if (
    typeof url !== "string" ||
    url.length === 0 ||
    /[\p{Cc}\p{Cf}\p{Z}\s]/u.test(url) ||
    !/^https?:\/\/[^\\/?#]/i.test(url)
  ) {
    throw new ConfigurationError("Twilio signature verification requires a valid URL.");
  }
  if (url.includes("#")) {
    throw new ConfigurationError("Twilio signature verification URL must not include a fragment.");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ConfigurationError("Twilio signature verification requires a valid URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigurationError("Twilio signature verification requires an http or https URL.");
  }
  if (
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    /^https?:[\\/]*[^\\/?#]*@/i.test(url)
  ) {
    throw new ConfigurationError("Twilio signature verification URL must not include credentials.");
  }
  return parsed;
}

function urlVariants(url: string): string[] {
  const parsed = validateTwilioUrl(url);
  const defaultPort = parsed.protocol === "https:" ? "443" : "80";
  const match = url.match(/^([a-z]+:\/\/(?:\[[^\]]+\]|[^/?#:]+))(?::(\d+))?(?=[/?#]|$)/i);
  if (match === null) {
    return [url];
  }
  const [, originNoPort, explicitPort] = match;
  if (originNoPort === undefined) {
    return [url];
  }
  if (explicitPort === undefined) {
    return [url, `${originNoPort}:${defaultPort}${url.slice(originNoPort.length)}`];
  }
  if (explicitPort === defaultPort) {
    return [url, `${originNoPort}${url.slice(match[0].length)}`];
  }
  return [url];
}

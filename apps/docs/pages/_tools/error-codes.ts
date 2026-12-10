// The SMS error code lookup's model (pages/tools/sms-error-codes.astro).
// Every answer comes from the SDK's own response interpreters
// (interpretTwilioResponse and the rest): the functions each adapter runs on a
// provider's HTTP error reply. The page builds a reply in the provider's
// documented error shape, hands it to that function, and reads back what the
// SDK would do. isFallbackEligible() decides the fallback column.
// error-codes.test.ts checks that KNOWN_CODES lists every code the adapters
// recognize, with the category the SDK gives it.
//
// apps/docs has no dependency on the published package, so this imports the
// SDK source by path, the same way segments.ts does.
import type { RejectionCategory, UnknownReason } from "../../../../packages/sms-sdk/src/core/adapters.ts";
import { isFallbackEligible } from "../../../../packages/sms-sdk/src/core/errors.ts";
import { interpretBandwidthResponse } from "../../../../packages/sms-sdk/src/providers/bandwidth.ts";
import { interpretPlivoResponse } from "../../../../packages/sms-sdk/src/providers/plivo.ts";
import { interpretSinchResponse } from "../../../../packages/sms-sdk/src/providers/sinch.ts";
import { interpretTelnyxResponse } from "../../../../packages/sms-sdk/src/providers/telnyx.ts";
import { interpretTwilioResponse } from "../../../../packages/sms-sdk/src/providers/twilio.ts";
import { interpretVonageResponse } from "../../../../packages/sms-sdk/src/providers/vonage.ts";

export type LookupProvider = "twilio" | "telnyx" | "plivo" | "vonage" | "bandwidth" | "sinch";

export type ProviderInfo = {
  readonly name: string;
  /** Plivo and Bandwidth classify by HTTP status only; the code box is ignored. */
  readonly usesCode: boolean;
  readonly codeHint: string;
  /** Plivo and Bandwidth: what proves a 429 came from the provider, asked as a checkbox. */
  readonly proof?: string;
};

export const PROVIDERS: Readonly<Record<LookupProvider, ProviderInfo>> = {
  twilio: { name: "Twilio", usesCode: true, codeHint: "The code field of Twilio's error JSON, such as 21610." },
  telnyx: { name: "Telnyx", usesCode: true, codeHint: "errors[0].code in Telnyx's error JSON, such as 40318." },
  plivo: {
    name: "Plivo",
    usesCode: false,
    codeHint: "Plivo documents no error codes, so SMS SDK classifies its replies by HTTP status only.",
    proof: "The reply's JSON has a non-empty api_id (Plivo puts one on every response it writes)",
  },
  vonage: {
    name: "Vonage",
    usesCode: true,
    codeHint: "The number after # in the error's type URL, such as 1420, or throttled.",
  },
  bandwidth: {
    name: "Bandwidth",
    usesCode: false,
    codeHint: "SMS SDK classifies Bandwidth's send errors by HTTP status only.",
    proof: "The reply's JSON has a non-empty type or description string from Bandwidth",
  },
  sinch: { name: "Sinch", usesCode: true, codeHint: "The code field of Sinch's error JSON, such as 40004." },
};

export type LookupInput = {
  readonly provider: LookupProvider;
  readonly status: number;
  readonly code: string;
  /**
   * Plivo and Bandwidth: whether the reply carries the field that shows the
   * provider wrote it. Only a 429 depends on it. Defaults to false: a 429
   * proves nothing until the reader confirms that field.
   */
  readonly fromProvider?: boolean;
};

export type LookupResult =
  | { readonly kind: "invalid"; readonly message: string }
  | {
      readonly kind: "rejected";
      readonly category: RejectionCategory;
      readonly fallsBack: boolean;
      /** The error send() throws when the chain stops at this rejection. */
      readonly thrown: "ProviderAuthError" | "ProviderRateLimitedError" | "ProviderRejectedError";
    }
  | { readonly kind: "unknown"; readonly reason: UnknownReason };

/** A provider reply in the shape that provider documents for errors. */
export function errorBody(provider: LookupProvider, code: string, fromProvider = false): string {
  const value = code.trim();
  switch (provider) {
    case "twilio":
      return JSON.stringify(value ? { code: value, message: "error" } : { message: "error" });
    case "telnyx":
      return JSON.stringify({ errors: [value ? { code: value, title: "error" } : { title: "error" }] });
    case "plivo":
      // Plivo puts an api_id on every response it writes; a proxy's reply has none.
      return JSON.stringify(fromProvider ? { api_id: "00000000-0000-0000-0000-000000000000", error: "error" } : {});
    case "vonage":
      return JSON.stringify({
        type: value ? `https://developer.vonage.com/api-errors/messages#${value}` : "https://developer.vonage.com/api-errors",
        title: "error",
      });
    case "bandwidth":
      return JSON.stringify(fromProvider ? { type: "request-validation", description: "error" } : {});
    case "sinch":
      return JSON.stringify(value ? { code: value, text: "error" } : { text: "error" });
    default: {
      const exhaustive: never = provider;
      return exhaustive;
    }
  }
}

const INTERPRETERS = {
  twilio: interpretTwilioResponse,
  telnyx: interpretTelnyxResponse,
  plivo: interpretPlivoResponse,
  vonage: interpretVonageResponse,
  bandwidth: interpretBandwidthResponse,
  sinch: interpretSinchResponse,
} as const satisfies Record<LookupProvider, (status: number, text: string, headers: Headers) => unknown>;

/** What SMS SDK does when this provider answers a send with this status and code. */
export function lookup(input: LookupInput): LookupResult {
  if (!Number.isInteger(input.status) || input.status < 400 || input.status > 599) {
    return { kind: "invalid", message: "Enter the HTTP status of an error reply, from 400 to 599." };
  }
  const code = input.code.trim();
  const outcome = INTERPRETERS[input.provider](
    input.status,
    errorBody(input.provider, code, input.fromProvider ?? false),
    new Headers(),
  );
  switch (outcome.kind) {
    case "rejected": {
      const category = outcome.category;
      return {
        kind: "rejected",
        category,
        fallsBack: isFallbackEligible(category),
        thrown:
          category === "auth"
            ? "ProviderAuthError"
            : category === "rate_limited"
              ? "ProviderRateLimitedError"
              : "ProviderRejectedError",
      };
    }
    case "unknown":
      return { kind: "unknown", reason: outcome.reason };
    case "accepted":
      // An error body never carries a message ID, so this can't happen for 4xx/5xx.
      return { kind: "invalid", message: "That reply would count as accepted." };
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
}

export type CodeRow = {
  readonly provider: LookupProvider;
  readonly code: string;
  readonly category: RejectionCategory;
  /** The provider's name for the code, as recorded in packages/sms-sdk/PROVIDERS.md. */
  readonly name?: string;
};

// Every provider error code an adapter maps to a category. Codes not listed
// here are `request`. Names come from PROVIDERS.md where it records one.
export const KNOWN_CODES: readonly CodeRow[] = [
  { provider: "twilio", code: "20003", category: "auth", name: "Permission Denied" },
  { provider: "twilio", code: "20429", category: "rate_limited", name: "Too many requests" },
  { provider: "twilio", code: "21211", category: "recipient", name: "Invalid 'To'" },
  { provider: "twilio", code: "21614", category: "recipient", name: "'To' not a valid mobile number" },
  { provider: "twilio", code: "21610", category: "compliance", name: "Attempt to send to unsubscribed recipient" },
  { provider: "twilio", code: "21212", category: "sender" },
  { provider: "twilio", code: "21606", category: "sender" },
  { provider: "twilio", code: "21612", category: "sender" },
  { provider: "twilio", code: "21659", category: "sender" },
  { provider: "twilio", code: "21660", category: "sender" },
  { provider: "twilio", code: "21703", category: "sender" },
  { provider: "twilio", code: "21408", category: "account", name: "Region permission disabled" },
  { provider: "twilio", code: "21608", category: "account", name: "Trial account, unverified number" },
  { provider: "telnyx", code: "10009", category: "auth" },
  { provider: "telnyx", code: "10010", category: "auth" },
  { provider: "telnyx", code: "20001", category: "auth" },
  { provider: "telnyx", code: "20002", category: "auth" },
  { provider: "telnyx", code: "20003", category: "auth" },
  { provider: "telnyx", code: "20006", category: "auth" },
  { provider: "telnyx", code: "20008", category: "auth" },
  { provider: "telnyx", code: "10011", category: "rate_limited", name: "Too many requests" },
  { provider: "telnyx", code: "40318", category: "rate_limited", name: "Message queue full" },
  { provider: "telnyx", code: "40300", category: "compliance", name: "Blocked due to STOP message" },
  { provider: "telnyx", code: "40322", category: "compliance", name: "Blocked due to content" },
  { provider: "telnyx", code: "40310", category: "recipient", name: "Invalid 'to'" },
  { provider: "telnyx", code: "40301", category: "recipient" },
  { provider: "telnyx", code: "40319", category: "recipient" },
  { provider: "telnyx", code: "40305", category: "sender" },
  { provider: "telnyx", code: "40306", category: "sender" },
  { provider: "telnyx", code: "40308", category: "sender" },
  { provider: "telnyx", code: "40315", category: "sender" },
  { provider: "telnyx", code: "40320", category: "sender" },
  { provider: "telnyx", code: "40321", category: "sender" },
  { provider: "telnyx", code: "40329", category: "sender" },
  { provider: "telnyx", code: "40330", category: "sender" },
  { provider: "telnyx", code: "20013", category: "account" },
  { provider: "telnyx", code: "20100", category: "account" },
  { provider: "telnyx", code: "40309", category: "account" },
  { provider: "telnyx", code: "40312", category: "account" },
  { provider: "telnyx", code: "40314", category: "account" },
  { provider: "telnyx", code: "40331", category: "account" },
  { provider: "telnyx", code: "40333", category: "account" },
  { provider: "vonage", code: "1000", category: "rate_limited", name: "Throttled" },
  { provider: "vonage", code: "1241", category: "rate_limited", name: "Too many send requests" },
  { provider: "vonage", code: "throttled", category: "rate_limited", name: "Rate limit for the API" },
  { provider: "vonage", code: "1170", category: "recipient" },
  { provider: "vonage", code: "1430", category: "recipient" },
  { provider: "vonage", code: "1240", category: "compliance" },
  { provider: "vonage", code: "1476", category: "compliance" },
  { provider: "vonage", code: "1120", category: "sender" },
  { provider: "vonage", code: "1420", category: "sender" },
  { provider: "vonage", code: "1060", category: "account" },
  { provider: "vonage", code: "1080", category: "account" },
  { provider: "vonage", code: "1160", category: "account" },
  { provider: "vonage", code: "1290", category: "account" },
  { provider: "vonage", code: "1460", category: "account" },
  // Sinch: rate_limited only on an HTTP 429 (see STATUS_RULES).
  { provider: "sinch", code: "429", category: "rate_limited" },
  { provider: "sinch", code: "TOO_MANY_REQUESTS", category: "rate_limited" },
  { provider: "sinch", code: "40002", category: "recipient" },
  { provider: "sinch", code: "40003", category: "recipient" },
  { provider: "sinch", code: "40004", category: "sender" },
  { provider: "sinch", code: "40005", category: "sender" },
  { provider: "sinch", code: "40301", category: "account" },
  { provider: "sinch", code: "40302", category: "account" },
];

export type StatusRule = { readonly provider: LookupProvider; readonly rule: string };

// What the HTTP status decides. Checked against lookup() in error-codes.test.ts.
export const STATUS_RULES: readonly StatusRule[] = [
  { provider: "twilio", rule: "401 is always auth, and 403 is auth unless a listed code applies. A 429 without code 20429 is an unknown outcome." },
  { provider: "telnyx", rule: "401 and 403 are auth unless a listed code applies. A 429 without code 10011 or 40318 is an unknown outcome." },
  {
    provider: "plivo",
    rule: "401 is auth. A 429 is rate_limited only when the reply has Plivo's api_id; without one it is an unknown outcome. Every other 4xx is request.",
  },
  {
    provider: "vonage",
    rule: "401 and 403 are auth and 402 is account, unless a listed code applies. A 429 without 1000, 1241 or throttled is an unknown outcome.",
  },
  {
    provider: "bandwidth",
    rule: "401 and 403 are auth, 404 is account. A 429 is rate_limited only when the reply has a non-empty type or description string; without one it is an unknown outcome. Every other 4xx is request.",
  },
  {
    provider: "sinch",
    rule: "401 and 403 are always auth. A 429 is rate_limited only with code 429 or TOO_MANY_REQUESTS; otherwise it is an unknown outcome.",
  },
];

export const EXAMPLES: readonly LookupInput[] = [
  { provider: "twilio", status: 400, code: "21610" },
  { provider: "twilio", status: 400, code: "21606" },
  { provider: "telnyx", status: 429, code: "40318" },
  { provider: "vonage", status: 422, code: "1420" },
  { provider: "twilio", status: 503, code: "" },
];

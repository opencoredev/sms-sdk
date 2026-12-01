// The webhook signature verifier's model (pages/tools/sms-webhook-verifier.astro).
// Every pass or fail comes from the SDK's own exported verifiers
// (verifyTwilioSignature, verifyTelnyxSignature, verifyPlivoSignatureV2,
// verifyVonageSignature). They use Web Crypto only, so they run unchanged in the
// browser. This file adds the checks around them that explain which step failed.
//
// apps/docs has no dependency on the published package, so this imports the
// SDK source by path, the same way segments.ts does.
import { hmac, sha256Hex, toBase64, toBase64Url, utf8 } from "../../../../packages/sms-sdk/src/core/crypto.ts";
import { computePlivoSignatureV2, verifyPlivoSignatureV2 } from "../../../../packages/sms-sdk/src/webhooks/plivo.ts";
import { verifyTelnyxSignature } from "../../../../packages/sms-sdk/src/webhooks/telnyx.ts";
import { computeTwilioSignature, verifyTwilioSignature } from "../../../../packages/sms-sdk/src/webhooks/twilio.ts";
import { verifyVonageSignature } from "../../../../packages/sms-sdk/src/webhooks/vonage.ts";

export type VerifierProvider = "twilio" | "telnyx" | "plivo" | "vonage";

export type VerifierInput = {
  readonly provider: VerifierProvider;
  /** Twilio and Plivo: the exact URL the provider called. */
  readonly url: string;
  /** The raw request body, byte for byte. */
  readonly body: string;
  /** X-Twilio-Signature, telnyx-signature-ed25519, X-Plivo-Signature-V2, or the Vonage Authorization header. */
  readonly signature: string;
  /** Telnyx: telnyx-timestamp. Plivo: X-Plivo-Signature-V2-Nonce. Unused otherwise. */
  readonly extra: string;
  /** Twilio and Plivo auth token, Telnyx public key, or Vonage signature secret. */
  readonly secret: string;
  /** Reject a timestamp more than 5 minutes from now, as the SDK does in production. */
  readonly checkAge: boolean;
  /** Epoch milliseconds. */
  readonly now: number;
};

export type Check = { readonly label: string; readonly ok: boolean; readonly detail: string };

export type VerifierResult = {
  readonly valid: boolean;
  readonly checks: readonly Check[];
};

/** The headers and secret each provider needs, for labels on the page. */
export const PROVIDER_FIELDS: Record<
  VerifierProvider,
  { readonly name: string; readonly signature: string; readonly extra?: string; readonly secret: string; readonly url: boolean; readonly method: string }
> = {
  twilio: {
    name: "Twilio",
    signature: "X-Twilio-Signature",
    secret: "Auth Token",
    url: true,
    method: "HMAC-SHA1 of the URL plus the sorted POST parameters, base64",
  },
  telnyx: {
    name: "Telnyx",
    signature: "telnyx-signature-ed25519",
    extra: "telnyx-timestamp",
    secret: "Public key (base64)",
    url: false,
    method: "Ed25519 signature of timestamp|body, checked with your account's public key",
  },
  plivo: {
    name: "Plivo",
    signature: "X-Plivo-Signature-V2",
    extra: "X-Plivo-Signature-V2-Nonce",
    secret: "Auth Token",
    url: true,
    method: "HMAC-SHA256 of the URL without its query string plus the nonce, base64",
  },
  vonage: {
    name: "Vonage",
    signature: "Authorization",
    secret: "Signature secret",
    url: false,
    method: "HS256 JWT signed with your signature secret, with a SHA-256 hash of the body",
  },
};

const MAX_AGE_SEC = 300;

const reasonText: Record<string, string> = {
  missing_signature: "The signature header is empty.",
  malformed_signature: "The signature isn't in the format this provider sends.",
  stale_timestamp: "The signature is older than 5 minutes. Turn off the age check to test a saved webhook.",
  invalid_credentials: "The key isn't a valid key for this provider.",
  invalid_signature: "The signature doesn't match. The secret, URL or body differs from what the provider signed.",
  body_hash_mismatch: "The body isn't the one that was signed. Paste the raw body, not reformatted JSON.",
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function ageCheck(label: string, epochSec: number, now: number): Check {
  const age = Math.round(now / 1000 - epochSec);
  const fresh = Math.abs(age) <= MAX_AGE_SEC;
  return {
    label,
    ok: fresh,
    detail: fresh ? `${age} seconds old, inside the 5-minute window.` : `${age} seconds old. The SDK rejects anything older than 300 seconds.`,
  };
}

async function checkTwilio(input: VerifierInput, checks: Check[]): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(input.url.trim());
  } catch {
    checks.push({ label: "Webhook URL", ok: false, detail: "Enter the full URL Twilio calls, starting with https://." });
    return false;
  }
  checks.push({ label: "Webhook URL", ok: true, detail: url.href });

  const bodyHash = url.searchParams.get("bodySHA256");
  let params: Array<readonly [string, string]> = [];
  if (bodyHash !== null) {
    const actual = await sha256Hex(input.body);
    const matches = actual === bodyHash.toLowerCase();
    checks.push({
      label: "bodySHA256",
      ok: matches,
      detail: matches
        ? "The JSON body matches the hash in the URL. The signature covers the URL alone."
        : "The body's SHA-256 doesn't match bodySHA256 in the URL. Paste the raw body.",
    });
    if (!matches) return false;
  } else {
    params = [...new URLSearchParams(input.body.trim())];
    checks.push({
      label: "Form parameters",
      ok: params.length > 0,
      detail:
        params.length > 0
          ? `${params.length} ${params.length === 1 ? "parameter" : "parameters"}, sorted by name and appended to the URL before signing.`
          : "The body has no form parameters. Paste the raw application/x-www-form-urlencoded body.",
    });
  }

  const valid = await verifyTwilioSignature({ authToken: input.secret, url: url.href, params, signature: input.signature.trim() });
  const expected = await computeTwilioSignature({ authToken: input.secret, url: url.href, params });
  checks.push({
    label: "Signature",
    ok: valid,
    detail: valid
      ? "X-Twilio-Signature matches."
      : `Doesn't match. With this token, URL and body Twilio would have sent ${expected}. Check the URL (scheme, host, path and query exactly as in the Twilio console) and that you used the primary Auth Token.`,
  });
  return valid;
}

async function checkTelnyx(input: VerifierInput, checks: Check[]): Promise<boolean> {
  const timestamp = input.extra.trim();
  if (!/^\d+$/.test(timestamp)) {
    checks.push({ label: "telnyx-timestamp", ok: false, detail: "Enter the telnyx-timestamp header, a Unix time in seconds." });
    return false;
  }
  const age = ageCheck("telnyx-timestamp", Number(timestamp), input.now);
  checks.push(input.checkAge ? age : { ...age, ok: true, detail: `${age.detail.split(".")[0]}. Age check off.` });
  const result = await verifyTelnyxSignature({
    publicKey: input.secret.trim(),
    rawBody: input.body,
    signature: input.signature.trim(),
    timestamp,
    now: input.checkAge ? input.now : Number(timestamp) * 1000,
  });
  if (result.valid) {
    checks.push({ label: "Signature", ok: true, detail: "Ed25519 signature over timestamp|body verifies with this public key." });
    return true;
  }
  if (result.reason !== "stale_timestamp") {
    checks.push({ label: "Signature", ok: false, detail: reasonText[result.reason] ?? result.reason });
  }
  return false;
}

async function checkPlivo(input: VerifierInput, checks: Check[]): Promise<boolean> {
  const nonce = input.extra.trim();
  if (nonce.length === 0) {
    checks.push({ label: "Nonce", ok: false, detail: "Enter the X-Plivo-Signature-V2-Nonce header." });
    return false;
  }
  let expected: string;
  let valid: boolean;
  try {
    expected = await computePlivoSignatureV2({ authToken: input.secret, url: input.url.trim(), nonce });
    valid = await verifyPlivoSignatureV2({ authToken: input.secret, url: input.url.trim(), nonce, signature: input.signature.trim() });
  } catch (error) {
    checks.push({ label: "Webhook URL", ok: false, detail: errorText(error) });
    return false;
  }
  const signed = new URL(input.url.trim());
  checks.push({
    label: "Webhook URL",
    ok: true,
    detail: `Signed as ${signed.protocol}//${signed.host}${signed.pathname}. Plivo leaves the query string and the body out of V2 signatures.`,
  });
  checks.push({
    label: "Signature",
    ok: valid,
    detail: valid
      ? "X-Plivo-Signature-V2 matches."
      : `Doesn't match. With this token, URL and nonce Plivo would have sent ${expected}. Check the URL and that the token belongs to the account (or subaccount) that owns the number.`,
  });
  return valid;
}

function decodeClaims(token: string): Record<string, unknown> | undefined {
  const part = token.split(".")[1];
  if (part === undefined) return undefined;
  try {
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "="));
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

async function checkVonage(input: VerifierInput, checks: Check[]): Promise<boolean> {
  const raw = input.signature.trim();
  const authorization = /^Bearer\s/i.test(raw) ? raw : `Bearer ${raw}`;
  const claims = decodeClaims(authorization.replace(/^Bearer\s+/i, ""));
  const iat = claims?.["iat"];
  if (typeof iat !== "number") {
    checks.push({ label: "JWT", ok: false, detail: "Paste the Authorization header: Bearer followed by a JWT with an iat claim." });
    return false;
  }
  checks.push({
    label: "JWT",
    ok: true,
    detail: typeof claims?.["payload_hash"] === "string" ? "Has iat and payload_hash claims." : "Has an iat claim and no payload_hash.",
  });
  const age = ageCheck("iat", iat, input.now);
  const result = await verifyVonageSignature({
    signatureSecret: input.secret,
    authorization,
    rawBody: input.body,
    now: input.checkAge ? input.now : iat * 1000,
  });
  if (result.valid) {
    checks.push({ label: "Signature", ok: true, detail: "HS256 signature matches this signature secret." });
    checks.push(input.checkAge ? age : { ...age, detail: `${age.detail.split(".")[0]}. Age check off.`, ok: true });
    if (typeof claims?.["payload_hash"] === "string") checks.push({ label: "payload_hash", ok: true, detail: "Matches the SHA-256 of the body." });
    return true;
  }
  if (result.reason === "stale_timestamp") {
    checks.push({ label: "Signature", ok: true, detail: "HS256 signature matches this signature secret." });
    checks.push(age);
    return false;
  }
  if (result.reason === "body_hash_mismatch") {
    checks.push({ label: "Signature", ok: true, detail: "HS256 signature matches this signature secret." });
    checks.push({ label: "payload_hash", ok: false, detail: reasonText["body_hash_mismatch"] ?? "" });
    return false;
  }
  checks.push({ label: "Signature", ok: false, detail: `${reasonText[result.reason] ?? result.reason} Use the signature secret from the Vonage dashboard, not the API secret.` });
  return false;
}

/** Runs the SDK's verifier for one provider and explains each step. */
export async function verifyWebhook(input: VerifierInput): Promise<VerifierResult> {
  const fields = PROVIDER_FIELDS[input.provider];
  const checks: Check[] = [];
  if (input.secret.trim().length === 0) {
    return { valid: false, checks: [{ label: fields.secret, ok: false, detail: `Enter your ${fields.name} ${fields.secret.toLowerCase()}.` }] };
  }
  if (input.signature.trim().length === 0) {
    return { valid: false, checks: [{ label: fields.signature, ok: false, detail: `Paste the ${fields.signature} header.` }] };
  }
  try {
    const run = { twilio: checkTwilio, telnyx: checkTelnyx, plivo: checkPlivo, vonage: checkVonage }[input.provider];
    const valid = await run(input, checks);
    return { valid, checks };
  } catch (error) {
    return { valid: false, checks: [...checks, { label: "Error", ok: false, detail: errorText(error) }] };
  }
}

type Example = Omit<VerifierInput, "checkAge" | "now">;

/**
 * A request signed the way each provider signs, with a made-up secret, so the
 * page can show a passing check before you paste your own. Telnyx needs a fresh
 * Ed25519 key pair, which Web Crypto makes in the browser.
 */
export async function makeExample(provider: VerifierProvider, now: number): Promise<Example> {
  const seconds = Math.floor(now / 1000);
  switch (provider) {
    case "twilio": {
      const secret = "example_auth_token";
      const url = "https://example.com/webhooks/sms";
      const body = "MessageSid=SM00000000000000000000000000000001&MessageStatus=delivered&To=%2B15005550006&From=%2B15005550001";
      const signature = await computeTwilioSignature({ authToken: secret, url, params: [...new URLSearchParams(body)] });
      return { provider, url, body, signature, extra: "", secret };
    }
    case "plivo": {
      const secret = "example_auth_token";
      const url = "https://example.com/webhooks/sms";
      const extra = "68519302845167391042";
      const signature = await computePlivoSignatureV2({ authToken: secret, url, nonce: extra });
      return { provider, url, body: "MessageUUID=00000000-0000-0000-0000-000000000001&Status=delivered", signature, extra, secret };
    }
    case "vonage": {
      const secret = "example_signature_secret";
      const body = '{"message_uuid":"00000000-0000-0000-0000-000000000001","to":"15005550006","status":"delivered"}';
      const part = (value: unknown) => toBase64Url(utf8(JSON.stringify(value)));
      const unsigned = `${part({ alg: "HS256", typ: "JWT" })}.${part({ iat: seconds, payload_hash: await sha256Hex(body) })}`;
      const token = `${unsigned}.${toBase64Url(await hmac("SHA-256", secret, unsigned))}`;
      return { provider, url: "", body, signature: `Bearer ${token}`, extra: "", secret };
    }
    case "telnyx": {
      const body = '{"data":{"event_type":"message.finalized","payload":{"id":"40000000-0000-0000-0000-000000000001","to":[{"status":"delivered"}]}}}';
      const extra = String(seconds);
      const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
      const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
      const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, utf8(`${extra}|${body}`)));
      return { provider, url: "", body, signature: toBase64(signature), extra, secret: toBase64(publicKey) };
    }
  }
}

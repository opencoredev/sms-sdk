import { isSmsError, WebhookPayloadError } from "../core/errors.js";
import { MAX_RESPONSE_BYTES } from "../core/http.js";
import { parseSmsWebhooks, type ParseSmsWebhookOptions } from "../webhooks/index.js";
import { DOCTOR_PROVIDERS, isDoctorProvider } from "./config.js";
import type { DoctorExitCode } from "./doctor.js";
import {
  HTTP_HEADER_NAME,
  INVALID_HTTP_HEADER_VALUE,
  isMissingFlagValue,
  parseHttpUrl,
  splitFlagToken,
  trimHttpOws,
  type CliOptions,
} from "./shared.js";

const WEBHOOKS_USAGE = `Usage: sms-sdk webhooks verify --provider <${DOCTOR_PROVIDERS.join("|")}> [options]

Verifies a webhook signature/auth header and prints the normalized SmsEvent(s).

Options:
  --provider <name>          Provider parser to run (required)
  --url <url>                Request URL (default: https://example.com/webhooks/sms)
  --method <POST|GET>        HTTP method (default: POST)
  --body <text|->            Raw request body (use --body=... for text starting with -- or -h), or "-" for stdin
  --header <name:value>      HTTP header (repeatable)
  --public-url <url>         Public webhook URL for Twilio/Plivo behind a proxy
  --trust-proxy              Honor X-Forwarded-Proto/Host when resolving signed URL
  --auth-token <token>       Twilio/Plivo auth token (fallback: env)
  --public-key <base64>      Telnyx Ed25519 public key (fallback: TELNYX_PUBLIC_KEY)
  --signature-secret <sec>   Vonage webhook signature secret (fallback: VONAGE_SIGNATURE_SECRET)
  --username <user>          Bandwidth/Sinch Basic username (fallback: env)
  --password <pass>          Bandwidth/Sinch Basic password (fallback: env)
  --webhook-secret <sec>     Sinch HMAC webhook secret (fallback: SINCH_WEBHOOK_SECRET)
  --tolerance-sec <sec>      Timestamp replay window in seconds (Telnyx/Vonage/Sinch)
  --json                     Print machine-readable JSON
  --help                     Show this help`;

/** Reads at most `maxBytes` UTF-8 bytes from stdin and closes the iterator early if exceeded. */
async function readBoundedStreamText(
  stream: AsyncIterable<Uint8Array | string>,
  maxBytes: number,
): Promise<string | undefined> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const iterator = stream[Symbol.asyncIterator]();
  let total = 0;
  let out = "";
  let exceeded = false;
  try {
    for (;;) {
      const step = await iterator.next();
      if (step.done) {
        break;
      }
      const chunk = step.value;
      const chunkBytes = typeof chunk === "string" ? encoder.encode(chunk).byteLength : chunk.byteLength;
      total += chunkBytes;
      if (total > maxBytes) {
        exceeded = true;
        return undefined;
      }
      out += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    }
    return out + decoder.decode();
  } finally {
    if (exceeded && typeof iterator.return === "function") {
      try {
        await iterator.return();
      } catch {
        // Ignore cleanup errors once oversized input is rejected.
      }
    }
  }
}

/** True when a validated `--url` string can be forwarded verbatim as `publicUrl` without tripping Fetch URL normalization. */
function isVerbatimSignedUrl(url: string): boolean {
  if (
    url.length === 0 ||
    /[\p{Cc}\p{Cf}\p{Z}\s]/u.test(url) ||
    !/^https?:\/\/[^\\/?#]/i.test(url) ||
    url.includes("#")
  ) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return !(parsed.search === "" && url.includes("?"));
  } catch {
    return false;
  }
}

export async function runWebhooks(argv: readonly string[], options: CliOptions): Promise<DoctorExitCode> {
  const [sub, ...rest] = argv;
  if (sub === undefined || sub === "--help" || sub === "-h") {
    options.io.stdout(WEBHOOKS_USAGE);
    return 0;
  }
  if (sub !== "verify") {
    options.io.stderr(`error: unknown webhooks subcommand "${sub}"`);
    options.io.stderr(WEBHOOKS_USAGE);
    return 2;
  }

  const values = new Map<string, string>();
  const rawHeaders: Array<readonly [string, string]> = [];
  let trustProxy = false;
  let json = false;

  const valueFlags = new Set([
    "--provider",
    "--url",
    "--method",
    "--body",
    "--header",
    "--public-url",
    "--auth-token",
    "--public-key",
    "--signature-secret",
    "--username",
    "--password",
    "--webhook-secret",
    "--tolerance-sec",
  ]);

  const secretFlags = new Set(["--auth-token", "--signature-secret", "--password", "--webhook-secret"]);
  const seenSecretFlags: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === undefined) {
      break;
    }
    const { flag, inlineValue } = splitFlagToken(token);
    if (secretFlags.has(flag)) {
      if (!seenSecretFlags.includes(flag)) {
        seenSecretFlags.push(flag);
      }
      if (inlineValue === undefined && !isMissingFlagValue(rest[i + 1])) {
        i += 1;
      }
    } else if (valueFlags.has(flag) && inlineValue === undefined && !isMissingFlagValue(rest[i + 1])) {
      i += 1;
    }
  }
  if (seenSecretFlags.length > 0) {
    options.io.stderr(
      `warning: passing secrets via ${seenSecretFlags.join(", ")} can expose them in shell history and process lists; prefer environment variables.`,
    );
  }

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === undefined) {
      break;
    }
    if (token === "--help" || token === "-h") {
      options.io.stdout(WEBHOOKS_USAGE);
      return 0;
    }
    if (token === "--trust-proxy") {
      trustProxy = true;
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    const { flag, inlineValue } = splitFlagToken(token);
    if (!valueFlags.has(flag)) {
      options.io.stderr(`error: unknown option "${flag}"`);
      options.io.stderr(WEBHOOKS_USAGE);
      return 2;
    }
    let value: string;
    if (inlineValue !== undefined) {
      value = inlineValue;
    } else {
      const next = rest[i + 1];
      if (isMissingFlagValue(next)) {
        const hint = flag === "--body" ? " (use --body=... for text starting with -- or -h)" : "";
        options.io.stderr(`error: ${flag} needs a value${hint}`);
        options.io.stderr(WEBHOOKS_USAGE);
        return 2;
      }
      value = next;
      i += 1;
    }
    if (flag === "--header") {
      const colon = value.indexOf(":");
      if (colon <= 0) {
        options.io.stderr('error: --header must be in "Name: value" format');
        return 2;
      }
      const headerName = trimHttpOws(value.slice(0, colon));
      const headerValue = trimHttpOws(value.slice(colon + 1));
      if (!HTTP_HEADER_NAME.test(headerName) || INVALID_HTTP_HEADER_VALUE.test(headerValue)) {
        options.io.stderr("error: --header contains an invalid HTTP header name or value");
        return 2;
      }
      rawHeaders.push([headerName, headerValue]);
    } else {
      values.set(flag, value);
    }
  }

  const provider = values.get("--provider");
  if (!isDoctorProvider(provider)) {
    options.io.stderr(`error: --provider must be one of ${DOCTOR_PROVIDERS.join(", ")}`);
    options.io.stderr(WEBHOOKS_USAGE);
    return 2;
  }

  const urlRaw = values.get("--url") ?? "https://example.com/webhooks/sms";
  const parsedUrl = parseHttpUrl(urlRaw, "--url");
  if (!parsedUrl.ok) {
    options.io.stderr(`error: ${parsedUrl.message}`);
    return 2;
  }

  const publicUrlRaw = values.get("--public-url");
  let publicUrl: string | undefined;
  if (publicUrlRaw !== undefined) {
    const parsedPublicUrl = parseHttpUrl(publicUrlRaw, "--public-url");
    if (!parsedPublicUrl.ok) {
      options.io.stderr(`error: ${parsedPublicUrl.message}`);
      return 2;
    }
    publicUrl = parsedPublicUrl.url;
  }

  const method = (values.get("--method") ?? "POST").toUpperCase();
  if (method !== "POST" && method !== "GET") {
    options.io.stderr("error: --method must be POST or GET");
    return 2;
  }

  let toleranceSec: number | undefined;
  const rawTolerance = values.get("--tolerance-sec");
  if (rawTolerance !== undefined) {
    const parsed = Number(rawTolerance);
    if (!Number.isFinite(parsed) || parsed < 0) {
      options.io.stderr("error: --tolerance-sec must be a non-negative number");
      return 2;
    }
    toleranceSec = parsed;
  }

  const headers = new Headers();
  try {
    for (const [name, value] of rawHeaders) {
      headers.append(name, value);
    }
  } catch {
    options.io.stderr("error: --header contains an invalid HTTP header name or value");
    return 2;
  }

  if (
    provider === "sinch" &&
    values.get("--webhook-secret") !== undefined &&
    (values.get("--username") !== undefined || values.get("--password") !== undefined)
  ) {
    options.io.stderr("error: pass either --webhook-secret or --username/--password for sinch, not both");
    return 2;
  }

  if (method === "GET" && values.get("--body") !== undefined) {
    options.io.stderr("error: --body cannot be used with --method GET");
    return 2;
  }

  let body = values.get("--body");
  if (body === "-") {
    if (options.stdin === undefined) {
      options.io.stderr("error: --body - requires stdin input");
      return 2;
    }
    let streamed: string | undefined;
    try {
      streamed = await readBoundedStreamText(options.stdin, MAX_RESPONSE_BYTES);
    } catch (error) {
      const readError = new WebhookPayloadError(
        `Could not read the ${provider} webhook body from stdin.`,
        { provider, reason: "body_unreadable", cause: error },
      );
      if (json) {
        options.io.stdout(JSON.stringify({ ok: false, error: readError.toJSON() }, null, 2));
      } else {
        options.io.stderr(`[fail] ${readError.code}: ${readError.message}`);
      }
      return 1;
    }
    if (streamed === undefined) {
      const sizeError = new WebhookPayloadError(
        `The ${provider} webhook body exceeded ${MAX_RESPONSE_BYTES} bytes.`,
        { provider, reason: "body_too_large" },
      );
      if (json) {
        options.io.stdout(JSON.stringify({ ok: false, error: sizeError.toJSON() }, null, 2));
      } else {
        options.io.stderr(`[fail] ${sizeError.code}: ${sizeError.message}`);
      }
      return 1;
    }
    body = streamed;
  }

  let request: Request;
  try {
    request = new Request(parsedUrl.url, {
      method,
      headers,
      ...(method === "GET" ? {} : { body: body ?? "" }),
    });
  } catch {
    options.io.stderr("error: could not build HTTP request from --url and --header options");
    return 2;
  }

  const envValue = (key: string): string => options.env[key] ?? "";
  // Preserve the exact validated --url for URL-signing providers (Twilio/Plivo) when neither
  // --public-url nor --trust-proxy is set, because `new Request(url)` percent-encodes characters
  // like literal apostrophes in query strings.
  const effectivePublicUrl =
    publicUrl !== undefined
      ? publicUrl
      : !trustProxy && isVerbatimSignedUrl(parsedUrl.url)
        ? parsedUrl.url
        : undefined;
  let parseOptions: ParseSmsWebhookOptions;

  switch (provider) {
    case "twilio":
      parseOptions = {
        provider: "twilio",
        request,
        credentials: { authToken: values.get("--auth-token") ?? envValue("TWILIO_AUTH_TOKEN") },
        ...(effectivePublicUrl === undefined ? {} : { publicUrl: effectivePublicUrl }),
        ...(trustProxy ? { trustProxy } : {}),
      };
      break;
    case "telnyx":
      parseOptions = {
        provider: "telnyx",
        request,
        credentials: { publicKey: values.get("--public-key") ?? envValue("TELNYX_PUBLIC_KEY") },
        ...(toleranceSec === undefined ? {} : { toleranceSec }),
      };
      break;
    case "plivo":
      parseOptions = {
        provider: "plivo",
        request,
        credentials: { authToken: values.get("--auth-token") ?? envValue("PLIVO_AUTH_TOKEN") },
        ...(effectivePublicUrl === undefined ? {} : { publicUrl: effectivePublicUrl }),
        ...(trustProxy ? { trustProxy } : {}),
      };
      break;
    case "vonage":
      parseOptions = {
        provider: "vonage",
        request,
        credentials: { signatureSecret: values.get("--signature-secret") ?? envValue("VONAGE_SIGNATURE_SECRET") },
        ...(toleranceSec === undefined ? {} : { toleranceSec }),
      };
      break;
    case "bandwidth":
      parseOptions = {
        provider: "bandwidth",
        request,
        credentials: {
          username: values.get("--username") ?? envValue("BANDWIDTH_CALLBACK_USERNAME"),
          password: values.get("--password") ?? envValue("BANDWIDTH_CALLBACK_PASSWORD"),
        },
      };
      break;
    case "sinch": {
      const explicitSecret = values.get("--webhook-secret");
      const explicitUsername = values.get("--username");
      const explicitPassword = values.get("--password");
      const hasExplicitBasic = explicitUsername !== undefined || explicitPassword !== undefined;
      if (explicitSecret !== undefined) {
        parseOptions = {
          provider: "sinch",
          request,
          credentials: { kind: "hmac", webhookSecret: explicitSecret },
          ...(toleranceSec === undefined ? {} : { toleranceSec }),
        };
      } else if (hasExplicitBasic) {
        parseOptions = {
          provider: "sinch",
          request,
          credentials: {
            kind: "basic",
            username: explicitUsername ?? envValue("SINCH_WEBHOOK_USERNAME"),
            password: explicitPassword ?? envValue("SINCH_WEBHOOK_PASSWORD"),
          },
          ...(toleranceSec === undefined ? {} : { toleranceSec }),
        };
      } else {
        const envSecret = envValue("SINCH_WEBHOOK_SECRET");
        parseOptions = {
          provider: "sinch",
          request,
          credentials:
            envSecret.length > 0
              ? { kind: "hmac", webhookSecret: envSecret }
              : {
                  kind: "basic",
                  username: envValue("SINCH_WEBHOOK_USERNAME"),
                  password: envValue("SINCH_WEBHOOK_PASSWORD"),
                },
          ...(toleranceSec === undefined ? {} : { toleranceSec }),
        };
      }
      break;
    }
    default: {
      const _exhaustive: never = provider;
      return _exhaustive;
    }
  }

  try {
    const events = await parseSmsWebhooks(parseOptions);
    if (json) {
      options.io.stdout(JSON.stringify({ ok: true, count: events.length, events }, null, 2));
    } else {
      options.io.stdout(`[ok] verified ${provider} webhook (${events.length} event${events.length === 1 ? "" : "s"})`);
      for (const event of events) {
        const extra =
          event.type === "unrecognized"
            ? `providerEventType=${event.providerEventType}`
            : `providerId=${event.providerId}`;
        options.io.stdout(`  - ${event.type} (${extra}, dedupeKey=${event.dedupeKey})`);
      }
    }
    return 0;
  } catch (error) {
    if (json) {
      const payload = isSmsError(error)
        ? error.toJSON()
        : { code: "error", message: error instanceof Error ? error.message : String(error) };
      options.io.stdout(JSON.stringify({ ok: false, error: payload }, null, 2));
    } else if (isSmsError(error)) {
      options.io.stderr(`[fail] ${error.code}: ${error.message}`);
    } else {
      options.io.stderr(`[fail] ${error instanceof Error ? error.message : String(error)}`);
    }
    return 1;
  }
}

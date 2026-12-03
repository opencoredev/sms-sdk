import type { SmsAdapter, SmsFrom } from "../core/adapters.js";
import { createSmsClient } from "../core/client.js";
import { isE164, maskPhoneNumber } from "../core/e164.js";
import { estimateSegments } from "../core/encoding.js";
import { isSmsError, WebhookPayloadError } from "../core/errors.js";
import { MAX_RESPONSE_BYTES } from "../core/http.js";
import type { SmsSendInput } from "../core/types.js";
import { createSmsMcpServer, serveSmsMcpStdio } from "../mcp/index.js";
import { parseSmsWebhooks, type ParseSmsWebhookOptions } from "../webhooks/index.js";
import {
  adapterFromEnv,
  catalogEntryForEnv,
  configuredSender,
  DOCTOR_PROVIDERS,
  isDoctorProvider,
  isProviderEnvConfigured,
  parseSenderValue,
  PROVIDER_CATALOG,
  type DoctorProvider,
} from "./config.js";
import { runDoctor, type DoctorExitCode, type DoctorIo, type DoctorOptions } from "./doctor.js";

/** IO callbacks for {@link runCli}. */
export type CliIo = DoctorIo & {
  /** Raw stdout writer used by stdio transports like `sms-sdk mcp` (no trailing newline added). */
  readonly writeRaw?: (chunk: string) => void | Promise<void>;
};

/** Options for {@link runCli}. */
export type CliOptions = Omit<DoctorOptions, "io"> & {
  readonly io: CliIo;
  /** Optional stdin stream for `webhooks verify --body -` and `mcp`. */
  readonly stdin?: AsyncIterable<Uint8Array | string>;
};

/** Root usage text for `sms-sdk`. */
export const CLI_USAGE = `Usage: sms-sdk <command> [options]

Commands:
  doctor            Check provider configuration locally (or --live for one confirmed send)
  providers         List all built-in providers, capabilities, and env var requirements
  send              Validate a message locally (or --live with confirmation to send)
  lookup            Look up a sent message's delivery status by provider ID (read-only)
  webhooks verify   Verify and normalize a webhook request locally
  mcp               Start the zero-dependency stdio MCP server for configured providers

Run "sms-sdk <command> --help" for command-specific flags.`;

const PROVIDERS_USAGE = `Usage: sms-sdk providers [--json]

Lists all 6 built-in providers, support status, capabilities, webhook auth,
required environment variables, and whether each provider is configured in env.`;

const SEND_USAGE = `Usage: sms-sdk send --adapter <${DOCTOR_PROVIDERS.join("|")}> --to <+E164> [--body <text>] [options]

Validates configuration and message locally by default (dry run, no network calls).

Options:
  --adapter <name>           Provider to use (required)
  --to <+E164>               Recipient phone number in E.164 (required)
  --body <text>              Message text (required unless --media is given; use --body=... for text starting with -- or -h)
  --from <sender>            Sender override (default: configured sender from env)
  --media <url>              MMS media URL (repeatable)
  --webhook-url <url>        Per-message status webhook URL
  --validity-period <sec>    Delivery validity period in seconds
  --vonage-auth <basic|jwt>  Override Vonage auth mode when both Basic and JWT env vars are set
  --live                     Send one real, billable message. Requires --confirm-to
                             and --confirm-from matching the recipient and sender
  --confirm-to <+E164>       Must equal --to when --live is set
  --confirm-from <sender>    Must equal the sender in use when --live is set
  --json                     Print machine-readable JSON
  --help                     Show this help`;

const LOOKUP_USAGE = `Usage: sms-sdk lookup --adapter <${DOCTOR_PROVIDERS.join("|")}> --id <providerId> [--json]

Looks up one sent message's delivery status with the provider (read-only).

Options:
  --adapter <name>           Provider to query (required)
  --id <providerId>          Provider message ID returned by send() or a webhook (required)
  --vonage-auth <basic|jwt>  Override Vonage auth mode when both Basic and JWT env vars are set
  --json                     Print machine-readable JSON
  --help                     Show this help`;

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

const MCP_USAGE = `Usage: sms-sdk mcp [options]

Starts the zero-dependency MCP server over stdio (newline-delimited JSON-RPC).
The default CLI MCP client configures no persistent idempotency store (concurrent
calls coalesce in-process; cross-call deduplication requires createSmsMcpServer
with a store-backed SmsClient).

Options:
  --adapter <name>         Adapter to enable (repeatable; default: all configured in env)
  --vonage-auth <basic|jwt> Auth mode when using the vonage adapter
  --allow-live-send        Allow sms_send to send billable messages when confirmSend: true
                           (default: dry-run preview only)
  --help                   Show this help`;

const HTTP_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// RFC 9110 §5.5 field-value: reject C0 controls except interior HTAB (0x09), DEL (0x7F), and >0xFF.
// oxlint-disable-next-line no-control-regex -- intentional RFC 9110 header control-character rejection
const INVALID_HTTP_HEADER_VALUE = /[\u0000-\u0008\u000a-\u001f\u007f]|[^\u0000-\u00ff]/;

function trimHttpOws(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/g, "");
}

function isMissingFlagValue(next: string | undefined): next is undefined {
  return next === undefined || next === "-h" || next.startsWith("--");
}

function splitFlagToken(token: string): { readonly flag: string; readonly inlineValue: string | undefined } {
  const eq = token.indexOf("=");
  if (eq > 0 && token.startsWith("--")) {
    return { flag: token.slice(0, eq), inlineValue: token.slice(eq + 1) };
  }
  return { flag: token, inlineValue: undefined };
}

function normalizeWhatwgUrlInput(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) <= 0x20) {
    end -= 1;
  }
  return value.slice(start, end).replace(/[\t\n\r]/g, "");
}

function parseHttpUrl(value: string, flagName: string): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly message: string } {
  try {
    const normalized = normalizeWhatwgUrlInput(value);
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, message: `${flagName} must be an absolute http or https URL` };
    }
    if (parsed.username.length > 0 || parsed.password.length > 0 || /^https?:[\\/]*[^\\/?#]*@/i.test(normalized)) {
      return { ok: false, message: `${flagName} must not include embedded credentials` };
    }
    return { ok: true, url: value };
  } catch {
    return { ok: false, message: `${flagName} must be an absolute http or https URL` };
  }
}

/** Dispatches `sms-sdk <command>`. */
export async function runCli(options: CliOptions): Promise<DoctorExitCode> {
  const [command, ...rest] = options.argv;
  if (command === undefined || command === "--help" || command === "-h") {
    options.io.stdout(CLI_USAGE);
    return 0;
  }

  switch (command) {
    case "doctor":
      return runDoctor(options);
    case "providers":
      return runProviders(rest, options);
    case "send":
      return runSend(rest, options);
    case "lookup":
      return runLookup(rest, options);
    case "webhooks":
      return runWebhooks(rest, options);
    case "mcp":
      return runMcp(rest, options);
    default:
      options.io.stderr(`error: unknown command "${command}"`);
      options.io.stderr(CLI_USAGE);
      return 2;
  }
}

function runProviders(argv: readonly string[], options: CliOptions): DoctorExitCode {
  let json = false;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      options.io.stdout(PROVIDERS_USAGE);
      return 0;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    options.io.stderr(`error: unknown option "${arg}"`);
    options.io.stderr(PROVIDERS_USAGE);
    return 2;
  }

  const rows = PROVIDER_CATALOG.map((baseEntry) => {
    const entry = catalogEntryForEnv(baseEntry, options.env);
    return {
      name: entry.name,
      support: entry.support.status,
      configured: isProviderEnvConfigured(entry.name, options.env),
      capabilities: entry.capabilities,
      messageLookup: entry.messageLookup,
      webhookAuth: entry.webhookAuth,
      requiredEnvSets: entry.requiredEnvSets,
      optionalEnv: entry.optionalEnv,
    };
  });

  if (json) {
    options.io.stdout(JSON.stringify(rows, null, 2));
    return 0;
  }

  options.io.stdout("Built-in SMS SDK providers:");
  for (const row of rows) {
    const features = [
      row.capabilities.mms ? "mms" : undefined,
      row.capabilities.scheduling ? "scheduling" : undefined,
      row.capabilities.validityPeriod !== null ? "validity" : undefined,
      row.capabilities.webhookUrlOverride ? "webhookUrl" : undefined,
      row.messageLookup ? "lookup" : undefined,
    ]
      .filter((item): item is string => item !== undefined)
      .join(", ");
    const envSummary = row.requiredEnvSets
      .map((tuple) => (row.requiredEnvSets.length > 1 && tuple.length > 1 ? `(${tuple.join(" + ")})` : tuple.join(" + ")))
      .join(" | ");
    const configured = row.configured ? "configured" : "not configured";
    options.io.stdout(
      `  ${row.name.padEnd(10)} ${row.support.padEnd(10)} [${configured}]  features: ${features}  env: ${envSummary}`,
    );
  }
  return 0;
}

async function runSend(argv: readonly string[], options: CliOptions): Promise<DoctorExitCode> {
  const values = new Map<string, string>();
  const mediaUrls: string[] = [];
  let live = false;
  let json = false;

  const valueFlags = new Set([
    "--adapter",
    "--to",
    "--body",
    "--from",
    "--media",
    "--webhook-url",
    "--validity-period",
    "--vonage-auth",
    "--confirm-to",
    "--confirm-from",
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      break;
    }
    if (token === "--help" || token === "-h") {
      options.io.stdout(SEND_USAGE);
      return 0;
    }
    if (token === "--live") {
      live = true;
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    const { flag, inlineValue } = splitFlagToken(token);
    if (!valueFlags.has(flag)) {
      options.io.stderr(`error: unknown option "${flag}"`);
      options.io.stderr(SEND_USAGE);
      return 2;
    }
    let value: string;
    if (inlineValue !== undefined) {
      value = inlineValue;
    } else {
      const next = argv[i + 1];
      if (isMissingFlagValue(next)) {
        const hint = flag === "--body" ? " (use --body=... for text starting with -- or -h)" : "";
        options.io.stderr(`error: ${flag} needs a value${hint}`);
        options.io.stderr(SEND_USAGE);
        return 2;
      }
      value = next;
      i += 1;
    }
    if (flag === "--media") {
      mediaUrls.push(value);
    } else {
      values.set(flag, value);
    }
  }

  const adapterName = values.get("--adapter");
  if (!isDoctorProvider(adapterName)) {
    options.io.stderr(`error: --adapter must be one of ${DOCTOR_PROVIDERS.join(", ")}`);
    options.io.stderr(SEND_USAGE);
    return 2;
  }

  const to = values.get("--to");
  if (to === undefined || to.length === 0) {
    options.io.stderr("error: --to is required");
    options.io.stderr(SEND_USAGE);
    return 2;
  }

  const body = values.get("--body") ?? "";
  if (body.length === 0 && mediaUrls.length === 0) {
    options.io.stderr("error: --body or at least one --media URL is required");
    options.io.stderr(SEND_USAGE);
    return 2;
  }

  let validityPeriodSec: number | undefined;
  const rawValidity = values.get("--validity-period");
  if (rawValidity !== undefined) {
    if (!/^[1-9]\d*$/.test(rawValidity)) {
      options.io.stderr("error: --validity-period must be a positive integer");
      return 2;
    }
    validityPeriodSec = Number(rawValidity);
  }

  const rawVonageAuth = values.get("--vonage-auth");
  let vonageAuth: "basic" | "jwt" | undefined;
  if (rawVonageAuth !== undefined) {
    if (rawVonageAuth !== "basic" && rawVonageAuth !== "jwt") {
      options.io.stderr("error: --vonage-auth must be basic or jwt");
      return 2;
    }
    vonageAuth = rawVonageAuth;
  }

  let adapter: SmsAdapter;
  try {
    adapter = adapterFromEnv(
      adapterName,
      options.env,
      options.fetch,
      vonageAuth === undefined ? undefined : { vonageAuth },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) {
      options.io.stdout(JSON.stringify({ ok: false, error: { code: "configuration", message } }, null, 2));
    } else {
      options.io.stderr(`error: ${message}`);
    }
    return 1;
  }

  const configured = configuredSender(adapterName, options.env);
  const rawFrom = values.get("--from");
  const senderText = rawFrom ?? configured?.display;
  const from: SmsFrom | undefined = rawFrom === undefined ? configured?.from : parseSenderValue(rawFrom);

  const webhookUrl = values.get("--webhook-url");
  const sms = createSmsClient({ adapters: [adapter] });
  const input: SmsSendInput = {
    to: to as SmsSendInput["to"],
    body,
    ...(from === undefined ? {} : { from }),
    ...(mediaUrls.length === 0 ? {} : { mediaUrls }),
    ...(webhookUrl === undefined ? {} : { webhookUrl }),
    ...(validityPeriodSec === undefined ? {} : { validityPeriodSec }),
  };

  const validation = sms.validate(input);
  const preview = estimateSegments(body);
  // Omit raw body characters (`nonGsmCharacters`) from CLI JSON diagnostics.
  const safeValidation = {
    supported: validation.supported,
    encoding: validation.encoding,
    units: validation.units,
    segments: validation.segments,
    unitsPerSegment: validation.unitsPerSegment,
    nonGsmCharacterCount: validation.nonGsmCharacters.length,
    issues: validation.issues,
    adapterCandidates: validation.adapterCandidates,
    providerOptionsFor: validation.providerOptionsFor,
  };

  if (!live) {
    if (json) {
      options.io.stdout(
        JSON.stringify(
          {
            ok: validation.supported && validation.issues.length === 0,
            dryRun: true,
            adapter: adapterName,
            validation: safeValidation,
          },
          null,
          2,
        ),
      );
    } else {
      options.io.stdout(`SMS SDK send: ${adapterName} (dry run, no network calls)`);
      options.io.stdout(`  to: ${isE164(to) ? maskPhoneNumber(to) : "(invalid E.164)"}`);
      options.io.stdout(`  from: ${senderText === undefined ? "(missing)" : displaySender(senderText)}`);
      options.io.stdout(
        `  body: ${preview.encoding.toUpperCase()}, ${preview.units} units, ${preview.segments} segment${preview.segments === 1 ? "" : "s"}`,
      );
      if (validation.issues.length === 0) {
        options.io.stdout("Result: valid. Pass --live with --confirm-to and --confirm-from to send.");
      } else {
        for (const issue of validation.issues) {
          options.io.stdout(`[fail] ${issue.field}: ${issue.message}`);
        }
      }
    }
    return validation.supported && validation.issues.length === 0 ? 0 : 1;
  }

  if (!validation.supported || validation.issues.length > 0 || senderText === undefined) {
    if (json) {
      options.io.stdout(
        JSON.stringify({ ok: false, dryRun: true, adapter: adapterName, validation: safeValidation }, null, 2),
      );
    } else {
      for (const issue of validation.issues) {
        options.io.stderr(`[fail] ${issue.field}: ${issue.message}`);
      }
      options.io.stderr("Live send skipped: fix validation issues first.");
    }
    return 1;
  }

  if (values.get("--confirm-to") !== to) {
    options.io.stderr("Live send needs --confirm-to with exactly the same number as --to.");
    return 2;
  }
  if (values.get("--confirm-from") !== senderText) {
    options.io.stderr(`Live send needs --confirm-from matching the sender in use (expected ${displaySender(senderText)}).`);
    return 2;
  }

  try {
    const result = await sms.send(input);
    if (json) {
      options.io.stdout(JSON.stringify({ ok: true, dryRun: false, result }, null, 2));
    } else {
      options.io.stdout(
        `[ok] accepted by ${result.provider}: providerId ${result.providerId}, delivery ${result.delivery} (not handset delivery)`,
      );
    }
    return 0;
  } catch (error) {
    if (json) {
      const payload = isSmsError(error)
        ? error.toJSON()
        : { code: "error", message: error instanceof Error ? error.message : String(error) };
      options.io.stdout(JSON.stringify({ ok: false, dryRun: false, error: payload }, null, 2));
    } else if (isSmsError(error)) {
      options.io.stderr(`[fail] ${error.code}: ${error.message} (retrySafe: ${String(error.retrySafe)})`);
    } else {
      options.io.stderr(`[fail] ${error instanceof Error ? error.message : String(error)}`);
    }
    return 1;
  }
}

async function runLookup(argv: readonly string[], options: CliOptions): Promise<DoctorExitCode> {
  const values = new Map<string, string>();
  let json = false;

  const valueFlags = new Set(["--adapter", "--id", "--vonage-auth"]);

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      break;
    }
    if (token === "--help" || token === "-h") {
      options.io.stdout(LOOKUP_USAGE);
      return 0;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    const { flag, inlineValue } = splitFlagToken(token);
    if (!valueFlags.has(flag)) {
      options.io.stderr(`error: unknown option "${flag}"`);
      options.io.stderr(LOOKUP_USAGE);
      return 2;
    }
    if (inlineValue !== undefined) {
      values.set(flag, inlineValue);
    } else {
      const next = argv[i + 1];
      if (isMissingFlagValue(next)) {
        options.io.stderr(`error: ${flag} needs a value`);
        options.io.stderr(LOOKUP_USAGE);
        return 2;
      }
      values.set(flag, next);
      i += 1;
    }
  }

  const adapterName = values.get("--adapter");
  if (!isDoctorProvider(adapterName)) {
    options.io.stderr(`error: --adapter must be one of ${DOCTOR_PROVIDERS.join(", ")}`);
    options.io.stderr(LOOKUP_USAGE);
    return 2;
  }
  const providerId = values.get("--id");
  if (providerId === undefined || providerId.length === 0) {
    options.io.stderr("error: --id is required");
    options.io.stderr(LOOKUP_USAGE);
    return 2;
  }

  const rawVonageAuth = values.get("--vonage-auth");
  let vonageAuth: "basic" | "jwt" | undefined;
  if (rawVonageAuth !== undefined) {
    if (rawVonageAuth !== "basic" && rawVonageAuth !== "jwt") {
      options.io.stderr("error: --vonage-auth must be basic or jwt");
      return 2;
    }
    vonageAuth = rawVonageAuth;
  }

  try {
    const adapter = adapterFromEnv(
      adapterName,
      options.env,
      options.fetch,
      vonageAuth === undefined ? undefined : { vonageAuth },
    );
    const sms = createSmsClient({ adapters: [adapter] });
    const status = await sms.getMessage(providerId, { adapter: adapterName });
    if (json) {
      options.io.stdout(
        JSON.stringify(status === undefined ? { ok: true, found: false } : { ok: true, found: true, status }, null, 2),
      );
    } else if (status === undefined) {
      options.io.stdout(`[not found] ${adapterName} has no message with id ${providerId}`);
    } else {
      const parts = [
        `delivery=${status.delivery}`,
        status.providerStatus === undefined ? undefined : `providerStatus=${status.providerStatus}`,
        status.errorCode === undefined ? undefined : `errorCode=${status.errorCode}`,
      ].filter((part): part is string => part !== undefined);
      options.io.stdout(`[ok] ${status.provider} ${status.providerId}: ${parts.join(" ")}`);
    }
    return 0;
  } catch (error) {
    if (json) {
      const payload = isSmsError(error)
        ? error.toJSON()
        : { code: "error", message: error instanceof Error ? error.message : String(error) };
      options.io.stdout(JSON.stringify({ ok: false, error: payload }, null, 2));
    } else if (isSmsError(error)) {
      options.io.stderr(`[fail] ${error.code}: ${error.message} (retrySafe: ${String(error.retrySafe)})`);
    } else {
      options.io.stderr(`[fail] ${error instanceof Error ? error.message : String(error)}`);
    }
    return 1;
  }
}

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

async function runWebhooks(argv: readonly string[], options: CliOptions): Promise<DoctorExitCode> {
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
  let parseOptions: ParseSmsWebhookOptions;

  switch (provider) {
    case "twilio":
      parseOptions = {
        provider: "twilio",
        request,
        credentials: { authToken: values.get("--auth-token") ?? envValue("TWILIO_AUTH_TOKEN") },
        ...(publicUrl === undefined ? {} : { publicUrl }),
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
        ...(publicUrl === undefined ? {} : { publicUrl }),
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
      if (explicitSecret !== undefined && hasExplicitBasic) {
        options.io.stderr("error: pass either --webhook-secret or --username/--password for sinch, not both");
        return 2;
      }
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

async function runMcp(argv: readonly string[], options: CliOptions): Promise<DoctorExitCode> {
  const requested: DoctorProvider[] = [];
  let allowLiveSend = false;
  let vonageAuth: "basic" | "jwt" | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      break;
    }
    if (token === "--help" || token === "-h") {
      options.io.stdout(MCP_USAGE);
      return 0;
    }
    if (token === "--allow-live-send") {
      allowLiveSend = true;
      continue;
    }
    const { flag, inlineValue } = splitFlagToken(token);
    if (flag === "--adapter") {
      const next = inlineValue ?? argv[i + 1];
      if (!isDoctorProvider(next)) {
        options.io.stderr(`error: --adapter must be one of ${DOCTOR_PROVIDERS.join(", ")}`);
        options.io.stderr(MCP_USAGE);
        return 2;
      }
      if (!requested.includes(next)) {
        requested.push(next);
      }
      if (inlineValue === undefined) {
        i += 1;
      }
      continue;
    }
    if (flag === "--vonage-auth") {
      const next = inlineValue ?? argv[i + 1];
      if (next !== "basic" && next !== "jwt") {
        options.io.stderr("error: --vonage-auth must be basic or jwt");
        options.io.stderr(MCP_USAGE);
        return 2;
      }
      vonageAuth = next;
      if (inlineValue === undefined) {
        i += 1;
      }
      continue;
    }
    options.io.stderr(`error: unknown option "${flag}"`);
    options.io.stderr(MCP_USAGE);
    return 2;
  }

  const names: DoctorProvider[] =
    requested.length > 0
      ? requested
      : DOCTOR_PROVIDERS.filter((provider) => isProviderEnvConfigured(provider, options.env));

  if (names.length === 0) {
    options.io.stderr(
      "error: no SMS provider credentials found in environment. Set provider env vars or pass --adapter <name>.",
    );
    return 1;
  }

  const adapters: SmsAdapter[] = [];
  try {
    for (const name of names) {
      adapters.push(
        adapterFromEnv(
          name,
          options.env,
          options.fetch,
          name === "vonage" && vonageAuth !== undefined ? { vonageAuth } : undefined,
        ),
      );
    }
  } catch (error) {
    options.io.stderr(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const first = adapters[0];
  if (first === undefined) {
    return 1;
  }
  if (options.stdin === undefined) {
    options.io.stderr("error: sms-sdk mcp requires a stdin stream.");
    return 1;
  }

  const sms = createSmsClient({ adapters: [first, ...adapters.slice(1)] });
  const server = createSmsMcpServer(sms, { allowLiveSend });
  const write =
    options.io.writeRaw ??
    ((chunk: string) => {
      options.io.stdout(chunk.replace(/\n$/, ""));
    });
  try {
    await serveSmsMcpStdio(server, { input: options.stdin, write });
    return 0;
  } catch (error) {
    options.io.stderr(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

function displaySender(value: string): string {
  return value.startsWith("+") ? maskPhoneNumber(value) : value;
}

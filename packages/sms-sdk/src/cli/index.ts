import type { SmsAdapter, SmsFrom } from "../core/adapters.js";
import { createSmsClient } from "../core/client.js";
import { isE164, maskPhoneNumber } from "../core/e164.js";
import { estimateSegments } from "../core/encoding.js";
import { isSmsError } from "../core/errors.js";
import type { SmsSendInput } from "../core/types.js";
import { createSmsMcpServer, serveSmsMcpStdio } from "../mcp/index.js";
import { parseSmsWebhooks, type ParseSmsWebhookOptions } from "../webhooks/index.js";
import {
  adapterFromEnv,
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
  readonly writeRaw?: (chunk: string) => void;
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
  --body <text>              Message text (required unless --media is given)
  --from <sender>            Sender override (default: configured sender from env)
  --media <url>              MMS media URL (repeatable)
  --idempotency-key <key>    Logical idempotency key (1-255 characters)
  --webhook-url <url>        Per-message status webhook URL
  --validity-period <sec>    Delivery validity period in seconds
  --live                     Send one real, billable message. Requires --confirm-to
                             and --confirm-from matching the recipient and sender
  --confirm-to <+E164>       Must equal --to when --live is set
  --confirm-from <sender>    Must equal the sender in use when --live is set
  --json                     Print machine-readable JSON
  --help                     Show this help`;

const LOOKUP_USAGE = `Usage: sms-sdk lookup --adapter <${DOCTOR_PROVIDERS.join("|")}> --id <providerId> [--json]

Looks up one sent message's delivery status with the provider (read-only).

Options:
  --adapter <name>   Provider to query (required)
  --id <providerId>  Provider message ID returned by send() or a webhook (required)
  --json             Print machine-readable JSON
  --help             Show this help`;

const WEBHOOKS_USAGE = `Usage: sms-sdk webhooks verify --provider <${DOCTOR_PROVIDERS.join("|")}> [options]

Verifies a webhook signature/auth header and prints the normalized SmsEvent(s).

Options:
  --provider <name>          Provider parser to run (required)
  --url <url>                Request URL (default: https://example.com/webhooks/sms)
  --method <POST|GET>        HTTP method (default: POST)
  --body <text|->            Raw request body, or "-" to read from stdin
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

Options:
  --adapter <name>     Adapter to enable (repeatable; default: all configured in env)
  --allow-live-send    Allow sms_send to send billable messages when confirmSend: true
                       (default: dry-run preview only)
  --help               Show this help`;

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

  const rows = PROVIDER_CATALOG.map((entry) => ({
    name: entry.name,
    support: entry.support.status,
    configured: isProviderEnvConfigured(entry.name, options.env),
    capabilities: entry.capabilities,
    messageLookup: entry.messageLookup,
    webhookAuth: entry.webhookAuth,
    requiredEnv: entry.requiredEnv,
    optionalEnv: entry.optionalEnv,
  }));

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
    const envSummary = row.requiredEnv.map((group) => group.join("|")).join(", ");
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
    "--idempotency-key",
    "--webhook-url",
    "--validity-period",
    "--confirm-to",
    "--confirm-from",
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--help" || flag === "-h") {
      options.io.stdout(SEND_USAGE);
      return 0;
    }
    if (flag === "--live") {
      live = true;
      continue;
    }
    if (flag === "--json") {
      json = true;
      continue;
    }
    if (flag === undefined || !valueFlags.has(flag)) {
      options.io.stderr(`error: unknown option "${String(flag)}"`);
      options.io.stderr(SEND_USAGE);
      return 2;
    }
    const next = argv[i + 1];
    if (next === undefined || (flag !== "--body" && next.startsWith("--"))) {
      options.io.stderr(`error: ${flag} needs a value`);
      options.io.stderr(SEND_USAGE);
      return 2;
    }
    if (flag === "--media") {
      mediaUrls.push(next);
    } else {
      values.set(flag, next);
    }
    i += 1;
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
    if (!/^\d+$/.test(rawValidity)) {
      options.io.stderr("error: --validity-period must be a positive integer");
      return 2;
    }
    validityPeriodSec = Number(rawValidity);
  }

  let adapter: SmsAdapter;
  try {
    adapter = adapterFromEnv(adapterName, options.env, options.fetch);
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

  const idempotencyKey = values.get("--idempotency-key");
  const webhookUrl = values.get("--webhook-url");
  const sms = createSmsClient({ adapters: [adapter] });
  const input: SmsSendInput = {
    to: to as SmsSendInput["to"],
    body,
    ...(from === undefined ? {} : { from }),
    ...(mediaUrls.length === 0 ? {} : { mediaUrls }),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    ...(webhookUrl === undefined ? {} : { webhookUrl }),
    ...(validityPeriodSec === undefined ? {} : { validityPeriodSec }),
  };

  const validation = sms.validate(input);
  const preview = estimateSegments(body);

  if (!live) {
    if (json) {
      options.io.stdout(
        JSON.stringify(
          {
            ok: validation.supported && validation.issues.length === 0,
            dryRun: true,
            adapter: adapterName,
            validation,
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
      options.io.stdout(JSON.stringify({ ok: false, dryRun: true, adapter: adapterName, validation }, null, 2));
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
    options.io.stderr(`Live send needs --confirm-from ${senderText} (the sender that will be used).`);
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

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--help" || flag === "-h") {
      options.io.stdout(LOOKUP_USAGE);
      return 0;
    }
    if (flag === "--json") {
      json = true;
      continue;
    }
    if (flag !== "--adapter" && flag !== "--id") {
      options.io.stderr(`error: unknown option "${String(flag)}"`);
      options.io.stderr(LOOKUP_USAGE);
      return 2;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      options.io.stderr(`error: ${flag} needs a value`);
      options.io.stderr(LOOKUP_USAGE);
      return 2;
    }
    values.set(flag, next);
    i += 1;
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

  try {
    const adapter = adapterFromEnv(adapterName, options.env, options.fetch);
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

async function readStreamText(stream: AsyncIterable<Uint8Array | string>): Promise<string> {
  const decoder = new TextDecoder();
  let out = "";
  for await (const chunk of stream) {
    out += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
  }
  return out + decoder.decode();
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
  const headers = new Headers();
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

  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    if (flag === "--help" || flag === "-h") {
      options.io.stdout(WEBHOOKS_USAGE);
      return 0;
    }
    if (flag === "--trust-proxy") {
      trustProxy = true;
      continue;
    }
    if (flag === "--json") {
      json = true;
      continue;
    }
    if (flag === undefined || !valueFlags.has(flag)) {
      options.io.stderr(`error: unknown option "${String(flag)}"`);
      options.io.stderr(WEBHOOKS_USAGE);
      return 2;
    }
    const next = rest[i + 1];
    if (next === undefined || (flag !== "--body" && next.startsWith("--"))) {
      options.io.stderr(`error: ${flag} needs a value`);
      options.io.stderr(WEBHOOKS_USAGE);
      return 2;
    }
    if (flag === "--header") {
      const colon = next.indexOf(":");
      if (colon <= 0) {
        options.io.stderr(`error: --header must be in "Name: value" format`);
        return 2;
      }
      headers.append(next.slice(0, colon).trim(), next.slice(colon + 1).trim());
    } else {
      values.set(flag, next);
    }
    i += 1;
  }

  const provider = values.get("--provider");
  if (!isDoctorProvider(provider)) {
    options.io.stderr(`error: --provider must be one of ${DOCTOR_PROVIDERS.join(", ")}`);
    options.io.stderr(WEBHOOKS_USAGE);
    return 2;
  }

  const url = values.get("--url") ?? "https://example.com/webhooks/sms";
  const method = (values.get("--method") ?? "POST").toUpperCase();
  if (method !== "POST" && method !== "GET") {
    options.io.stderr("error: --method must be POST or GET");
    return 2;
  }

  let body = values.get("--body");
  if (body === "-") {
    if (options.stdin === undefined) {
      options.io.stderr("error: --body - requires stdin input");
      return 2;
    }
    body = await readStreamText(options.stdin);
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

  const publicUrl = values.get("--public-url");
  const request = new Request(url, {
    method,
    headers,
    ...(method === "GET" ? {} : { body: body ?? "" }),
  });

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
      const secret = values.get("--webhook-secret") ?? envValue("SINCH_WEBHOOK_SECRET");
      const username = values.get("--username") ?? envValue("SINCH_WEBHOOK_USERNAME");
      const password = values.get("--password") ?? envValue("SINCH_WEBHOOK_PASSWORD");
      parseOptions = {
        provider: "sinch",
        request,
        credentials:
          secret.length > 0
            ? { kind: "hmac", webhookSecret: secret }
            : { kind: "basic", username, password },
        ...(toleranceSec === undefined ? {} : { toleranceSec }),
      };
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

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--help" || flag === "-h") {
      options.io.stdout(MCP_USAGE);
      return 0;
    }
    if (flag === "--allow-live-send") {
      allowLiveSend = true;
      continue;
    }
    if (flag === "--adapter") {
      const next = argv[i + 1];
      if (!isDoctorProvider(next)) {
        options.io.stderr(`error: --adapter must be one of ${DOCTOR_PROVIDERS.join(", ")}`);
        options.io.stderr(MCP_USAGE);
        return 2;
      }
      if (!requested.includes(next)) {
        requested.push(next);
      }
      i += 1;
      continue;
    }
    options.io.stderr(`error: unknown option "${String(flag)}"`);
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
      adapters.push(adapterFromEnv(name, options.env, options.fetch));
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
  const write = options.io.writeRaw ?? ((chunk: string) => options.io.stdout(chunk.replace(/\n$/, "")));
  await serveSmsMcpStdio(server, { input: options.stdin, write });
  return 0;
}

function displaySender(value: string): string {
  return value.startsWith("+") ? maskPhoneNumber(value) : value;
}

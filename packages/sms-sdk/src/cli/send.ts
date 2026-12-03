import type { SmsAdapter, SmsFrom } from "../core/adapters.js";
import { createSmsClient } from "../core/client.js";
import { isE164, maskPhoneNumber } from "../core/e164.js";
import { estimateSegments } from "../core/encoding.js";
import { isSmsError } from "../core/errors.js";
import type { SmsSendInput } from "../core/types.js";
import {
  adapterFromEnv,
  configuredSender,
  DOCTOR_PROVIDERS,
  isDoctorProvider,
  parseSenderValue,
} from "./config.js";
import type { DoctorExitCode } from "./doctor.js";
import { displaySender, isMissingFlagValue, splitFlagToken, type CliOptions } from "./shared.js";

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

export async function runSend(argv: readonly string[], options: CliOptions): Promise<DoctorExitCode> {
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
    const parsedValidity = /^[1-9]\d*$/.test(rawValidity) ? Number(rawValidity) : Number.NaN;
    if (!Number.isSafeInteger(parsedValidity)) {
      options.io.stderr("error: --validity-period must be a positive safe integer");
      return 2;
    }
    validityPeriodSec = parsedValidity;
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

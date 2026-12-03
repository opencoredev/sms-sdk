import { createSmsClient } from "../core/client.js";
import { isSmsError } from "../core/errors.js";
import { adapterFromEnv, DOCTOR_PROVIDERS, isDoctorProvider } from "./config.js";
import type { DoctorExitCode } from "./doctor.js";
import { isMissingFlagValue, splitFlagToken, type CliOptions } from "./shared.js";

const LOOKUP_USAGE = `Usage: sms-sdk lookup --adapter <${DOCTOR_PROVIDERS.join("|")}> --id <providerId> [--json]

Looks up one sent message's delivery status with the provider (read-only).

Options:
  --adapter <name>           Provider to query (required)
  --id <providerId>          Provider message ID returned by send() or a webhook (required)
  --vonage-auth <basic|jwt>  Override Vonage auth mode when both Basic and JWT env vars are set
  --json                     Print machine-readable JSON
  --help                     Show this help`;

export async function runLookup(argv: readonly string[], options: CliOptions): Promise<DoctorExitCode> {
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

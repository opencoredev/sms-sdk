import { catalogEntryForEnv, isProviderEnvConfigured, PROVIDER_CATALOG } from "./config.js";
import type { DoctorExitCode } from "./doctor.js";
import type { CliOptions } from "./shared.js";

const PROVIDERS_USAGE = `Usage: sms-sdk providers [--json]

Lists all 6 built-in providers, support status, capabilities, webhook auth,
required environment variables, and whether each provider is configured in env.`;

export function runProviders(argv: readonly string[], options: CliOptions): DoctorExitCode {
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

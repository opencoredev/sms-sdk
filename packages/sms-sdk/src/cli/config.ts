import type { AdapterSupport, SmsAdapter, SmsCapabilities, SmsFrom } from "../core/adapters.js";
import { ConfigurationError } from "../core/errors.js";
import type { FetchLike } from "../core/http.js";
import { PLIVO_CAPABILITIES, PLIVO_SUPPORT_NOTES, plivo } from "../providers/plivo.js";
import { TELNYX_CAPABILITIES, telnyx } from "../providers/telnyx.js";
import { TWILIO_CAPABILITIES, twilio } from "../providers/twilio.js";
import { VONAGE_BASIC_CAPABILITIES, VONAGE_JWT_CAPABILITIES, VONAGE_SUPPORT_NOTES, vonage } from "../providers/vonage.js";
import { BANDWIDTH_CAPABILITIES, BANDWIDTH_SUPPORT_NOTES, bandwidth } from "../providers/bandwidth.js";
import { SINCH_CAPABILITIES, SINCH_SUPPORT_NOTES, sinch } from "../providers/sinch.js";
import { SMSBOOSTING_CAPABILITIES, SMSBOOSTING_SUPPORT_NOTES, smsboosting } from "../providers/smsboosting.js";

/** Providers the doctor CLI can check. */
export const DOCTOR_PROVIDERS = ["twilio", "telnyx", "plivo", "vonage", "bandwidth", "sinch", "smsboosting"] as const;

/** A provider name accepted by `--adapter`. */
export type DoctorProvider = (typeof DOCTOR_PROVIDERS)[number];

/** Environment variables read by the doctor CLI and the examples. */
export const PROVIDER_ENV: Readonly<
  Record<DoctorProvider, { readonly required: readonly (readonly string[])[]; readonly optional: readonly string[]; readonly secret: readonly string[] }>
> = {
  twilio: {
    required: [["TWILIO_ACCOUNT_SID"], ["TWILIO_AUTH_TOKEN", "TWILIO_API_KEY_SID"]],
    optional: ["TWILIO_API_KEY_SECRET", "TWILIO_FROM", "TWILIO_MESSAGING_SERVICE_SID"],
    secret: ["TWILIO_AUTH_TOKEN", "TWILIO_API_KEY_SECRET"],
  },
  telnyx: {
    required: [["TELNYX_API_KEY"]],
    optional: ["TELNYX_FROM", "TELNYX_MESSAGING_PROFILE_ID"],
    secret: ["TELNYX_API_KEY"],
  },
  plivo: {
    required: [["PLIVO_AUTH_ID"], ["PLIVO_AUTH_TOKEN"]],
    optional: ["PLIVO_FROM", "PLIVO_POWERPACK_UUID"],
    secret: ["PLIVO_AUTH_TOKEN"],
  },
  vonage: {
    required: [["VONAGE_API_KEY", "VONAGE_APPLICATION_ID"]],
    optional: ["VONAGE_API_SECRET", "VONAGE_PRIVATE_KEY", "VONAGE_FROM"],
    secret: ["VONAGE_API_SECRET", "VONAGE_PRIVATE_KEY"],
  },
  bandwidth: {
    required: [["BANDWIDTH_USER_ID"], ["BANDWIDTH_API_TOKEN"], ["BANDWIDTH_API_SECRET"], ["BANDWIDTH_APPLICATION_ID"]],
    optional: ["BANDWIDTH_FROM"],
    secret: ["BANDWIDTH_API_TOKEN", "BANDWIDTH_API_SECRET"],
  },
  sinch: {
    required: [["SINCH_SERVICE_PLAN_ID"], ["SINCH_API_TOKEN"]],
    optional: ["SINCH_FROM"],
    secret: ["SINCH_API_TOKEN"],
  },
  smsboosting: {
    required: [["SMSBOOSTING_API_KEY"]],
    optional: ["SMSBOOSTING_FROM", "SMSBOOSTING_BASE_URL"],
    secret: ["SMSBOOSTING_API_KEY"],
  },
};

type Env = Readonly<Record<string, string | undefined>>;

/** Complete credential tuples that can construct each provider adapter. */
export const PROVIDER_AUTH_MODES: Readonly<Record<DoctorProvider, readonly (readonly string[])[]>> = {
  twilio: [
    ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN"],
    ["TWILIO_ACCOUNT_SID", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET"],
  ],
  telnyx: [["TELNYX_API_KEY"]],
  plivo: [["PLIVO_AUTH_ID", "PLIVO_AUTH_TOKEN"]],
  vonage: [
    ["VONAGE_API_KEY", "VONAGE_API_SECRET"],
    ["VONAGE_APPLICATION_ID", "VONAGE_PRIVATE_KEY"],
  ],
  bandwidth: [["BANDWIDTH_USER_ID", "BANDWIDTH_API_TOKEN", "BANDWIDTH_API_SECRET", "BANDWIDTH_APPLICATION_ID"]],
  sinch: [["SINCH_SERVICE_PLAN_ID", "SINCH_API_TOKEN"]],
  smsboosting: [["SMSBOOSTING_API_KEY"]],
};

function optionalNonAuthEnv(provider: DoctorProvider): readonly string[] {
  const authVars = new Set(PROVIDER_AUTH_MODES[provider].flat());
  return Object.freeze(PROVIDER_ENV[provider].optional.filter((name) => !authVars.has(name)));
}

/** Static catalog metadata for a built-in provider, usable offline without credentials. */
export type ProviderCatalogEntry = {
  readonly name: DoctorProvider;
  readonly support: AdapterSupport;
  readonly capabilities: SmsCapabilities;
  readonly messageLookup: boolean;
  readonly webhookAuth: string;
  /** Alternative complete credential tuples; satisfying any one tuple configures the provider. */
  readonly requiredEnvSets: readonly (readonly string[])[];
  /** Non-credential optional environment variables (default sender, messaging service, profile). */
  readonly optionalEnv: readonly string[];
};

/** Offline metadata for all six built-in providers. */
export const PROVIDER_CATALOG: readonly ProviderCatalogEntry[] = Object.freeze([
  {
    name: "twilio",
    support: { status: "supported", notes: [] },
    capabilities: TWILIO_CAPABILITIES,
    messageLookup: true,
    webhookAuth: "HMAC-SHA1 (X-Twilio-Signature)",
    requiredEnvSets: PROVIDER_AUTH_MODES.twilio,
    optionalEnv: optionalNonAuthEnv("twilio"),
  },
  {
    name: "telnyx",
    support: { status: "supported", notes: [] },
    capabilities: TELNYX_CAPABILITIES,
    messageLookup: true,
    webhookAuth: "Ed25519 + 300s timestamp window",
    requiredEnvSets: PROVIDER_AUTH_MODES.telnyx,
    optionalEnv: optionalNonAuthEnv("telnyx"),
  },
  {
    name: "plivo",
    support: { status: "partial", notes: PLIVO_SUPPORT_NOTES },
    capabilities: PLIVO_CAPABILITIES,
    messageLookup: true,
    webhookAuth: "HMAC-SHA256 V2 (URL + nonce)",
    requiredEnvSets: PROVIDER_AUTH_MODES.plivo,
    optionalEnv: optionalNonAuthEnv("plivo"),
  },
  {
    name: "vonage",
    support: { status: "partial", notes: VONAGE_SUPPORT_NOTES },
    capabilities: VONAGE_JWT_CAPABILITIES,
    messageLookup: true,
    webhookAuth: "HS256 JWT + payload_hash (JWT mode)",
    requiredEnvSets: PROVIDER_AUTH_MODES.vonage,
    optionalEnv: optionalNonAuthEnv("vonage"),
  },
  {
    name: "bandwidth",
    support: { status: "partial", notes: BANDWIDTH_SUPPORT_NOTES },
    capabilities: BANDWIDTH_CAPABILITIES,
    messageLookup: true,
    webhookAuth: "HTTP Basic credentials",
    requiredEnvSets: PROVIDER_AUTH_MODES.bandwidth,
    optionalEnv: optionalNonAuthEnv("bandwidth"),
  },
  {
    name: "sinch",
    support: { status: "partial", notes: SINCH_SUPPORT_NOTES },
    capabilities: SINCH_CAPABILITIES,
    messageLookup: true,
    webhookAuth: "HTTP Basic or HMAC-SHA256",
    requiredEnvSets: PROVIDER_AUTH_MODES.sinch,
    optionalEnv: optionalNonAuthEnv("sinch"),
  },
  {
    name: "smsboosting",
    support: { status: "partial", notes: SMSBOOSTING_SUPPORT_NOTES },
    capabilities: SMSBOOSTING_CAPABILITIES,
    messageLookup: false,
    webhookAuth: "none (status/history polling)",
    requiredEnvSets: PROVIDER_AUTH_MODES.smsboosting,
    optionalEnv: optionalNonAuthEnv("smsboosting"),
  },
]);

/** True when at least one complete credential combination for a provider is non-empty. */
export function isProviderEnvConfigured(provider: DoctorProvider, env: Env): boolean {
  return PROVIDER_AUTH_MODES[provider].some((tuple) =>
    tuple.every((name) => (env[name] ?? "").length > 0),
  );
}

/** Resolves which Vonage auth mode `adapterFromEnv` selects for a given environment. */
export function resolveVonageEnvMode(
  env: Env,
  preferred?: "basic" | "jwt",
): { readonly mode: "basic" | "jwt" | "unconfigured"; readonly hasBasic: boolean; readonly hasJwt: boolean } {
  const hasBasic = (env["VONAGE_API_KEY"] ?? "").length > 0 && (env["VONAGE_API_SECRET"] ?? "").length > 0;
  const hasJwt = (env["VONAGE_APPLICATION_ID"] ?? "").length > 0 && (env["VONAGE_PRIVATE_KEY"] ?? "").length > 0;
  if (preferred === "jwt") {
    return { mode: hasJwt ? "jwt" : "unconfigured", hasBasic, hasJwt };
  }
  if (preferred === "basic") {
    return { mode: hasBasic ? "basic" : "unconfigured", hasBasic, hasJwt };
  }
  // Basic-first matches `sms-sdk doctor` precedence on dual-credential environments.
  if (hasBasic) {
    return { mode: "basic", hasBasic, hasJwt };
  }
  if (hasJwt) {
    return { mode: "jwt", hasBasic, hasJwt };
  }
  return { mode: "unconfigured", hasBasic, hasJwt };
}

/** Returns catalog metadata adjusted for the active auth mode in `env` (for example Vonage Basic vs JWT). */
export function catalogEntryForEnv(entry: ProviderCatalogEntry, env: Env): ProviderCatalogEntry {
  if (entry.name !== "vonage") {
    return entry;
  }
  const resolved = resolveVonageEnvMode(env);
  if (resolved.mode === "basic") {
    return {
      ...entry,
      capabilities: VONAGE_BASIC_CAPABILITIES,
      messageLookup: true,
      webhookAuth: "None (Basic auth; configure JWT auth for webhooks)",
    };
  }
  if (resolved.mode === "jwt") {
    return {
      ...entry,
      capabilities: VONAGE_JWT_CAPABILITIES,
      messageLookup: resolved.hasBasic,
      webhookAuth: "HS256 JWT + payload_hash",
    };
  }
  return entry;
}

/** Narrows a string to a {@link DoctorProvider}. */
export function isDoctorProvider(value: string | undefined): value is DoctorProvider {
  return DOCTOR_PROVIDERS.some((provider) => provider === value);
}

/**
 * Parses a sender from an environment value or `--from` flag: `+...` is
 * E.164, 3-8 digits is a short code, anything else is an alphanumeric ID.
 */
export function parseSenderValue(value: string): SmsFrom {
  if (value.startsWith("+")) {
    return `+${value.slice(1)}`;
  }
  if (/^\d{3,8}$/.test(value)) {
    return { shortCode: value };
  }
  return { senderId: value };
}

/** The configured default sender for a provider, and the text to confirm it with. */
export function configuredSender(provider: DoctorProvider, env: Env): { readonly from: SmsFrom; readonly display: string } | undefined {
  const value = (name: string): string | undefined => {
    const raw = env[name];
    return raw === undefined || raw.length === 0 ? undefined : raw;
  };
  const service =
    provider === "twilio"
      ? value("TWILIO_MESSAGING_SERVICE_SID")
      : provider === "plivo"
        ? value("PLIVO_POWERPACK_UUID")
        : undefined;
  const direct = value(`${provider.toUpperCase()}_FROM`);
  if (direct !== undefined) {
    return { from: parseSenderValue(direct), display: direct };
  }
  if (service !== undefined) {
    return { from: { messagingService: service }, display: service };
  }
  return undefined;
}

/**
 * Builds an adapter from environment variables. Throws `ConfigurationError`
 * (from the adapter) when values are malformed.
 */
export function adapterFromEnv(
  provider: DoctorProvider,
  env: Env,
  fetcher: FetchLike | undefined,
  options?: { readonly vonageAuth?: "basic" | "jwt" },
): SmsAdapter {
  const get = (name: string): string => env[name] ?? "";
  const sender = configuredSender(provider, env);
  const common = {
    ...(sender === undefined ? {} : { from: sender.from }),
    ...(fetcher === undefined ? {} : { fetch: fetcher }),
  };

  switch (provider) {
    case "twilio":
      return get("TWILIO_AUTH_TOKEN").length > 0
        ? twilio({ accountSid: get("TWILIO_ACCOUNT_SID"), authToken: get("TWILIO_AUTH_TOKEN"), ...common })
        : twilio({
            accountSid: get("TWILIO_ACCOUNT_SID"),
            apiKeySid: get("TWILIO_API_KEY_SID"),
            apiKeySecret: get("TWILIO_API_KEY_SECRET"),
            ...common,
          });
    case "telnyx":
      return telnyx({
        apiKey: get("TELNYX_API_KEY"),
        ...(get("TELNYX_MESSAGING_PROFILE_ID").length > 0 ? { messagingProfileId: get("TELNYX_MESSAGING_PROFILE_ID") } : {}),
        ...common,
      });
    case "plivo":
      return plivo({ authId: get("PLIVO_AUTH_ID"), authToken: get("PLIVO_AUTH_TOKEN"), ...common });
    case "vonage": {
      const preferred = options?.vonageAuth;
      const resolved = resolveVonageEnvMode(env, preferred);
      if (preferred === "jwt" && resolved.mode !== "jwt") {
        const missing = (["VONAGE_APPLICATION_ID", "VONAGE_PRIVATE_KEY"] as const).filter(
          (name) => get(name).length === 0,
        );
        throw new ConfigurationError(
          `Vonage JWT auth was explicitly requested (--vonage-auth=jwt), but required environment variable(s) are missing: ${missing.join(", ")}.`,
        );
      }
      if (preferred === "basic" && resolved.mode !== "basic") {
        const missing = (["VONAGE_API_KEY", "VONAGE_API_SECRET"] as const).filter(
          (name) => get(name).length === 0,
        );
        throw new ConfigurationError(
          `Vonage Basic auth was explicitly requested (--vonage-auth=basic), but required environment variable(s) are missing: ${missing.join(", ")}.`,
        );
      }
      if (resolved.mode === "jwt") {
        return vonage({
          applicationId: get("VONAGE_APPLICATION_ID"),
          privateKey: get("VONAGE_PRIVATE_KEY"),
          ...(resolved.hasBasic
            ? { reportsCredentials: { apiKey: get("VONAGE_API_KEY"), apiSecret: get("VONAGE_API_SECRET") } }
            : {}),
          ...common,
        });
      }
      if (resolved.mode === "basic" || get("VONAGE_API_KEY").length > 0) {
        return vonage({ apiKey: get("VONAGE_API_KEY"), apiSecret: get("VONAGE_API_SECRET"), ...common });
      }
      return vonage({ applicationId: get("VONAGE_APPLICATION_ID"), privateKey: get("VONAGE_PRIVATE_KEY"), ...common });
    }
    case "bandwidth":
      return bandwidth({ userId: get("BANDWIDTH_USER_ID"), apiToken: get("BANDWIDTH_API_TOKEN"), apiSecret: get("BANDWIDTH_API_SECRET"), applicationId: get("BANDWIDTH_APPLICATION_ID"), ...common });
    case "sinch":
      return sinch({ servicePlanId: get("SINCH_SERVICE_PLAN_ID"), apiToken: get("SINCH_API_TOKEN"), ...common });
    case "smsboosting":
      return smsboosting({
        apiKey: get("SMSBOOSTING_API_KEY"),
        ...(get("SMSBOOSTING_FROM").length > 0 ? { from: get("SMSBOOSTING_FROM") } : {}),
        ...(get("SMSBOOSTING_BASE_URL").length > 0 ? { baseUrl: get("SMSBOOSTING_BASE_URL") } : {}),
        ...common,
      });
    default: {
      const _exhaustive: never = provider;
      return _exhaustive;
    }
  }
}

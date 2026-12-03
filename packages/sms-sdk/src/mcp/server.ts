import type { SmsFrom } from "../core/adapters.js";
import { estimateSegments } from "../core/encoding.js";
import { ConfigurationError, isSmsError } from "../core/errors.js";
import { isPlainObject, isRecord } from "../core/http.js";
import type { SmsClient, SmsSendInput } from "../core/types.js";
import { SDK_VERSION } from "../version.js";

/** Supported MCP protocol versions, newest first. */
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze(["2025-06-18", "2025-03-26", "2024-11-05"] as const);

/** A supported MCP protocol version string. */
export type McpProtocolVersion = (typeof SUPPORTED_MCP_PROTOCOL_VERSIONS)[number];

/** Narrows a string to a {@link McpProtocolVersion}. */
export function isSupportedMcpProtocolVersion(value: string): value is McpProtocolVersion {
  return SUPPORTED_MCP_PROTOCOL_VERSIONS.some((version) => version === value);
}

/** Standard JSON-RPC 2.0 error codes used by the MCP server. */
export const JSON_RPC_ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
} as const;

/** A JSON-RPC 2.0 request ID. */
export type JsonRpcId = string | number;

/** A JSON-RPC 2.0 response object or batch of responses. */
export type SmsMcpResponse = Record<string, unknown> | readonly Record<string, unknown>[];

/** Narrow client surface required by {@link createSmsMcpServer}. */
export type SmsMcpClient = Pick<SmsClient, "send" | "validate" | "getMessage" | "capabilities">;

/** Per-message transport context passed to {@link SmsMcpServer.handle}. */
export type SmsMcpRequestContext = {
  readonly signal?: AbortSignal;
};

/** Options for {@link createSmsMcpServer}. */
export type SmsMcpServerOptions = {
  /** Reported as `serverInfo.name`. Default `"sms-sdk"`. */
  readonly name?: string;
  /** Reported as `serverInfo.version`. Default: the package version. */
  readonly version?: string;
  /** Optional guidance sent to MCP clients during `initialize`. */
  readonly instructions?: string;
  /**
   * Enables live sending through the `sms_send` tool when `confirmSend: true`
   * is passed. Default `false` (dry-run validation preview only).
   */
  readonly allowLiveSend?: boolean;
  /**
   * Maximum JSON-RPC batch items handled concurrently when `handle()` receives
   * a batch array directly, from 1 to 100. Default `16`. Batch replies always
   * preserve input order.
   */
  readonly maxBatchConcurrency?: number;
};

/** A zero-dependency Model Context Protocol server over an {@link SmsClient}. */
export interface SmsMcpServer {
  /**
   * Handles one parsed JSON-RPC 2.0 message or batch. Returns the response, or
   * `undefined` when no reply is needed (notifications and client responses).
   */
  handle(message: unknown, context?: SmsMcpRequestContext): Promise<SmsMcpResponse | undefined>;
}

/** Discriminated classification of one parsed JSON-RPC 2.0 envelope. */
export type JsonRpcEnvelope =
  | { readonly kind: "request"; readonly id: JsonRpcId; readonly method: string; readonly params: Record<string, unknown> }
  | { readonly kind: "notification"; readonly method: string; readonly params: Record<string, unknown> }
  | { readonly kind: "response" }
  | { readonly kind: "ignored" }
  | { readonly kind: "invalid"; readonly id: JsonRpcId | null; readonly code: number; readonly message: string };

const DEFAULT_INSTRUCTIONS =
  "SMS SDK tools. Call sms_capabilities first to inspect configured providers and limits. " +
  "Use sms_validate and sms_estimate_segments for free local checks. " +
  "sms_send returns a dry-run preview until called with confirmSend: true on a server with allowLiveSend enabled; " +
  "pass a deterministic idempotencyKey per logical message (coalesces concurrent calls in-process, and deduplicates across calls when the server's SmsClient configures an IdempotencyStore), " +
  "and never resend automatically after HandoffUnknownError (retrySafe: false).";

const VALIDITY_PERIOD_SEC_MIN = 1;
const VALIDITY_PERIOD_SEC_MAX = Number.MAX_SAFE_INTEGER;

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

const SENDER_SCHEMA: Record<string, unknown> = {
  oneOf: [
    { type: "string", description: "E.164 phone number, such as +15005550006" },
    {
      type: "object",
      properties: { senderId: { type: "string" } },
      required: ["senderId"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: { shortCode: { type: "string" } },
      required: ["shortCode"],
      additionalProperties: false,
    },
    {
      type: "object",
      properties: { messagingService: { type: "string" } },
      required: ["messagingService"],
      additionalProperties: false,
    },
  ],
};

const MESSAGE_PROPERTIES: Record<string, unknown> = {
  to: { type: "string", description: "Recipient phone number in E.164 format, such as +14155550123." },
  body: { type: "string", description: "Message text. May be empty only when mediaUrls is non-empty." },
  from: { ...SENDER_SCHEMA, description: "Optional sender override." },
  fromByAdapter: {
    type: "object",
    additionalProperties: SENDER_SCHEMA,
    description: "Optional sender per adapter name for fallback chains.",
  },
  idempotencyKey: {
    type: "string",
    description: "Caller-chosen key per logical message (1-255 characters).",
  },
  mediaUrls: {
    type: "array",
    items: { type: "string" },
    description: "Absolute http(s) MMS media URLs.",
  },
  sendAt: {
    type: "string",
    description: "Optional timezone-qualified ISO-8601 timestamp (e.g. 2026-12-10T15:00:00Z) for scheduled sending.",
  },
  validityPeriodSec: {
    type: "integer",
    minimum: VALIDITY_PERIOD_SEC_MIN,
    maximum: VALIDITY_PERIOD_SEC_MAX,
    description: "Optional delivery validity window in seconds.",
  },
  webhookUrl: {
    type: "string",
    description: "Optional per-message status webhook URL.",
  },
};

const TOOL_DEFINITIONS = deepFreeze([
  {
    name: "sms_capabilities",
    title: "SMS capabilities",
    description: "List configured SMS adapters, their support status, sender types, MMS/scheduling/lookup support, and default senders.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "sms_estimate_segments",
    title: "Estimate SMS segments",
    description: "Estimate GSM-7 vs UCS-2 encoding, character units, segment count, and any characters forcing UCS-2. Local and free.",
    inputSchema: {
      type: "object",
      properties: { body: { type: "string", description: "Message text to measure." } },
      required: ["body"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "sms_validate",
    title: "Validate SMS message",
    description: "Run local preflight validation (E.164, sender, capabilities, and segment estimate) without contacting any provider.",
    inputSchema: {
      type: "object",
      properties: MESSAGE_PROPERTIES,
      required: ["to", "body"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "sms_get_message",
    title: "Look up SMS message",
    description: "Look up a sent message's delivery status with the provider by providerId. Read-only; never sends.",
    inputSchema: {
      type: "object",
      properties: {
        providerId: { type: "string", description: "Provider message ID returned by send() or a webhook." },
        adapter: { type: "string", description: "Adapter name to query. Defaults to the primary adapter." },
      },
      required: ["providerId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "sms_send",
    title: "Send SMS message",
    description:
      "Validate and send an SMS/MMS message. Returns a dry-run preview unless confirmSend is true and the server enabled allowLiveSend.",
    inputSchema: {
      type: "object",
      properties: {
        ...MESSAGE_PROPERTIES,
        confirmSend: {
          type: "boolean",
          description: "Must be true (and server allowLiveSend enabled) to send a real billable message.",
        },
      },
      required: ["to", "body"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
] as const);

type ToolName = (typeof TOOL_DEFINITIONS)[number]["name"];

const TOOL_ALLOWED_KEYS: Readonly<Record<ToolName, ReadonlySet<string>>> = {
  sms_capabilities: new Set<string>([]),
  sms_estimate_segments: new Set<string>(["body"]),
  sms_validate: new Set<string>(Object.keys(MESSAGE_PROPERTIES)),
  sms_get_message: new Set<string>(["providerId", "adapter"]),
  sms_send: new Set<string>([...Object.keys(MESSAGE_PROPERTIES), "confirmSend"]),
};

function isToolName(value: string): value is ToolName {
  return Object.hasOwn(TOOL_ALLOWED_KEYS, value);
}

/** Builds a JSON-RPC 2.0 error object. */
export function jsonRpcError(id: JsonRpcId | null, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function isValidWireReply(wire: unknown, expectedId: JsonRpcId | null): boolean {
  if (!isPlainObject(wire)) {
    return false;
  }
  if (ownProperty(wire, "jsonrpc") !== "2.0") {
    return false;
  }
  if (Object.hasOwn(wire, "method")) {
    return false;
  }
  if (!Object.hasOwn(wire, "id") || wire["id"] !== expectedId) {
    return false;
  }
  const hasResult = Object.hasOwn(wire, "result");
  const hasError = Object.hasOwn(wire, "error");
  if (hasResult === hasError) {
    return false;
  }
  if (hasError) {
    const err = wire["error"];
    if (
      !isPlainObject(err) ||
      !Object.hasOwn(err, "code") ||
      typeof err["code"] !== "number" ||
      !Number.isSafeInteger(err["code"]) ||
      !Object.hasOwn(err, "message") ||
      typeof err["message"] !== "string"
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Serializes one JSON-RPC 2.0 reply at most once and verifies the wire envelope
 * and `expectedId`. Falls back to `-32603 Internal error` for `expectedId` on
 * any serialization or shape fault.
 */
export function encodeJsonRpcReply(response: unknown, expectedId: JsonRpcId | null): string {
  if (isRecord(response)) {
    try {
      const encoded = JSON.stringify(response);
      if (typeof encoded === "string" && encoded.startsWith("{")) {
        const wire: unknown = JSON.parse(encoded);
        if (isValidWireReply(wire, expectedId)) {
          return encoded;
        }
      }
    } catch {
      // Fall through to -32603.
    }
  }
  return JSON.stringify(jsonRpcError(expectedId, JSON_RPC_ERROR_CODES.internalError, "Internal error"));
}

/** Validates an integer transport option at server or transport creation time. */
export function requireIntegerOption(input: {
  readonly value: number | undefined;
  readonly fallback: number;
  readonly min: number;
  readonly name: string;
}): number {
  const value = input.value === undefined ? input.fallback : input.value;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < input.min) {
    throw new ConfigurationError(`${input.name} must be a safe integer of at least ${input.min}.`);
  }
  return value;
}

/** Default maximum concurrent JSON-RPC batch items. */
export const DEFAULT_BATCH_CONCURRENCY = 16;

/** Upper bound on concurrent JSON-RPC batch items. */
export const MAX_BATCH_CONCURRENCY = 100;

/** Validates a bounded batch concurrency option in the range 1..100. */
export function requireBatchConcurrency(value: number | undefined): number {
  const concurrency = requireIntegerOption({
    value,
    fallback: DEFAULT_BATCH_CONCURRENCY,
    min: 1,
    name: "maxBatchConcurrency",
  });
  if (concurrency > MAX_BATCH_CONCURRENCY) {
    throw new ConfigurationError(`maxBatchConcurrency must be at most ${MAX_BATCH_CONCURRENCY}.`);
  }
  return concurrency;
}

/** True when `value` is a valid JSON-RPC 2.0 request ID (string or safe integer). */
export function isRequestId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value));
}

/** Extracts the canonical JSON-RPC ID key from a `notifications/cancelled` notification, if valid. */
export function cancelledRequestIdKey(envelope: JsonRpcEnvelope): string | undefined {
  if (envelope.kind !== "notification" || envelope.method !== "notifications/cancelled") {
    return undefined;
  }
  try {
    const requestId = Object.hasOwn(envelope.params, "requestId") ? envelope.params["requestId"] : undefined;
    return isRequestId(requestId) ? JSON.stringify(requestId) : undefined;
  } catch {
    return undefined;
  }
}

function ownProperty(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Classifies one JSON-RPC 2.0 envelope using own properties inside a fault
 * boundary so throwing getters or proxies fail only their own entry.
 */
export function classifyJsonRpcEnvelope(raw: unknown): JsonRpcEnvelope {
  try {
    if (!isPlainObject(raw)) {
      return { kind: "invalid", id: null, code: JSON_RPC_ERROR_CODES.invalidRequest, message: "Invalid Request" };
    }
    if (ownProperty(raw, "jsonrpc") !== "2.0") {
      return { kind: "invalid", id: null, code: JSON_RPC_ERROR_CODES.invalidRequest, message: "Invalid Request" };
    }

    const hasId = Object.hasOwn(raw, "id");
    const id = hasId ? raw["id"] : undefined;
    const hasMethod = Object.hasOwn(raw, "method");
    const method = hasMethod ? raw["method"] : undefined;

    if (!hasMethod) {
      const hasResult = Object.hasOwn(raw, "result");
      const hasError = Object.hasOwn(raw, "error");
      const validResponseId = hasId && (isRequestId(id) || id === null);
      const rawError = hasError ? raw["error"] : undefined;
      const validErrorObject =
        hasError &&
        isPlainObject(rawError) &&
        Object.hasOwn(rawError, "code") &&
        typeof rawError["code"] === "number" &&
        Number.isSafeInteger(rawError["code"]) &&
        Object.hasOwn(rawError, "message") &&
        typeof rawError["message"] === "string";
      if (validResponseId && ((hasResult && !hasError) || (!hasResult && validErrorObject))) {
        return { kind: "response" };
      }
      return {
        kind: "invalid",
        id: isRequestId(id) ? id : null,
        code: JSON_RPC_ERROR_CODES.invalidRequest,
        message: "Invalid Request",
      };
    }

    if (typeof method !== "string" || method.length === 0) {
      return {
        kind: "invalid",
        id: isRequestId(id) ? id : null,
        code: JSON_RPC_ERROR_CODES.invalidRequest,
        message: "Invalid Request",
      };
    }

    const hasParams = Object.hasOwn(raw, "params");
    const rawParams = hasParams ? raw["params"] : undefined;
    if (rawParams !== undefined && !isPlainObject(rawParams)) {
      if (!hasId) {
        // JSON-RPC 2.0 §4.1 forbids replying to a notification, even with malformed params.
        return { kind: "ignored" };
      }
      return {
        kind: "invalid",
        id: isRequestId(id) ? id : null,
        code: JSON_RPC_ERROR_CODES.invalidParams,
        message: "params must be an object",
      };
    }
    const params: Record<string, unknown> = rawParams ?? {};

    if (!hasId) {
      return { kind: "notification", method, params };
    }
    if (!isRequestId(id)) {
      return { kind: "invalid", id: null, code: JSON_RPC_ERROR_CODES.invalidRequest, message: "Invalid Request" };
    }
    return { kind: "request", id, method, params };
  } catch {
    return { kind: "invalid", id: null, code: JSON_RPC_ERROR_CODES.invalidRequest, message: "Invalid Request" };
  }
}

const STRICT_ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

/** Parses a timezone-qualified ISO-8601 timestamp with calendar bounds; returns invalid Date otherwise. */
function parseIsoDate(value: string): Date {
  const match = STRICT_ISO_TIMESTAMP.exec(value);
  if (match === null) {
    return new Date(Number.NaN);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[10] === undefined ? 0 : Number(match[10]);
  const offsetMinute = match[11] === undefined ? 0 : Number(match[11]);

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    return new Date(Number.NaN);
  }
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return new Date(Number.NaN);
  }
  return new Date(value);
}

function serializeMcpError(error: unknown): Record<string, unknown> {
  if (isSmsError(error)) {
    return error.toJSON() as unknown as Record<string, unknown>;
  }
  return {
    code: "internal_error",
    message: "The SMS operation failed unexpectedly.",
    retrySafe: false,
  };
}

function parseSenderArg(value: unknown): { readonly ok: true; readonly value: SmsFrom } | { readonly ok: false; readonly message: string } {
  if (typeof value === "string") {
    return { ok: true, value: value as SmsFrom };
  }
  if (!isPlainObject(value)) {
    return { ok: false, message: "sender must be a string or plain sender object" };
  }
  const keys = Object.keys(value);
  if (keys.length !== 1) {
    return { ok: false, message: "sender object must have exactly one of senderId, shortCode, or messagingService" };
  }
  const key = keys[0];
  const raw = key === undefined ? undefined : value[key];
  if (typeof raw !== "string") {
    return { ok: false, message: `sender.${String(key)} must be a string` };
  }
  if (key === "senderId") return { ok: true, value: { senderId: raw } };
  if (key === "shortCode") return { ok: true, value: { shortCode: raw } };
  if (key === "messagingService") return { ok: true, value: { messagingService: raw } };
  return { ok: false, message: "sender object must have one of senderId, shortCode, or messagingService" };
}

type ParsedMessageArgs =
  | { readonly ok: true; readonly input: SmsSendInput }
  | { readonly ok: false; readonly message: string };

function parseMessageArgs(args: Record<string, unknown>): ParsedMessageArgs {
  const to = ownProperty(args, "to");
  const body = ownProperty(args, "body");
  if (typeof to !== "string") {
    return { ok: false, message: "to must be a string" };
  }
  if (typeof body !== "string") {
    return { ok: false, message: "body must be a string" };
  }

  let from: SmsFrom | undefined;
  if (Object.hasOwn(args, "from") && args["from"] !== undefined) {
    const parsedFrom = parseSenderArg(args["from"]);
    if (!parsedFrom.ok) return parsedFrom;
    from = parsedFrom.value;
  }

  let fromByAdapter: Readonly<Record<string, SmsFrom>> | undefined;
  if (Object.hasOwn(args, "fromByAdapter") && args["fromByAdapter"] !== undefined) {
    const rawMap = args["fromByAdapter"];
    if (!isPlainObject(rawMap)) {
      return { ok: false, message: "fromByAdapter must be a plain object" };
    }
    const entries = Object.create(null) as Record<string, SmsFrom>;
    for (const key of Object.keys(rawMap)) {
      const parsedEntry = parseSenderArg(rawMap[key]);
      if (!parsedEntry.ok) {
        return { ok: false, message: `fromByAdapter.${key}: ${parsedEntry.message}` };
      }
      entries[key] = parsedEntry.value;
    }
    fromByAdapter = entries;
  }

  let idempotencyKey: string | undefined;
  if (Object.hasOwn(args, "idempotencyKey") && args["idempotencyKey"] !== undefined) {
    if (typeof args["idempotencyKey"] !== "string") {
      return { ok: false, message: "idempotencyKey must be a string" };
    }
    idempotencyKey = args["idempotencyKey"];
  }

  let mediaUrls: readonly string[] | undefined;
  if (Object.hasOwn(args, "mediaUrls") && args["mediaUrls"] !== undefined) {
    const rawUrls = args["mediaUrls"];
    if (!Array.isArray(rawUrls) || !rawUrls.every((entry): entry is string => typeof entry === "string")) {
      return { ok: false, message: "mediaUrls must be an array of strings" };
    }
    mediaUrls = [...rawUrls];
  }

  let sendAt: Date | undefined;
  if (Object.hasOwn(args, "sendAt") && args["sendAt"] !== undefined) {
    if (typeof args["sendAt"] !== "string") {
      return { ok: false, message: "sendAt must be an ISO-8601 string" };
    }
    sendAt = parseIsoDate(args["sendAt"]);
  }

  let validityPeriodSec: number | undefined;
  if (Object.hasOwn(args, "validityPeriodSec") && args["validityPeriodSec"] !== undefined) {
    const rawValidity = args["validityPeriodSec"];
    if (
      typeof rawValidity !== "number" ||
      !Number.isSafeInteger(rawValidity) ||
      rawValidity < VALIDITY_PERIOD_SEC_MIN ||
      rawValidity > VALIDITY_PERIOD_SEC_MAX
    ) {
      return {
        ok: false,
        message: `validityPeriodSec must be an integer between ${VALIDITY_PERIOD_SEC_MIN} and ${VALIDITY_PERIOD_SEC_MAX}`,
      };
    }
    validityPeriodSec = rawValidity;
  }

  let webhookUrl: string | undefined;
  if (Object.hasOwn(args, "webhookUrl") && args["webhookUrl"] !== undefined) {
    if (typeof args["webhookUrl"] !== "string") {
      return { ok: false, message: "webhookUrl must be a string" };
    }
    webhookUrl = args["webhookUrl"];
  }

  return {
    ok: true,
    input: {
      to: to as SmsSendInput["to"],
      body,
      ...(from === undefined ? {} : { from }),
      ...(fromByAdapter === undefined ? {} : { fromByAdapter }),
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      ...(mediaUrls === undefined ? {} : { mediaUrls }),
      ...(sendAt === undefined ? {} : { sendAt }),
      ...(validityPeriodSec === undefined ? {} : { validityPeriodSec }),
      ...(webhookUrl === undefined ? {} : { webhookUrl }),
    },
  };
}

function validateAllowedKeys(tool: ToolName, args: Record<string, unknown>): string | undefined {
  const allowed = TOOL_ALLOWED_KEYS[tool];
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      return `Unknown argument "${key}" for tool "${tool}"`;
    }
  }
  return undefined;
}

/**
 * Creates a zero-dependency MCP server over an {@link SmsClient}.
 *
 * Implements the MCP lifecycle (`initialize`, `ping`, `tools/list`, `tools/call`).
 * Live sending is disabled by default (`allowLiveSend: false`): even with
 * `confirmSend: true`, `sms_send` returns a dry-run validation preview until
 * `allowLiveSend: true` is opted into.
 */
export function createSmsMcpServer(
  client: SmsMcpClient,
  options: SmsMcpServerOptions = {},
): SmsMcpServer {
  if (
    !isRecord(client) ||
    typeof client.send !== "function" ||
    typeof client.validate !== "function" ||
    typeof client.getMessage !== "function" ||
    typeof client.capabilities !== "function"
  ) {
    throw new ConfigurationError("createSmsMcpServer requires a valid SmsClient.");
  }
  if (!isRecord(options)) {
    throw new ConfigurationError("createSmsMcpServer options must be an object.");
  }
  if (options.name !== undefined && (typeof options.name !== "string" || options.name.length === 0)) {
    throw new ConfigurationError("MCP server name must be a non-empty string.");
  }
  if (options.version !== undefined && (typeof options.version !== "string" || options.version.length === 0)) {
    throw new ConfigurationError("MCP server version must be a non-empty string.");
  }
  if (options.instructions !== undefined && typeof options.instructions !== "string") {
    throw new ConfigurationError("MCP server instructions must be a string.");
  }
  if (options.allowLiveSend !== undefined && typeof options.allowLiveSend !== "boolean") {
    throw new ConfigurationError("MCP server allowLiveSend must be a boolean.");
  }

  const serverName = options.name ?? "sms-sdk";
  const serverVersion = options.version ?? SDK_VERSION;
  const instructions = options.instructions ?? DEFAULT_INSTRUCTIONS;
  const allowLiveSend = options.allowLiveSend ?? false;
  const maxBatchConcurrency = requireBatchConcurrency(options.maxBatchConcurrency);

  async function callTool(
    name: ToolName,
    args: Record<string, unknown>,
    context: SmsMcpRequestContext,
  ): Promise<{ readonly kind: "ok"; readonly outcome: Record<string, unknown> } | { readonly kind: "invalid_params"; readonly message: string }> {
    const unknownKeyError = validateAllowedKeys(name, args);
    if (unknownKeyError !== undefined) {
      return { kind: "invalid_params", message: unknownKeyError };
    }

    switch (name) {
      case "sms_capabilities":
        return { kind: "ok", outcome: { ok: true, adapters: client.capabilities() } };

      case "sms_estimate_segments": {
        const body = ownProperty(args, "body");
        if (typeof body !== "string") {
          return { kind: "invalid_params", message: "body must be a string" };
        }
        return { kind: "ok", outcome: { ok: true, estimate: estimateSegments(body) } };
      }

      case "sms_validate": {
        const parsed = parseMessageArgs(args);
        if (!parsed.ok) {
          return { kind: "invalid_params", message: parsed.message };
        }
        return { kind: "ok", outcome: { ok: true, validation: client.validate(parsed.input) } };
      }

      case "sms_get_message": {
        const providerId = ownProperty(args, "providerId");
        const adapter = ownProperty(args, "adapter");
        if (typeof providerId !== "string" || providerId.length === 0) {
          return { kind: "invalid_params", message: "providerId must be a non-empty string" };
        }
        if (adapter !== undefined && typeof adapter !== "string") {
          return { kind: "invalid_params", message: "adapter must be a string" };
        }
        try {
          const status = await client.getMessage(providerId, {
            ...(adapter === undefined ? {} : { adapter }),
            ...(context.signal === undefined ? {} : { signal: context.signal }),
          });
          return {
            kind: "ok",
            outcome: status === undefined ? { ok: true, found: false } : { ok: true, found: true, status },
          };
        } catch (error) {
          return { kind: "ok", outcome: { ok: false, error: serializeMcpError(error) } };
        }
      }

      case "sms_send": {
        const confirmSend = ownProperty(args, "confirmSend");
        if (confirmSend !== undefined && typeof confirmSend !== "boolean") {
          return { kind: "invalid_params", message: "confirmSend must be a boolean" };
        }
        const parsed = parseMessageArgs(args);
        if (!parsed.ok) {
          return { kind: "invalid_params", message: parsed.message };
        }
        const validation = client.validate(parsed.input);
        if (!validation.supported) {
          return {
            kind: "ok",
            outcome: {
              ok: false,
              dryRun: true,
              liveSendEnabled: allowLiveSend,
              validation,
            },
          };
        }
        if (confirmSend !== true || !allowLiveSend) {
          return {
            kind: "ok",
            outcome: {
              ok: true,
              dryRun: true,
              liveSendEnabled: allowLiveSend,
              validation,
              message: allowLiveSend
                ? "Dry-run preview only. Call sms_send again with confirmSend: true to send this billable message."
                : "Dry-run preview only. Live sending is disabled on this MCP server (allowLiveSend: false).",
            },
          };
        }
        try {
          const result = await client.send(
            parsed.input,
            context.signal === undefined ? undefined : { signal: context.signal },
          );
          return { kind: "ok", outcome: { ok: true, dryRun: false, result } };
        } catch (error) {
          return { kind: "ok", outcome: { ok: false, dryRun: false, error: serializeMcpError(error) } };
        }
      }

      default: {
        const _exhaustive: never = name;
        return _exhaustive;
      }
    }
  }

  async function handleRequest(
    method: string,
    params: Record<string, unknown>,
    context: SmsMcpRequestContext,
  ): Promise<{ readonly result: Record<string, unknown> } | { readonly code: number; readonly message: string }> {
    switch (method) {
      case "initialize": {
        const requested = ownProperty(params, "protocolVersion");
        return {
          result: {
            protocolVersion:
              typeof requested === "string" && isSupportedMcpProtocolVersion(requested)
                ? requested
                : SUPPORTED_MCP_PROTOCOL_VERSIONS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: serverName, version: serverVersion },
            instructions,
          },
        };
      }
      case "ping":
        return { result: {} };
      case "tools/list":
        return { result: { tools: TOOL_DEFINITIONS } };
      case "tools/call": {
        const name = ownProperty(params, "name");
        const hasArgs = Object.hasOwn(params, "arguments");
        const rawArgs = hasArgs ? params["arguments"] : undefined;
        if (typeof name !== "string" || !isToolName(name)) {
          return { code: JSON_RPC_ERROR_CODES.invalidParams, message: "Unknown tool" };
        }
        if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
          return { code: JSON_RPC_ERROR_CODES.invalidParams, message: "arguments must be a plain object" };
        }
        const safeArgs: Record<string, unknown> = {};
        if (rawArgs !== undefined) {
          for (const key of Object.keys(rawArgs)) {
            Object.defineProperty(safeArgs, key, {
              value: rawArgs[key],
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        }
        const call = await callTool(name, safeArgs, context);
        if (call.kind === "invalid_params") {
          return { code: JSON_RPC_ERROR_CODES.invalidParams, message: call.message };
        }
        const { outcome } = call;
        return {
          result: {
            content: [{ type: "text", text: JSON.stringify(outcome) }],
            structuredContent: outcome,
            isError: outcome["ok"] !== true,
          },
        };
      }
      default:
        return { code: JSON_RPC_ERROR_CODES.methodNotFound, message: "Method not found" };
    }
  }

  async function handleSingle(
    message: unknown,
    context: SmsMcpRequestContext,
  ): Promise<Record<string, unknown> | undefined> {
    const envelope = classifyJsonRpcEnvelope(message);
    switch (envelope.kind) {
      case "notification":
      case "response":
      case "ignored":
        return undefined;
      case "invalid":
        return jsonRpcError(envelope.id, envelope.code, envelope.message);
      case "request": {
        try {
          const reply = await handleRequest(envelope.method, envelope.params, context);
          return "result" in reply
            ? { jsonrpc: "2.0", id: envelope.id, result: reply.result }
            : jsonRpcError(envelope.id, reply.code, reply.message);
        } catch {
          return jsonRpcError(envelope.id, JSON_RPC_ERROR_CODES.internalError, "Internal error");
        }
      }
      default: {
        const _exhaustive: never = envelope;
        return _exhaustive;
      }
    }
  }

  return {
    async handle(message, context = {}) {
      let isBatch = false;
      let length = 0;
      try {
        if (Array.isArray(message)) {
          isBatch = true;
          const rawLength: unknown = message.length;
          if (
            typeof rawLength !== "number" ||
            !Number.isInteger(rawLength) ||
            rawLength < 0 ||
            rawLength > 0xffff_ffff
          ) {
            return jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Invalid Request");
          }
          length = rawLength;
        }
      } catch {
        return jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Invalid Request");
      }

      if (!isBatch) {
        return handleSingle(message, context);
      }
      if (length === 0) {
        return jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Invalid Request");
      }

      const batch = message as readonly unknown[];
      const envelopes: JsonRpcEnvelope[] = Array.from({ length });
      const inBatchCancelledKeys = new Set<string>();
      for (let index = 0; index < length; index += 1) {
        let envelope: JsonRpcEnvelope;
        try {
          const item = batch[index];
          envelope = Array.isArray(item)
            ? { kind: "invalid", id: null, code: JSON_RPC_ERROR_CODES.invalidRequest, message: "Invalid Request" }
            : classifyJsonRpcEnvelope(item);
        } catch {
          envelope = { kind: "invalid", id: null, code: JSON_RPC_ERROR_CODES.invalidRequest, message: "Invalid Request" };
        }
        envelopes[index] = envelope;
        const cancelKey = cancelledRequestIdKey(envelope);
        if (cancelKey !== undefined) {
          inBatchCancelledKeys.add(cancelKey);
        }
      }

      type BatchRequestWork = {
        readonly index: number;
        readonly id: JsonRpcId;
        readonly method: string;
        readonly params: Record<string, unknown>;
      };
      const seenIds = new Set<string>();
      const settled: (Record<string, unknown> | undefined)[] = Array.from({ length });
      const work: BatchRequestWork[] = [];
      for (const [index, envelope] of envelopes.entries()) {
        switch (envelope.kind) {
          case "notification":
          case "response":
          case "ignored":
            settled[index] = undefined;
            break;
          case "invalid": {
            if (envelope.id !== null) {
              const key = JSON.stringify(envelope.id);
              if (seenIds.has(key)) {
                settled[index] = jsonRpcError(null, envelope.code, envelope.message);
              } else {
                seenIds.add(key);
                settled[index] = jsonRpcError(envelope.id, envelope.code, envelope.message);
              }
            } else {
              settled[index] = jsonRpcError(null, envelope.code, envelope.message);
            }
            break;
          }
          case "request": {
            const key = JSON.stringify(envelope.id);
            if (seenIds.has(key)) {
              settled[index] = jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Duplicate request id");
            } else if (inBatchCancelledKeys.has(key)) {
              seenIds.add(key);
              settled[index] = undefined;
            } else {
              seenIds.add(key);
              work.push({ index, id: envelope.id, method: envelope.method, params: envelope.params });
            }
            break;
          }
          default: {
            const _exhaustive: never = envelope;
            settled[index] = _exhaustive;
          }
        }
      }

      if (work.length > 0) {
        let cursor = 0;
        const workerCount = Math.min(maxBatchConcurrency, work.length);
        const worker = async (): Promise<void> => {
          for (;;) {
            if (context.signal?.aborted === true) {
              return;
            }
            const task = work[cursor];
            if (task === undefined) {
              return;
            }
            cursor += 1;
            try {
              const reply = await handleRequest(task.method, task.params, context);
              settled[task.index] =
                "result" in reply
                  ? { jsonrpc: "2.0", id: task.id, result: reply.result }
                  : jsonRpcError(task.id, reply.code, reply.message);
            } catch {
              settled[task.index] = jsonRpcError(task.id, JSON_RPC_ERROR_CODES.internalError, "Internal error");
            }
          }
        };
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
      }

      const answered = settled.filter((entry): entry is Record<string, unknown> => entry !== undefined);
      return answered.length === 0 ? undefined : answered;
    },
  };
}

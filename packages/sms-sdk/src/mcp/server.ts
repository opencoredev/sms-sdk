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

/** The newest MCP protocol version, which forbids JSON-RPC batch arrays. */
export const BATCHLESS_PROTOCOL_VERSION: McpProtocolVersion = "2025-06-18";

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

const VALIDITY_PERIOD_SEC_MAX = Number.MAX_SAFE_INTEGER;

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

const SENDER_SCHEMA = {
  oneOf: [
    { type: "string", description: "E.164 phone number, such as +15005550006" },
    ...["senderId", "shortCode", "messagingService"].map((key) => ({
      type: "object",
      properties: { [key]: { type: "string" } },
      required: [key],
      additionalProperties: false,
    })),
  ],
};

const MESSAGE_PROPERTIES = {
  to: { type: "string", description: "Recipient phone number in E.164 format, such as +14155550123." },
  body: { type: "string", description: "Message text. May be empty only when mediaUrls is non-empty." },
  from: { ...SENDER_SCHEMA, description: "Optional sender override." },
  fromByAdapter: {
    type: "object",
    additionalProperties: SENDER_SCHEMA,
    description: "Optional sender per adapter name for fallback chains.",
  },
  idempotencyKey: { type: "string", description: "Caller-chosen key per logical message (1-255 characters)." },
  mediaUrls: { type: "array", items: { type: "string" }, description: "Absolute http(s) MMS media URLs." },
  sendAt: {
    type: "string",
    description: "Optional timezone-qualified ISO-8601 timestamp (e.g. 2026-12-10T15:00:00Z) for scheduled sending.",
  },
  validityPeriodSec: {
    type: "integer",
    minimum: 1,
    maximum: VALIDITY_PERIOD_SEC_MAX,
    description: "Optional delivery validity window in seconds.",
  },
  webhookUrl: { type: "string", description: "Optional per-message status webhook URL." },
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const TOOL_DEFINITIONS = deepFreeze([
  {
    name: "sms_capabilities",
    title: "SMS capabilities",
    description: "List configured SMS adapters, their support status, sender types, MMS/scheduling/lookup support, and default senders.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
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
    annotations: READ_ONLY,
  },
  {
    name: "sms_validate",
    title: "Validate SMS message",
    description: "Run local preflight validation (E.164, sender, capabilities, and segment estimate) without contacting any provider.",
    inputSchema: { type: "object", properties: MESSAGE_PROPERTIES, required: ["to", "body"], additionalProperties: false },
    annotations: READ_ONLY,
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
    annotations: { ...READ_ONLY, openWorldHint: true },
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
  sms_capabilities: new Set<string>(),
  sms_estimate_segments: new Set(["body"]),
  sms_validate: new Set(Object.keys(MESSAGE_PROPERTIES)),
  sms_get_message: new Set(["providerId", "adapter"]),
  sms_send: new Set([...Object.keys(MESSAGE_PROPERTIES), "confirmSend"]),
};

function isToolName(value: unknown): value is ToolName {
  return typeof value === "string" && Object.hasOwn(TOOL_ALLOWED_KEYS, value);
}

/** Builds a JSON-RPC 2.0 error object. */
export function jsonRpcError(id: JsonRpcId | null, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function internalError(id: JsonRpcId | null): Record<string, unknown> {
  return jsonRpcError(id, JSON_RPC_ERROR_CODES.internalError, "Internal error");
}

/** True when `value` is a valid JSON-RPC 2.0 request ID (string or safe integer). */
export function isRequestId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value));
}

/** Canonical map key for a request ID; `1` and `"1"` stay distinct. */
export function requestKey(id: JsonRpcId): string {
  return JSON.stringify(id);
}

/** Uses `reply` when a custom server returned a JSON-RPC object, otherwise a -32603 error for `id`. */
export function replyOrInternalError(reply: unknown, id: JsonRpcId): Record<string, unknown> {
  return isRecord(reply) ? reply : internalError(id);
}

/**
 * Serializes a JSON-RPC reply (or batch of replies). A reply that cannot be
 * serialized, such as one containing a BigInt, becomes `-32603 Internal error`
 * without affecting its batch siblings.
 */
export function encodeJsonRpcReply(reply: unknown, fallbackId?: JsonRpcId | null): string {
  if (Array.isArray(reply)) {
    return `[${reply.map((item) => encodeJsonRpcReply(item)).join(",")}]`;
  }
  try {
    const encoded = JSON.stringify(reply);
    if (typeof encoded === "string") {
      return encoded;
    }
  } catch {
    // Fall through to -32603.
  }
  const replyId = isRecord(reply) ? reply["id"] : undefined;
  return JSON.stringify(internalError(fallbackId ?? (isRequestId(replyId) ? replyId : null)));
}

/** Validates an integer transport option at server or transport creation time. */
export function requireIntegerOption(input: {
  readonly value: number | undefined;
  readonly fallback: number;
  readonly min: number;
  readonly max?: number;
  readonly name: string;
}): number {
  const value = input.value === undefined ? input.fallback : input.value;
  const max = input.max ?? Number.MAX_SAFE_INTEGER;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < input.min || value > max) {
    const range = input.max === undefined ? `of at least ${input.min}` : `from ${input.min} to ${input.max}`;
    throw new ConfigurationError(`${input.name} must be a safe integer ${range}.`);
  }
  return value;
}

/** Validates a bounded batch concurrency option in the range 1..100 (default 16). */
export function requireBatchConcurrency(value: number | undefined): number {
  return requireIntegerOption({ value, fallback: 16, min: 1, max: 100, name: "maxBatchConcurrency" });
}

function ownProperty(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function isJsonRpcErrorObject(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    Number.isSafeInteger(ownProperty(value, "code")) &&
    typeof ownProperty(value, "message") === "string"
  );
}

const INVALID_REQUEST = { kind: "invalid", id: null, code: JSON_RPC_ERROR_CODES.invalidRequest, message: "Invalid Request" } as const;

/** Classifies one JSON-RPC 2.0 envelope using own properties only. */
export function classifyJsonRpcEnvelope(raw: unknown): JsonRpcEnvelope {
  if (!isPlainObject(raw) || ownProperty(raw, "jsonrpc") !== "2.0") {
    return INVALID_REQUEST;
  }
  const hasId = Object.hasOwn(raw, "id");
  const id = raw["id"];
  const replyId = isRequestId(id) ? id : null;

  if (!Object.hasOwn(raw, "method")) {
    const hasResult = Object.hasOwn(raw, "result");
    const hasError = Object.hasOwn(raw, "error");
    const validId = hasId && (isRequestId(id) || id === null);
    if (validId && hasResult !== hasError && (hasResult || isJsonRpcErrorObject(raw["error"]))) {
      return { kind: "response" };
    }
    return { ...INVALID_REQUEST, id: replyId };
  }

  const method = raw["method"];
  if (typeof method !== "string" || method.length === 0) {
    return { ...INVALID_REQUEST, id: replyId };
  }
  const params = ownProperty(raw, "params") ?? {};
  if (!isPlainObject(params)) {
    // JSON-RPC 2.0 §4.1 forbids replying to a notification, even with malformed params.
    return hasId
      ? { kind: "invalid", id: replyId, code: JSON_RPC_ERROR_CODES.invalidParams, message: "params must be an object" }
      : { kind: "ignored" };
  }
  if (!hasId) {
    return { kind: "notification", method, params };
  }
  return isRequestId(id) ? { kind: "request", id, method, params } : INVALID_REQUEST;
}

/** One slot of a planned JSON-RPC batch, in input order. */
export type JsonRpcBatchSlot =
  | { readonly kind: "reply"; readonly reply: Record<string, unknown> }
  | { readonly kind: "skip" }
  | { readonly kind: "notification"; readonly message: unknown }
  | {
      readonly kind: "request";
      readonly message: unknown;
      readonly id: JsonRpcId;
      readonly method: string;
      readonly params: Record<string, unknown>;
    };

type ExecutableSlot = Extract<JsonRpcBatchSlot, { readonly kind: "notification" | "request" }>;

/**
 * Plans a non-empty JSON-RPC batch shared by every transport: rejects nested
 * arrays, answers invalid items in place, answers duplicate IDs (within the
 * batch or already active per `isActive`) with a `null` ID so replies stay
 * unambiguous, and drops requests cancelled by a `notifications/cancelled`
 * item in the same batch. Returns those cancelled keys so stateful transports
 * can also abort matching in-flight requests.
 */
export function planJsonRpcBatch(
  batch: readonly unknown[],
  isActive: (key: string) => boolean = () => false,
): { readonly slots: readonly JsonRpcBatchSlot[]; readonly cancelledKeys: ReadonlySet<string> } {
  const envelopes = batch.map((item) => (Array.isArray(item) ? INVALID_REQUEST : classifyJsonRpcEnvelope(item)));
  const cancelledKeys = new Set<string>();
  for (const envelope of envelopes) {
    if (envelope.kind === "notification" && envelope.method === "notifications/cancelled") {
      const requestId = ownProperty(envelope.params, "requestId");
      if (isRequestId(requestId)) {
        cancelledKeys.add(requestKey(requestId));
      }
    }
  }

  const seen = new Set<string>();
  const claim = (id: JsonRpcId): boolean => {
    const key = requestKey(id);
    if (seen.has(key) || isActive(key)) {
      return false;
    }
    seen.add(key);
    return true;
  };

  const slots = envelopes.map((envelope, index): JsonRpcBatchSlot => {
    switch (envelope.kind) {
      case "notification":
        return { kind: "notification", message: batch[index] };
      case "response":
      case "ignored":
        return { kind: "skip" };
      case "invalid": {
        const id = envelope.id !== null && claim(envelope.id) ? envelope.id : null;
        return { kind: "reply", reply: jsonRpcError(id, envelope.code, envelope.message) };
      }
      case "request":
        if (!claim(envelope.id)) {
          return { kind: "reply", reply: jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Duplicate request id") };
        }
        return cancelledKeys.has(requestKey(envelope.id))
          ? { kind: "skip" }
          : { kind: "request", message: batch[index], id: envelope.id, method: envelope.method, params: envelope.params };
      default: {
        const _exhaustive: never = envelope;
        return _exhaustive;
      }
    }
  });
  return { slots, cancelledKeys };
}

/**
 * Runs planned batch slots with at most `concurrency` in flight and returns the
 * replies in input order. Stops starting new slots once `signal` aborts. A
 * throwing `run` becomes `-32603` for requests and is ignored for notifications.
 */
export async function runJsonRpcBatch(
  slots: readonly JsonRpcBatchSlot[],
  options: { readonly concurrency: number; readonly signal?: AbortSignal | undefined },
  run: (slot: ExecutableSlot) => Promise<Record<string, unknown> | undefined>,
): Promise<Record<string, unknown>[]> {
  const replies = slots.map((slot) => (slot.kind === "reply" ? slot.reply : undefined));
  const work: Array<{ readonly index: number; readonly slot: ExecutableSlot }> = [];
  slots.forEach((slot, index) => {
    if (slot.kind === "request" || slot.kind === "notification") {
      work.push({ index, slot });
    }
  });
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let task = work[next]; task !== undefined && options.signal?.aborted !== true; task = work[next]) {
      next += 1;
      try {
        replies[task.index] = await run(task.slot);
      } catch {
        replies[task.index] = task.slot.kind === "request" ? internalError(task.slot.id) : undefined;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency, work.length) }, worker));
  return replies.filter((reply): reply is Record<string, unknown> => reply !== undefined);
}

const STRICT_ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** Parses a timezone-qualified ISO-8601 timestamp with calendar bounds; returns an invalid Date otherwise. */
function parseIsoDate(value: string): Date {
  const match = STRICT_ISO_TIMESTAMP.exec(value);
  if (match === null) {
    return new Date(Number.NaN);
  }
  const [year, month, day, hour, minute, second, offsetHour = 0, offsetMinute = 0] = match.slice(1).map(Number);
  const calendar = new Date(Date.UTC(year ?? 0, (month ?? 0) - 1, day));
  const valid =
    calendar.getUTCFullYear() === year &&
    calendar.getUTCMonth() === (month ?? 0) - 1 &&
    calendar.getUTCDate() === day &&
    (hour ?? 0) <= 23 &&
    (minute ?? 0) <= 59 &&
    (second ?? 0) <= 59 &&
    offsetHour <= 23 &&
    offsetMinute <= 59;
  return valid ? new Date(value) : new Date(Number.NaN);
}

function serializeMcpError(error: unknown): unknown {
  return isSmsError(error)
    ? error.toJSON()
    : { code: "internal_error", message: "The SMS operation failed unexpectedly.", retrySafe: false };
}

type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string };

const SENDER_KEYS = ["senderId", "shortCode", "messagingService"] as const;

function parseSenderArg(value: unknown): Parsed<SmsFrom> {
  if (typeof value === "string") {
    return { ok: true, value: value as SmsFrom };
  }
  if (!isPlainObject(value)) {
    return { ok: false, message: "sender must be a string or plain sender object" };
  }
  const keys = Object.keys(value);
  const key = SENDER_KEYS.find((candidate) => candidate === keys[0]);
  if (keys.length !== 1 || key === undefined) {
    return { ok: false, message: "sender object must have exactly one of senderId, shortCode, or messagingService" };
  }
  const raw = value[key];
  if (typeof raw !== "string") {
    return { ok: false, message: `sender.${key} must be a string` };
  }
  switch (key) {
    case "senderId":
      return { ok: true, value: { senderId: raw } };
    case "shortCode":
      return { ok: true, value: { shortCode: raw } };
    case "messagingService":
      return { ok: true, value: { messagingService: raw } };
    default: {
      const _exhaustive: never = key;
      return _exhaustive;
    }
  }
}

function parseFromByAdapter(value: unknown): Parsed<Readonly<Record<string, SmsFrom>>> {
  if (!isPlainObject(value)) {
    return { ok: false, message: "fromByAdapter must be a plain object" };
  }
  // Null prototype keeps an adapter literally named "__proto__" as an own key.
  const entries: Record<string, SmsFrom> = Object.create(null);
  for (const key of Object.keys(value)) {
    const parsed = parseSenderArg(value[key]);
    if (!parsed.ok) {
      return { ok: false, message: `fromByAdapter.${key}: ${parsed.message}` };
    }
    entries[key] = parsed.value;
  }
  return { ok: true, value: entries };
}

function parseOptionalString(value: unknown, name: string): Parsed<string | undefined> {
  return value === undefined || typeof value === "string"
    ? { ok: true, value }
    : { ok: false, message: `${name} must be a string` };
}

function parseMessageArgs(args: Record<string, unknown>): Parsed<SmsSendInput> {
  const { to, body, from, fromByAdapter, idempotencyKey, mediaUrls, sendAt, validityPeriodSec, webhookUrl } = args;
  if (typeof to !== "string") return { ok: false, message: "to must be a string" };
  if (typeof body !== "string") return { ok: false, message: "body must be a string" };

  const parsedFrom = from === undefined ? undefined : parseSenderArg(from);
  if (parsedFrom?.ok === false) return parsedFrom;
  const parsedMap = fromByAdapter === undefined ? undefined : parseFromByAdapter(fromByAdapter);
  if (parsedMap?.ok === false) return parsedMap;
  const key = parseOptionalString(idempotencyKey, "idempotencyKey");
  if (!key.ok) return key;
  const hook = parseOptionalString(webhookUrl, "webhookUrl");
  if (!hook.ok) return hook;
  if (sendAt !== undefined && typeof sendAt !== "string") {
    return { ok: false, message: "sendAt must be an ISO-8601 string" };
  }
  if (
    mediaUrls !== undefined &&
    (!Array.isArray(mediaUrls) || !mediaUrls.every((entry): entry is string => typeof entry === "string"))
  ) {
    return { ok: false, message: "mediaUrls must be an array of strings" };
  }
  if (
    validityPeriodSec !== undefined &&
    (typeof validityPeriodSec !== "number" || !Number.isSafeInteger(validityPeriodSec) || validityPeriodSec < 1)
  ) {
    return { ok: false, message: `validityPeriodSec must be an integer between 1 and ${VALIDITY_PERIOD_SEC_MAX}` };
  }

  return {
    ok: true,
    value: {
      to: to as SmsSendInput["to"],
      body,
      ...(parsedFrom === undefined ? {} : { from: parsedFrom.value }),
      ...(parsedMap === undefined ? {} : { fromByAdapter: parsedMap.value }),
      ...(key.value === undefined ? {} : { idempotencyKey: key.value }),
      ...(mediaUrls === undefined ? {} : { mediaUrls: [...mediaUrls] }),
      ...(sendAt === undefined ? {} : { sendAt: parseIsoDate(sendAt) }),
      ...(validityPeriodSec === undefined ? {} : { validityPeriodSec }),
      ...(hook.value === undefined ? {} : { webhookUrl: hook.value }),
    },
  };
}

type ToolOutcome =
  | { readonly kind: "ok"; readonly outcome: Record<string, unknown> }
  | { readonly kind: "invalid_params"; readonly message: string };

type MethodReply = { readonly result: unknown } | { readonly code: number; readonly message: string };

function validateServerOptions(client: unknown, options: unknown): asserts options is SmsMcpServerOptions {
  if (
    !isRecord(client) ||
    typeof client["send"] !== "function" ||
    typeof client["validate"] !== "function" ||
    typeof client["getMessage"] !== "function" ||
    typeof client["capabilities"] !== "function"
  ) {
    throw new ConfigurationError("createSmsMcpServer requires a valid SmsClient.");
  }
  if (!isRecord(options)) {
    throw new ConfigurationError("createSmsMcpServer options must be an object.");
  }
  const { name, version, instructions, allowLiveSend } = options;
  if (name !== undefined && (typeof name !== "string" || name.length === 0)) {
    throw new ConfigurationError("MCP server name must be a non-empty string.");
  }
  if (version !== undefined && (typeof version !== "string" || version.length === 0)) {
    throw new ConfigurationError("MCP server version must be a non-empty string.");
  }
  if (instructions !== undefined && typeof instructions !== "string") {
    throw new ConfigurationError("MCP server instructions must be a string.");
  }
  if (allowLiveSend !== undefined && typeof allowLiveSend !== "boolean") {
    throw new ConfigurationError("MCP server allowLiveSend must be a boolean.");
  }
}

/**
 * Creates a zero-dependency MCP server over an {@link SmsClient}.
 *
 * Implements the MCP lifecycle (`initialize`, `ping`, `tools/list`, `tools/call`).
 * Live sending is disabled by default (`allowLiveSend: false`): even with
 * `confirmSend: true`, `sms_send` returns a dry-run validation preview until
 * `allowLiveSend: true` is opted into.
 */
export function createSmsMcpServer(client: SmsMcpClient, options: SmsMcpServerOptions = {}): SmsMcpServer {
  validateServerOptions(client, options);
  const serverInfo = { name: options.name ?? "sms-sdk", version: options.version ?? SDK_VERSION };
  const instructions = options.instructions ?? DEFAULT_INSTRUCTIONS;
  const allowLiveSend = options.allowLiveSend ?? false;
  const maxBatchConcurrency = requireBatchConcurrency(options.maxBatchConcurrency);

  async function callTool(name: ToolName, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolOutcome> {
    const unknownKey = Object.keys(args).find((key) => !TOOL_ALLOWED_KEYS[name].has(key));
    if (unknownKey !== undefined) {
      return { kind: "invalid_params", message: `Unknown argument "${unknownKey}" for tool "${name}"` };
    }
    const ok = (outcome: Record<string, unknown>): ToolOutcome => ({ kind: "ok", outcome });

    switch (name) {
      case "sms_capabilities":
        return ok({ ok: true, adapters: client.capabilities() });

      case "sms_estimate_segments":
        return typeof args["body"] === "string"
          ? ok({ ok: true, estimate: estimateSegments(args["body"]) })
          : { kind: "invalid_params", message: "body must be a string" };

      case "sms_validate": {
        const parsed = parseMessageArgs(args);
        return parsed.ok ? ok({ ok: true, validation: client.validate(parsed.value) }) : { kind: "invalid_params", message: parsed.message };
      }

      case "sms_get_message": {
        const { providerId, adapter } = args;
        if (typeof providerId !== "string" || providerId.length === 0) {
          return { kind: "invalid_params", message: "providerId must be a non-empty string" };
        }
        if (adapter !== undefined && typeof adapter !== "string") {
          return { kind: "invalid_params", message: "adapter must be a string" };
        }
        try {
          const status = await client.getMessage(providerId, {
            ...(adapter === undefined ? {} : { adapter }),
            ...(signal === undefined ? {} : { signal }),
          });
          return ok(status === undefined ? { ok: true, found: false } : { ok: true, found: true, status });
        } catch (error) {
          return ok({ ok: false, error: serializeMcpError(error) });
        }
      }

      case "sms_send": {
        const confirmSend = args["confirmSend"];
        if (confirmSend !== undefined && typeof confirmSend !== "boolean") {
          return { kind: "invalid_params", message: "confirmSend must be a boolean" };
        }
        const parsed = parseMessageArgs(args);
        if (!parsed.ok) {
          return { kind: "invalid_params", message: parsed.message };
        }
        const validation = client.validate(parsed.value);
        if (!validation.supported) {
          return ok({ ok: false, dryRun: true, liveSendEnabled: allowLiveSend, validation });
        }
        if (confirmSend !== true || !allowLiveSend) {
          return ok({
            ok: true,
            dryRun: true,
            liveSendEnabled: allowLiveSend,
            validation,
            message: allowLiveSend
              ? "Dry-run preview only. Call sms_send again with confirmSend: true to send this billable message."
              : "Dry-run preview only. Live sending is disabled on this MCP server (allowLiveSend: false).",
          });
        }
        try {
          const result = await client.send(parsed.value, signal === undefined ? undefined : { signal });
          return ok({ ok: true, dryRun: false, result });
        } catch (error) {
          return ok({ ok: false, dryRun: false, error: serializeMcpError(error) });
        }
      }

      default: {
        const _exhaustive: never = name;
        return _exhaustive;
      }
    }
  }

  async function handleMethod(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<MethodReply> {
    switch (method) {
      case "initialize": {
        const requested = params["protocolVersion"];
        const protocolVersion =
          typeof requested === "string" && isSupportedMcpProtocolVersion(requested)
            ? requested
            : SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
        return { result: { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo, instructions } };
      }
      case "ping":
        return { result: {} };
      case "tools/list":
        return { result: { tools: TOOL_DEFINITIONS } };
      case "tools/call": {
        const name = ownProperty(params, "name");
        const rawArgs = ownProperty(params, "arguments") ?? {};
        if (!isToolName(name)) {
          return { code: JSON_RPC_ERROR_CODES.invalidParams, message: "Unknown tool" };
        }
        if (!isPlainObject(rawArgs)) {
          return { code: JSON_RPC_ERROR_CODES.invalidParams, message: "arguments must be a plain object" };
        }
        // Copy own keys onto a fresh object so a "__proto__" argument stays data.
        const args: Record<string, unknown> = Object.create(null);
        for (const key of Object.keys(rawArgs)) {
          args[key] = rawArgs[key];
        }
        const call = await callTool(name, args, signal);
        if (call.kind === "invalid_params") {
          return { code: JSON_RPC_ERROR_CODES.invalidParams, message: call.message };
        }
        return {
          result: {
            content: [{ type: "text", text: JSON.stringify(call.outcome) }],
            structuredContent: call.outcome,
            isError: call.outcome["ok"] !== true,
          },
        };
      }
      default:
        return { code: JSON_RPC_ERROR_CODES.methodNotFound, message: "Method not found" };
    }
  }

  async function answer(
    request: { readonly id: JsonRpcId; readonly method: string; readonly params: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    try {
      const reply = await handleMethod(request.method, request.params, signal);
      return "result" in reply
        ? { jsonrpc: "2.0", id: request.id, result: reply.result }
        : jsonRpcError(request.id, reply.code, reply.message);
    } catch {
      return internalError(request.id);
    }
  }

  return {
    async handle(message, context = {}) {
      if (Array.isArray(message)) {
        if (message.length === 0) {
          return jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Invalid Request");
        }
        const { slots } = planJsonRpcBatch(message);
        const replies = await runJsonRpcBatch(
          slots,
          { concurrency: maxBatchConcurrency, signal: context.signal },
          async (slot) => (slot.kind === "request" ? answer(slot, context.signal) : undefined),
        );
        return replies.length === 0 ? undefined : replies;
      }
      const envelope = classifyJsonRpcEnvelope(message);
      switch (envelope.kind) {
        case "request":
          return answer(envelope, context.signal);
        case "invalid":
          return jsonRpcError(envelope.id, envelope.code, envelope.message);
        case "notification":
        case "response":
        case "ignored":
          return undefined;
        default: {
          const _exhaustive: never = envelope;
          return _exhaustive;
        }
      }
    },
  };
}

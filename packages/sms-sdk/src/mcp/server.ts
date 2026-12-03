import type { SmsFrom } from "../core/adapters.js";
import { estimateSegments } from "../core/encoding.js";
import { ConfigurationError, isSmsError } from "../core/errors.js";
import { isRecord } from "../core/http.js";
import type { SmsClient, SmsSendInput } from "../core/types.js";

/** Supported MCP protocol versions, newest first. */
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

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

/** Per-message transport context passed to {@link SmsMcpServer.handle}. */
export type SmsMcpRequestContext = {
  readonly signal?: AbortSignal;
};

/** Options for {@link createSmsMcpServer}. */
export type SmsMcpServerOptions = {
  /** Reported as `serverInfo.name`. Default `"sms-sdk"`. */
  readonly name?: string;
  /** Reported as `serverInfo.version`. Default `"0.2.0"`. */
  readonly version?: string;
  /** Optional guidance sent to MCP clients during `initialize`. */
  readonly instructions?: string;
  /**
   * Enables live sending through the `sms_send` tool when `confirmSend: true`
   * is passed. Default `false` (dry-run validation preview only).
   */
  readonly allowLiveSend?: boolean;
};

/** A zero-dependency Model Context Protocol server over an {@link SmsClient}. */
export interface SmsMcpServer {
  /**
   * Handles one parsed JSON-RPC 2.0 message or batch. Returns the response, or
   * `undefined` when no reply is needed (notifications and client responses).
   */
  handle(message: unknown, context?: SmsMcpRequestContext): Promise<SmsMcpResponse | undefined>;
}

const DEFAULT_INSTRUCTIONS =
  "SMS SDK tools. Call sms_capabilities first to inspect configured providers and limits. " +
  "Use sms_validate and sms_estimate_segments for free local checks. " +
  "sms_send returns a dry-run preview until called with confirmSend: true on a server with allowLiveSend enabled; " +
  "always set a deterministic idempotencyKey per logical message, and never resend automatically after HandoffUnknownError (retrySafe: false).";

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
    description: "Optional ISO-8601 timestamp for provider-side scheduled sending.",
  },
  validityPeriodSec: {
    type: "integer",
    minimum: 1,
    description: "Optional delivery validity window in seconds.",
  },
  webhookUrl: {
    type: "string",
    description: "Optional per-message status webhook URL.",
  },
};

const TOOL_DEFINITIONS = [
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
] as const;

const TOOL_NAMES = new Set<string>(TOOL_DEFINITIONS.map((tool) => tool.name));

/** Builds a JSON-RPC 2.0 error object. */
export function jsonRpcError(id: JsonRpcId | null, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** Validates an integer transport option at server or transport creation time. */
export function requireIntegerOption(input: {
  readonly value: number | undefined;
  readonly fallback: number;
  readonly min: number;
  readonly name: string;
}): number {
  const value = input.value ?? input.fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < input.min) {
    throw new ConfigurationError(`${input.name} must be a safe integer of at least ${input.min}.`);
  }
  return value;
}

function isRequestId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value));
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

function buildSendInputFromArgs(args: Record<string, unknown>): SmsSendInput {
  const sendAtRaw = args["sendAt"];
  const sendAt =
    sendAtRaw === undefined
      ? undefined
      : typeof sendAtRaw === "string"
        ? new Date(sendAtRaw)
        : (sendAtRaw as Date);
  return {
    to: args["to"] as SmsSendInput["to"],
    body: args["body"] as string,
    ...(args["from"] === undefined ? {} : { from: args["from"] as SmsFrom }),
    ...(args["fromByAdapter"] === undefined
      ? {}
      : { fromByAdapter: args["fromByAdapter"] as Readonly<Record<string, SmsFrom>> }),
    ...(args["idempotencyKey"] === undefined ? {} : { idempotencyKey: args["idempotencyKey"] as string }),
    ...(args["mediaUrls"] === undefined ? {} : { mediaUrls: args["mediaUrls"] as readonly string[] }),
    ...(sendAt === undefined ? {} : { sendAt }),
    ...(args["validityPeriodSec"] === undefined
      ? {}
      : { validityPeriodSec: args["validityPeriodSec"] as number }),
    ...(args["webhookUrl"] === undefined ? {} : { webhookUrl: args["webhookUrl"] as string }),
  };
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
  client: SmsClient,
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
  const serverVersion = options.version ?? "0.2.0";
  const instructions = options.instructions ?? DEFAULT_INSTRUCTIONS;
  const allowLiveSend = options.allowLiveSend ?? false;

  async function callTool(
    name: string,
    args: Record<string, unknown>,
    context: SmsMcpRequestContext,
  ): Promise<Record<string, unknown>> {
    switch (name) {
      case "sms_capabilities":
        return { ok: true, adapters: client.capabilities() };

      case "sms_estimate_segments": {
        const body = args["body"];
        if (typeof body !== "string") {
          return {
            ok: false,
            error: { code: "invalid_message", message: "body must be a string.", retrySafe: true },
          };
        }
        return { ok: true, estimate: estimateSegments(body) };
      }

      case "sms_validate": {
        const input = buildSendInputFromArgs(args);
        return { ok: true, validation: client.validate(input) };
      }

      case "sms_get_message": {
        const providerId = args["providerId"];
        const adapter = args["adapter"];
        if (typeof providerId !== "string" || providerId.length === 0) {
          return {
            ok: false,
            error: { code: "configuration", message: "providerId must be a non-empty string.", retrySafe: false },
          };
        }
        if (adapter !== undefined && typeof adapter !== "string") {
          return {
            ok: false,
            error: { code: "configuration", message: "adapter must be a string.", retrySafe: false },
          };
        }
        try {
          const status = await client.getMessage(providerId, {
            ...(adapter === undefined ? {} : { adapter }),
            ...(context.signal === undefined ? {} : { signal: context.signal }),
          });
          return status === undefined ? { ok: true, found: false } : { ok: true, found: true, status };
        } catch (error) {
          return { ok: false, error: serializeMcpError(error) };
        }
      }

      case "sms_send": {
        const input = buildSendInputFromArgs(args);
        const validation = client.validate(input);
        const confirmSend = args["confirmSend"];
        if (confirmSend !== undefined && typeof confirmSend !== "boolean") {
          return {
            ok: false,
            dryRun: true,
            liveSendEnabled: allowLiveSend,
            error: { code: "invalid_message", message: "confirmSend must be a boolean.", retrySafe: true },
          };
        }
        if (!validation.supported || validation.issues.length > 0) {
          return {
            ok: false,
            dryRun: true,
            liveSendEnabled: allowLiveSend,
            validation,
          };
        }
        if (confirmSend !== true || !allowLiveSend) {
          return {
            ok: true,
            dryRun: true,
            liveSendEnabled: allowLiveSend,
            validation,
            message: allowLiveSend
              ? "Dry-run preview only. Call sms_send again with confirmSend: true to send this billable message."
              : "Dry-run preview only. Live sending is disabled on this MCP server (allowLiveSend: false).",
          };
        }
        try {
          const result = await client.send(
            input,
            context.signal === undefined ? undefined : { signal: context.signal },
          );
          return { ok: true, dryRun: false, result };
        } catch (error) {
          return { ok: false, dryRun: false, error: serializeMcpError(error) };
        }
      }

      default:
        return {
          ok: false,
          error: { code: "unknown_tool", message: "Unknown tool.", retrySafe: false },
        };
    }
  }

  async function handleRequest(
    method: string,
    params: Record<string, unknown>,
    context: SmsMcpRequestContext,
  ): Promise<{ readonly result: Record<string, unknown> } | { readonly code: number; readonly message: string }> {
    switch (method) {
      case "initialize": {
        const requested = params["protocolVersion"];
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
        const name = params["name"];
        const args = params["arguments"];
        if (typeof name !== "string" || !TOOL_NAMES.has(name)) {
          return { code: JSON_RPC_ERROR_CODES.invalidParams, message: "Unknown tool" };
        }
        if (args !== undefined && !isRecord(args)) {
          return { code: JSON_RPC_ERROR_CODES.invalidParams, message: "arguments must be an object" };
        }
        const outcome = await callTool(name, args ?? {}, context);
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
    if (!isRecord(message) || message["jsonrpc"] !== "2.0") {
      return jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Invalid Request");
    }
    const id = message["id"];
    const method = message["method"];

    // Client responses to server-initiated requests; this server sends none.
    if (method === undefined && id !== undefined) {
      return undefined;
    }
    if (typeof method !== "string") {
      return jsonRpcError(isRequestId(id) ? id : null, JSON_RPC_ERROR_CODES.invalidRequest, "Invalid Request");
    }
    // Notifications never receive a response.
    if (id === undefined) {
      return undefined;
    }
    if (!isRequestId(id)) {
      return jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Invalid Request");
    }
    const params = message["params"];
    if (params !== undefined && !isRecord(params)) {
      return jsonRpcError(id, JSON_RPC_ERROR_CODES.invalidParams, "params must be an object");
    }

    try {
      const reply = await handleRequest(method, params ?? {}, context);
      return "result" in reply
        ? { jsonrpc: "2.0", id, result: reply.result }
        : jsonRpcError(id, reply.code, reply.message);
    } catch {
      return jsonRpcError(id, JSON_RPC_ERROR_CODES.internalError, "Internal error");
    }
  }

  return {
    async handle(message, context = {}) {
      if (!Array.isArray(message)) {
        return handleSingle(message, context);
      }
      if (message.length === 0) {
        return jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Invalid Request");
      }
      const responses = await Promise.all(
        message.map((item) =>
          Array.isArray(item)
            ? jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Invalid Request")
            : handleSingle(item, context),
        ),
      );
      const answered = responses.filter((entry): entry is Record<string, unknown> => entry !== undefined);
      return answered.length === 0 ? undefined : answered;
    },
  };
}

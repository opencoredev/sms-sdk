import { ConfigurationError } from "../core/errors.js";
import { InvalidUtf8Error, isRecord, readBoundedText, RequestAbortedError } from "../core/http.js";
import {
  BATCHLESS_PROTOCOL_VERSION,
  classifyJsonRpcEnvelope,
  encodeJsonRpcReply,
  isSupportedMcpProtocolVersion,
  JSON_RPC_ERROR_CODES,
  jsonRpcError,
  planJsonRpcBatch,
  replyOrInternalError,
  requireBatchConcurrency,
  requireIntegerOption,
  runJsonRpcBatch,
  type JsonRpcId,
  type SmsMcpServer,
} from "./server.js";

/** Options for {@link createSmsMcpHttpHandler}. */
export type SmsMcpHttpOptions = {
  /**
   * Authenticates the HTTP caller before the request body is read. Return
   * `false` to answer 401. Required so an SMS-capable endpoint is never exposed
   * unauthenticated by accident.
   */
  readonly authorize: (request: Request) => boolean | Promise<boolean>;
  /**
   * Browser origins allowed to call the endpoint. Requests carrying any other
   * `Origin` header are rejected with 403 to block DNS rebinding. Default none.
   */
  readonly allowedOrigins?: readonly string[];
  /** Largest accepted request body in bytes. Default 1 MiB. */
  readonly maxBodyBytes?: number;
  /**
   * Maximum legacy JSON-RPC batch items handled concurrently, from 1 to 100.
   * Default 16. Batch replies always preserve input order.
   */
  readonly maxBatchConcurrency?: number;
};

type ResponseFormat = "json" | "sse";

function errorResponse(status: number, code: number, message: string): Response {
  return new Response(encodeJsonRpcReply(jsonRpcError(null, code, message)), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function replyResponse(format: ResponseFormat, reply: unknown, fallbackId: JsonRpcId | null): Response {
  if (format === "json") {
    return new Response(encodeJsonRpcReply(reply, fallbackId), {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
    });
  }
  const messages = Array.isArray(reply) ? reply : [reply];
  const events = messages.map(
    (message) => `event: message\ndata: ${encodeJsonRpcReply(message, Array.isArray(reply) ? undefined : fallbackId)}\n\n`,
  );
  return new Response(events.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
  });
}

function mediaTypeEssence(header: string | null): string {
  return (header ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

/** Picks JSON or SSE from an `Accept` header by q-value, with the most specific matching range winning. */
function negotiateAccept(header: string | null): ResponseFormat | undefined {
  if (header === null || header.trim() === "") {
    return "json";
  }
  const ranges = header.split(",").flatMap((part) => {
    const [essence = "", ...params] = part.split(";");
    const [type, subtype] = essence.trim().toLowerCase().split("/");
    if (!type || !subtype) {
      return [];
    }
    const qParam = params.map((param) => param.trim().toLowerCase()).find((param) => param.startsWith("q="));
    const q = qParam === undefined ? 1 : Number(qParam.slice(2));
    return Number.isFinite(q) && q >= 0 && q <= 1 ? [{ type, subtype, q }] : [];
  });
  const quality = (type: string, subtype: string): number => {
    let best = { specificity: 0, q: 0 };
    for (const range of ranges) {
      const specificity =
        range.type === type && range.subtype === subtype ? 3
        : range.type === type && range.subtype === "*" ? 2
        : range.type === "*" && range.subtype === "*" ? 1
        : 0;
      if (specificity > best.specificity || (specificity === best.specificity && specificity > 0 && range.q > best.q)) {
        best = { specificity, q: range.q };
      }
    }
    return best.q;
  };
  const jsonQ = quality("application", "json");
  const sseQ = quality("text", "event-stream");
  if (jsonQ === 0 && sseQ === 0) {
    return undefined;
  }
  return sseQ > jsonQ ? "sse" : "json";
}

/** Settles with `work`, or rejects with {@link RequestAbortedError} as soon as `signal` aborts. */
function raceAbort<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new RequestAbortedError());
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    work()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function validateHttpOptions(server: unknown, options: unknown): asserts options is SmsMcpHttpOptions {
  if (!isRecord(server) || typeof server["handle"] !== "function") {
    throw new ConfigurationError("createSmsMcpHttpHandler requires a valid SmsMcpServer.");
  }
  if (!isRecord(options) || typeof options["authorize"] !== "function") {
    throw new ConfigurationError("createSmsMcpHttpHandler requires an authorize function.");
  }
  const origins = options["allowedOrigins"];
  if (origins !== undefined && (!Array.isArray(origins) || !origins.every((origin) => typeof origin === "string"))) {
    throw new ConfigurationError("allowedOrigins must be an array of strings.");
  }
}

/**
 * Creates a stateless MCP Streamable HTTP handler (`Request -> Response`) for
 * Bun, Node, Deno, Cloudflare Workers, Next.js route handlers, and Hono.
 */
export function createSmsMcpHttpHandler(
  server: SmsMcpServer,
  options: SmsMcpHttpOptions,
): (request: Request) => Promise<Response> {
  validateHttpOptions(server, options);
  const maxBodyBytes = requireIntegerOption({ value: options.maxBodyBytes, fallback: 1_048_576, min: 1, name: "maxBodyBytes" });
  const maxBatchConcurrency = requireBatchConcurrency(options.maxBatchConcurrency);
  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  const { invalidRequest, parseError, internalError } = JSON_RPC_ERROR_CODES;

  async function dispatch(request: Request): Promise<Response> {
    const { signal } = request;
    let authorized: unknown;
    try {
      authorized = await options.authorize(request);
    } catch {
      return errorResponse(500, internalError, "Authorization failed");
    }
    if (authorized !== true) {
      return errorResponse(401, invalidRequest, "Unauthorized");
    }

    const version = request.headers.get("mcp-protocol-version");
    if (version !== null && !isSupportedMcpProtocolVersion(version)) {
      return errorResponse(400, invalidRequest, "Unsupported MCP protocol version");
    }
    if (mediaTypeEssence(request.headers.get("content-type")) !== "application/json") {
      return errorResponse(415, invalidRequest, "Content-Type must be application/json");
    }
    const format = negotiateAccept(request.headers.get("accept"));
    if (format === undefined) {
      return errorResponse(406, invalidRequest, "Accept must allow application/json or text/event-stream");
    }

    let text: string | undefined;
    try {
      if (request.bodyUsed) {
        return errorResponse(400, invalidRequest, "Request body could not be read");
      }
      text = await readBoundedText(request, maxBodyBytes, { fatal: true, signal });
    } catch (error) {
      if (error instanceof RequestAbortedError) {
        throw error;
      }
      return error instanceof InvalidUtf8Error
        ? errorResponse(400, parseError, "Parse error")
        : errorResponse(400, invalidRequest, "Request body could not be read");
    }
    if (text === undefined) {
      return errorResponse(413, invalidRequest, "Body too large");
    }

    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return errorResponse(400, parseError, "Parse error");
    }

    if (Array.isArray(message)) {
      if (version === BATCHLESS_PROTOCOL_VERSION) {
        return errorResponse(400, invalidRequest, `Batch requests are not supported in MCP protocol version ${version}`);
      }
      if (message.length === 0) {
        return replyResponse(format, jsonRpcError(null, invalidRequest, "Invalid Request"), null);
      }
      const { slots } = planJsonRpcBatch(message);
      const replies = await runJsonRpcBatch(slots, { concurrency: maxBatchConcurrency, signal }, async (slot) => {
        const reply = await server.handle(slot.message, { signal });
        return slot.kind === "request" ? replyOrInternalError(reply, slot.id) : undefined;
      });
      return replies.length === 0 ? new Response(null, { status: 202 }) : replyResponse(format, replies, null);
    }

    const envelope = classifyJsonRpcEnvelope(message);
    switch (envelope.kind) {
      case "invalid":
        return replyResponse(format, jsonRpcError(envelope.id, envelope.code, envelope.message), envelope.id);
      case "request": {
        let reply: Record<string, unknown>;
        try {
          reply = replyOrInternalError(await server.handle(message, { signal }), envelope.id);
        } catch {
          reply = jsonRpcError(envelope.id, internalError, "Internal error");
        }
        return replyResponse(format, reply, envelope.id);
      }
      case "notification":
        try {
          await server.handle(message, { signal });
        } catch {
          // Notifications never produce a JSON-RPC reply, even when a custom handler throws.
        }
        return new Response(null, { status: 202 });
      case "response":
      case "ignored":
        return new Response(null, { status: 202 });
      default: {
        const _exhaustive: never = envelope;
        return _exhaustive;
      }
    }
  }

  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get("origin");
    if (origin !== null && !allowedOrigins.has(origin)) {
      return errorResponse(403, invalidRequest, "Origin not allowed");
    }
    if (request.method !== "POST") {
      const response = errorResponse(405, invalidRequest, "Method not allowed");
      response.headers.set("allow", "POST");
      return response;
    }
    try {
      const response = await raceAbort(request.signal, () => dispatch(request));
      if (!request.signal.aborted) {
        return response;
      }
    } catch {
      if (!request.signal.aborted) {
        return errorResponse(500, internalError, "Internal error");
      }
    }
    // The caller went away: free the body stream and answer 499 (client closed request).
    if (!request.bodyUsed && request.body !== null) {
      request.body.cancel().catch(() => undefined);
    }
    return new Response(null, { status: 499 });
  };
}

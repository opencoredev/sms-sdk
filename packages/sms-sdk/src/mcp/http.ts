import { ConfigurationError } from "../core/errors.js";
import { InvalidUtf8Error, isRecord, readBoundedText, RequestAbortedError } from "../core/http.js";
import {
  cancelledRequestIdKey,
  classifyJsonRpcEnvelope,
  encodeJsonRpcReply,
  isSupportedMcpProtocolVersion,
  JSON_RPC_ERROR_CODES,
  jsonRpcError,
  requireBatchConcurrency,
  requireIntegerOption,
  type JsonRpcEnvelope,
  type JsonRpcId,
  type SmsMcpResponse,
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

type EncodableEntry = {
  readonly response: unknown;
  readonly fallbackId: JsonRpcId | null;
};

function jsonResponse(status: number, body: SmsMcpResponse, fallbackId: JsonRpcId | null = null): Response {
  const payload = Array.isArray(body)
    ? `[${body.map((item) => encodeJsonRpcReply(item, null)).join(",")}]`
    : encodeJsonRpcReply(body, fallbackId);
  return new Response(payload, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function jsonEntriesResponse(status: number, entries: readonly EncodableEntry[], isBatch: boolean): Response {
  const payload = isBatch
    ? `[${entries.map((entry) => encodeJsonRpcReply(entry.response, entry.fallbackId)).join(",")}]`
    : encodeJsonRpcReply(entries[0]?.response, entries[0]?.fallbackId ?? null);
  return new Response(payload, {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function sseEntriesResponse(entries: readonly EncodableEntry[]): Response {
  const events = entries
    .map((entry) => `event: message\ndata: ${encodeJsonRpcReply(entry.response, entry.fallbackId)}\n\n`)
    .join("");
  return new Response(events, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
    },
  });
}

function parseMediaTypeEssence(header: string | null): string {
  if (header === null) {
    return "";
  }
  const semi = header.indexOf(";");
  return (semi === -1 ? header : header.slice(0, semi)).trim().toLowerCase();
}

const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const RFC_QVALUE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

type MediaRange = {
  readonly type: string;
  readonly subtype: string;
  readonly params: ReadonlyMap<string, string>;
  readonly q: number;
};

type OfferedRepresentation = {
  readonly type: string;
  readonly subtype: string;
  readonly params: Readonly<Record<string, string>>;
};

const OFFERED_JSON: OfferedRepresentation = {
  type: "application",
  subtype: "json",
  params: { charset: "utf-8" },
};

const OFFERED_SSE: OfferedRepresentation = {
  type: "text",
  subtype: "event-stream",
  params: {},
};

function splitRespectingQuotes(input: string, separator: "," | ";"): string[] {
  const parts: string[] = [];
  let start = 0;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === separator) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function unquoteParamValue(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (!trimmed.startsWith('"')) {
    return HTTP_TOKEN.test(trimmed) ? trimmed : undefined;
  }
  if (trimmed.length < 2 || !trimmed.endsWith('"')) {
    return undefined;
  }
  let out = "";
  let escaped = false;
  for (let i = 1; i < trimmed.length - 1; i += 1) {
    const ch = trimmed[i];
    if (ch === undefined) break;
    if (escaped) {
      out += ch;
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === '"') {
      return undefined;
    } else {
      out += ch;
    }
  }
  return escaped ? undefined : out;
}

function parseAcceptRanges(header: string): readonly MediaRange[] {
  const ranges: MediaRange[] = [];
  for (const part of splitRespectingQuotes(header, ",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const segments = splitRespectingQuotes(trimmed, ";");
    const essence = (segments[0] ?? "").trim().toLowerCase();
    const slash = essence.indexOf("/");
    if (slash <= 0 || slash === essence.length - 1) continue;
    const type = essence.slice(0, slash).trim();
    const subtype = essence.slice(slash + 1).trim();
    if (!HTTP_TOKEN.test(type) || !HTTP_TOKEN.test(subtype)) continue;
    if (type === "*" && subtype !== "*") continue;

    const params = new Map<string, string>();
    let q = 1;
    let hasQ = false;
    let valid = true;
    for (let i = 1; i < segments.length; i += 1) {
      const param = (segments[i] ?? "").trim();
      if (param.length === 0) {
        continue;
      }
      const eq = param.indexOf("=");
      if (eq <= 0) {
        valid = false;
        break;
      }
      const key = param.slice(0, eq).trim().toLowerCase();
      if (!HTTP_TOKEN.test(key)) {
        valid = false;
        break;
      }
      const rawValue = param.slice(eq + 1).trim();
      if (key === "q") {
        if (hasQ || !RFC_QVALUE.test(rawValue)) {
          valid = false;
          break;
        }
        q = Number(rawValue);
        hasQ = true;
        // RFC 9110 §12.5.1: continue parsing remaining parameters regardless of `q` order.
        continue;
      }
      const parsedValue = unquoteParamValue(rawValue);
      if (parsedValue === undefined) {
        valid = false;
        break;
      }
      params.set(key, parsedValue);
    }
    if (!valid) continue;
    ranges.push({ type, subtype, params, q });
  }
  return ranges;
}

function paramsMatch(rangeParams: ReadonlyMap<string, string>, offeredParams: Readonly<Record<string, string>>): boolean {
  for (const [key, value] of rangeParams) {
    if (!Object.hasOwn(offeredParams, key)) {
      return false;
    }
    const offered = offeredParams[key];
    if (offered === undefined) {
      return false;
    }
    if (key === "charset") {
      if (value.toLowerCase() !== offered.toLowerCase()) {
        return false;
      }
    } else if (value !== offered) {
      return false;
    }
  }
  return true;
}

function qualityFor(ranges: readonly MediaRange[], offered: OfferedRepresentation): number {
  let bestBase = -1;
  let bestParamCount = -1;
  let bestQ = 0;
  for (const range of ranges) {
    let base = -1;
    if (range.type === offered.type && range.subtype === offered.subtype) {
      base = 3;
    } else if (range.type === offered.type && range.subtype === "*") {
      base = 2;
    } else if (range.type === "*" && range.subtype === "*") {
      base = 1;
    }
    if (base === -1 || !paramsMatch(range.params, offered.params)) {
      continue;
    }
    const paramCount = range.params.size;
    if (
      base > bestBase ||
      (base === bestBase && paramCount > bestParamCount) ||
      (base === bestBase && paramCount === bestParamCount && range.q > bestQ)
    ) {
      bestBase = base;
      bestParamCount = paramCount;
      bestQ = range.q;
    }
  }
  return bestBase === -1 ? 0 : bestQ;
}

function negotiateAccept(header: string | null): "json" | "sse" | "not_acceptable" {
  if (header === null || header.trim().length === 0) {
    return "json";
  }
  const ranges = parseAcceptRanges(header);
  if (ranges.length === 0) {
    return "not_acceptable";
  }
  const jsonQ = qualityFor(ranges, OFFERED_JSON);
  const sseQ = qualityFor(ranges, OFFERED_SSE);
  if (jsonQ === 0 && sseQ === 0) {
    return "not_acceptable";
  }
  return sseQ > jsonQ ? "sse" : "json";
}

/**
 * Creates a stateless MCP Streamable HTTP handler (`Request -> Response`) for
 * Bun, Node, Deno, Cloudflare Workers, Next.js route handlers, and Hono.
 */
export function createSmsMcpHttpHandler(
  server: SmsMcpServer,
  options: SmsMcpHttpOptions,
): (request: Request) => Promise<Response> {
  if (!isRecord(server) || typeof server.handle !== "function") {
    throw new ConfigurationError("createSmsMcpHttpHandler requires a valid SmsMcpServer.");
  }
  if (!isRecord(options) || typeof options.authorize !== "function") {
    throw new ConfigurationError("createSmsMcpHttpHandler requires an authorize function.");
  }
  if (
    options.allowedOrigins !== undefined &&
    (!Array.isArray(options.allowedOrigins) || !options.allowedOrigins.every((origin) => typeof origin === "string"))
  ) {
    throw new ConfigurationError("allowedOrigins must be an array of strings.");
  }

  const maxBodyBytes = requireIntegerOption({
    value: options.maxBodyBytes,
    fallback: 1_048_576,
    min: 1,
    name: "maxBodyBytes",
  });
  const maxBatchConcurrency = requireBatchConcurrency(options.maxBatchConcurrency);
  const allowedOrigins = new Set(options.allowedOrigins ?? []);

  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get("origin");
    if (origin !== null && !allowedOrigins.has(origin)) {
      return jsonResponse(403, jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Origin not allowed"));
    }

    if (request.method !== "POST") {
      const response = jsonResponse(
        405,
        jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Method not allowed"),
      );
      response.headers.set("allow", "POST");
      return response;
    }

    const abortedResponse = (): Response => {
      if (!request.bodyUsed && request.body !== null) {
        try {
          void Promise.resolve(request.body.cancel()).catch(() => undefined);
        } catch {
          // Ignore cancel errors on already-locked or closed bodies.
        }
      }
      return new Response(null, { status: 499 });
    };

    const runWithAbort = async <T>(start: () => T | Promise<T>): Promise<T> => {
      if (request.signal.aborted) {
        throw new RequestAbortedError();
      }
      let onAbort: (() => void) | undefined;
      try {
        const abortPromise = new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new RequestAbortedError());
          request.signal.addEventListener("abort", onAbort, { once: true });
        });
        abortPromise.catch(() => undefined);
        const workPromise = Promise.resolve(start());
        workPromise.catch(() => undefined);
        return await Promise.race([workPromise, abortPromise]);
      } finally {
        if (onAbort !== undefined) {
          request.signal.removeEventListener("abort", onAbort);
        }
      }
    };

    if (request.signal.aborted) {
      return abortedResponse();
    }

    let authorized: unknown;
    try {
      authorized = await runWithAbort(() => options.authorize(request));
    } catch {
      if (request.signal.aborted) {
        return abortedResponse();
      }
      return jsonResponse(500, jsonRpcError(null, JSON_RPC_ERROR_CODES.internalError, "Authorization failed"));
    }
    if (request.signal.aborted) {
      return abortedResponse();
    }
    if (authorized !== true) {
      return jsonResponse(401, jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Unauthorized"));
    }

    const version = request.headers.get("mcp-protocol-version");
    if (version !== null && !isSupportedMcpProtocolVersion(version)) {
      return jsonResponse(
        400,
        jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Unsupported MCP protocol version"),
      );
    }

    if (parseMediaTypeEssence(request.headers.get("content-type")) !== "application/json") {
      return jsonResponse(
        415,
        jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Content-Type must be application/json"),
      );
    }

    const format = negotiateAccept(request.headers.get("accept"));
    if (format === "not_acceptable") {
      return jsonResponse(
        406,
        jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Accept must allow application/json or text/event-stream"),
      );
    }

    let text: string | undefined;
    try {
      if (request.signal.aborted) {
        return abortedResponse();
      }
      if (request.bodyUsed) {
        return jsonResponse(400, jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Request body could not be read"));
      }
      text = await readBoundedText(request, maxBodyBytes, { fatal: true, signal: request.signal });
    } catch (error) {
      if (error instanceof RequestAbortedError || request.signal.aborted) {
        return abortedResponse();
      }
      if (error instanceof InvalidUtf8Error) {
        return jsonResponse(400, jsonRpcError(null, JSON_RPC_ERROR_CODES.parseError, "Parse error"));
      }
      return jsonResponse(400, jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Request body could not be read"));
    }
    if (request.signal.aborted) {
      return abortedResponse();
    }
    if (text === undefined) {
      return jsonResponse(413, jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Body too large"));
    }

    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return jsonResponse(400, jsonRpcError(null, JSON_RPC_ERROR_CODES.parseError, "Parse error"));
    }

    if (version === "2025-06-18" && Array.isArray(message)) {
      return jsonResponse(
        400,
        jsonRpcError(
          null,
          JSON_RPC_ERROR_CODES.invalidRequest,
          "Batch requests are not supported in MCP protocol version 2025-06-18",
        ),
      );
    }

    type PlannedItem =
      | { readonly kind: "done"; readonly entry: EncodableEntry | undefined }
      | { readonly kind: "notification"; readonly item: unknown }
      | { readonly kind: "request"; readonly item: unknown; readonly id: JsonRpcId };

    const classifyItem = (item: unknown): JsonRpcEnvelope =>
      Array.isArray(item)
        ? { kind: "invalid", id: null, code: JSON_RPC_ERROR_CODES.invalidRequest, message: "Invalid Request" }
        : classifyJsonRpcEnvelope(item);

    const planEnvelope = (
      item: unknown,
      envelope: JsonRpcEnvelope,
      seenIds?: Set<string>,
      cancelledKeys?: ReadonlySet<string>,
    ): PlannedItem => {
      switch (envelope.kind) {
        case "notification":
          if (cancelledKeys !== undefined && envelope.method === "notifications/cancelled") {
            return { kind: "done", entry: undefined };
          }
          return { kind: "notification", item };
        case "response":
        case "ignored":
          return { kind: "done", entry: undefined };
        case "invalid": {
          let replyId: JsonRpcId | null = envelope.id;
          if (replyId !== null && seenIds !== undefined) {
            const key = JSON.stringify(replyId);
            if (seenIds.has(key)) {
              replyId = null;
            } else {
              seenIds.add(key);
            }
          }
          return {
            kind: "done",
            entry: {
              response: jsonRpcError(replyId, envelope.code, envelope.message),
              fallbackId: replyId,
            },
          };
        }
        case "request": {
          if (seenIds !== undefined) {
            const key = JSON.stringify(envelope.id);
            if (seenIds.has(key)) {
              return {
                kind: "done",
                entry: {
                  response: jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Duplicate request id"),
                  fallbackId: null,
                },
              };
            }
            seenIds.add(key);
            if (cancelledKeys?.has(key) === true) {
              return { kind: "done", entry: undefined };
            }
          }
          return { kind: "request", item, id: envelope.id };
        }
        default: {
          const _exhaustive: never = envelope;
          return _exhaustive;
        }
      }
    };

    const executePlanned = async (planned: PlannedItem): Promise<EncodableEntry | undefined> => {
      switch (planned.kind) {
        case "done":
          return planned.entry;
        case "notification": {
          try {
            await server.handle(planned.item, { signal: request.signal });
          } catch {
            // Notifications never produce a JSON-RPC reply even when a custom handler throws.
          }
          return undefined;
        }
        case "request": {
          try {
            const reply = await server.handle(planned.item, { signal: request.signal });
            if (!isRecord(reply)) {
              return {
                response: jsonRpcError(planned.id, JSON_RPC_ERROR_CODES.internalError, "Internal error"),
                fallbackId: planned.id,
              };
            }
            return { response: reply, fallbackId: planned.id };
          } catch {
            return {
              response: jsonRpcError(planned.id, JSON_RPC_ERROR_CODES.internalError, "Internal error"),
              fallbackId: planned.id,
            };
          }
        }
        default: {
          const _exhaustive: never = planned;
          return _exhaustive;
        }
      }
    };

    if (Array.isArray(message)) {
      if (message.length === 0) {
        const entry: EncodableEntry = {
          response: jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Invalid Request"),
          fallbackId: null,
        };
        return format === "sse" ? sseEntriesResponse([entry]) : jsonEntriesResponse(200, [entry], false);
      }
      const envelopes = message.map(classifyItem);
      const inBatchCancelledKeys = new Set<string>();
      for (const envelope of envelopes) {
        const cancelKey = cancelledRequestIdKey(envelope);
        if (cancelKey !== undefined) {
          inBatchCancelledKeys.add(cancelKey);
        }
      }
      const seenIds = new Set<string>();
      const settled: (EncodableEntry | undefined)[] = Array.from({ length: message.length });
      const work: Array<{ readonly index: number; readonly planned: PlannedItem }> = [];
      for (const [index, envelope] of envelopes.entries()) {
        const planned = planEnvelope(message[index], envelope, seenIds, inBatchCancelledKeys);
        if (planned.kind === "done") {
          settled[index] = planned.entry;
        } else {
          work.push({ index, planned });
        }
      }
      if (work.length > 0) {
        let cursor = 0;
        const workerCount = Math.min(maxBatchConcurrency, work.length);
        const worker = async (): Promise<void> => {
          for (;;) {
            if (request.signal.aborted) {
              return;
            }
            const task = work[cursor];
            if (task === undefined) {
              return;
            }
            cursor += 1;
            settled[task.index] = await executePlanned(task.planned);
          }
        };
        try {
          await runWithAbort(() => Promise.all(Array.from({ length: workerCount }, () => worker())));
        } catch {
          if (request.signal.aborted) {
            return abortedResponse();
          }
          return jsonResponse(500, jsonRpcError(null, JSON_RPC_ERROR_CODES.internalError, "Internal error"));
        }
      }
      if (request.signal.aborted) {
        return abortedResponse();
      }
      const answered = settled.filter((entry): entry is EncodableEntry => entry !== undefined);
      if (answered.length === 0) {
        return new Response(null, { status: 202 });
      }
      return format === "sse" ? sseEntriesResponse(answered) : jsonEntriesResponse(200, answered, true);
    }

    if (request.signal.aborted) {
      return abortedResponse();
    }
    let entry: EncodableEntry | undefined;
    try {
      entry = await runWithAbort(() => executePlanned(planEnvelope(message, classifyItem(message))));
    } catch {
      if (request.signal.aborted) {
        return abortedResponse();
      }
      return jsonResponse(500, jsonRpcError(null, JSON_RPC_ERROR_CODES.internalError, "Internal error"));
    }
    if (request.signal.aborted) {
      return abortedResponse();
    }
    if (entry === undefined) {
      return new Response(null, { status: 202 });
    }
    return format === "sse" ? sseEntriesResponse([entry]) : jsonEntriesResponse(200, [entry], false);
  };
}

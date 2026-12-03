import { ConfigurationError } from "../core/errors.js";
import { isRecord, readBoundedText } from "../core/http.js";
import {
  isSupportedMcpProtocolVersion,
  JSON_RPC_ERROR_CODES,
  jsonRpcError,
  requireIntegerOption,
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
};

function jsonResponse(status: number, body: SmsMcpResponse): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function sseResponse(body: SmsMcpResponse): Response {
  const messages: readonly Record<string, unknown>[] = Array.isArray(body) ? body : [body];
  const events = messages.map((message) => `event: message\ndata: ${JSON.stringify(message)}\n\n`).join("");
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

type MediaRange = {
  readonly type: string;
  readonly subtype: string;
  readonly q: number;
};

function parseAcceptRanges(header: string): readonly MediaRange[] {
  const ranges: MediaRange[] = [];
  for (const part of header.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const segments = trimmed.split(";");
    const essence = (segments[0] ?? "").trim().toLowerCase();
    const slash = essence.indexOf("/");
    if (slash <= 0 || slash === essence.length - 1) continue;
    const type = essence.slice(0, slash).trim();
    const subtype = essence.slice(slash + 1).trim();
    let q = 1;
    for (let i = 1; i < segments.length; i += 1) {
      const param = (segments[i] ?? "").trim();
      const eq = param.indexOf("=");
      if (eq <= 0) continue;
      const key = param.slice(0, eq).trim().toLowerCase();
      if (key !== "q") continue;
      const rawQ = param.slice(eq + 1).trim();
      const parsed = Number(rawQ);
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
        q = parsed;
      } else {
        q = 0;
      }
      break;
    }
    ranges.push({ type, subtype, q });
  }
  return ranges;
}

function qualityFor(ranges: readonly MediaRange[], targetType: string, targetSubtype: string): number {
  let bestSpecificity = -1;
  let bestQ = 0;
  for (const range of ranges) {
    let specificity = -1;
    if (range.type === targetType && range.subtype === targetSubtype) {
      specificity = 3;
    } else if (range.type === targetType && range.subtype === "*") {
      specificity = 2;
    } else if (range.type === "*" && range.subtype === "*") {
      specificity = 1;
    }
    if (specificity > bestSpecificity || (specificity === bestSpecificity && range.q > bestQ)) {
      bestSpecificity = specificity;
      bestQ = range.q;
    }
  }
  return bestSpecificity === -1 ? 0 : bestQ;
}

function negotiateAccept(header: string | null): "json" | "sse" | "not_acceptable" {
  if (header === null || header.trim().length === 0) {
    return "json";
  }
  const ranges = parseAcceptRanges(header);
  if (ranges.length === 0) {
    return "not_acceptable";
  }
  const jsonQ = qualityFor(ranges, "application", "json");
  const sseQ = qualityFor(ranges, "text", "event-stream");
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

    let authorized: unknown;
    try {
      authorized = await options.authorize(request);
    } catch {
      return jsonResponse(500, jsonRpcError(null, JSON_RPC_ERROR_CODES.internalError, "Authorization failed"));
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
      if (request.bodyUsed) {
        return jsonResponse(400, jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Request body could not be read"));
      }
      text = await readBoundedText(request, maxBodyBytes);
    } catch {
      return jsonResponse(400, jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Request body could not be read"));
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

    const response = await server.handle(message, { signal: request.signal });
    if (response === undefined) {
      return new Response(null, { status: 202 });
    }

    return format === "sse" ? sseResponse(response) : jsonResponse(200, response);
  };
}

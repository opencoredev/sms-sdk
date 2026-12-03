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

    const authorized = await options.authorize(request);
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

    if (!(request.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) {
      return jsonResponse(
        415,
        jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Content-Type must be application/json"),
      );
    }

    const text = await readBoundedText(request, maxBodyBytes);
    if (text === undefined) {
      return jsonResponse(413, jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Body too large"));
    }

    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return jsonResponse(400, jsonRpcError(null, JSON_RPC_ERROR_CODES.parseError, "Parse error"));
    }

    const response = await server.handle(message, { signal: request.signal });
    if (response === undefined) {
      return new Response(null, { status: 202 });
    }

    const accept = (request.headers.get("accept") ?? "").toLowerCase();
    return accept.includes("text/event-stream") && !accept.includes("application/json")
      ? sseResponse(response)
      : jsonResponse(200, response);
  };
}

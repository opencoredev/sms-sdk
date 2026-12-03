import { ConfigurationError } from "../core/errors.js";
import { isRecord } from "../core/http.js";
import {
  JSON_RPC_ERROR_CODES,
  jsonRpcError,
  requireIntegerOption,
  type JsonRpcId,
  type SmsMcpServer,
} from "./server.js";

/** Options for {@link serveSmsMcpStdio}. */
export type SmsMcpStdioOptions = {
  /** Message input stream, such as `process.stdin`. The session ends when it closes. */
  readonly input: AsyncIterable<Uint8Array | string>;
  /** Writes one newline-terminated JSON-RPC message, such as `(line) => process.stdout.write(line)`. */
  readonly write: (line: string) => void;
  /** Largest accepted message in bytes. Default 1 MiB. */
  readonly maxMessageBytes?: number;
  /** Maximum requests handled concurrently, at least 1. Default 16. */
  readonly maxInFlight?: number;
  /** Maximum queued requests before answering "Server busy", at least 0. Default 256. */
  readonly maxQueued?: number;
};

const SERVER_BUSY_CODE = -32000;

type Tracked = {
  readonly message: unknown;
  readonly controller: AbortController;
  readonly key: string | undefined;
};

type Work = {
  readonly item: Tracked;
  readonly settle: (response: Record<string, unknown> | undefined) => void;
};

function isRequestId(value: unknown): value is JsonRpcId {
  return typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value));
}

function parseJsonLine(line: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(line) };
  } catch {
    return { ok: false };
  }
}

/**
 * Serves an {@link SmsMcpServer} over newline-delimited JSON on stdio.
 * Stdout carries protocol frames only. Requests run concurrently up to
 * `maxInFlight`, and `notifications/cancelled` aborts the matching queued or
 * running request.
 */
export async function serveSmsMcpStdio(server: SmsMcpServer, options: SmsMcpStdioOptions): Promise<void> {
  if (!isRecord(server) || typeof server.handle !== "function") {
    throw new ConfigurationError("serveSmsMcpStdio requires a valid SmsMcpServer.");
  }
  if (!isRecord(options) || typeof options.write !== "function" || options.input === null || options.input === undefined) {
    throw new ConfigurationError("serveSmsMcpStdio requires input and write options.");
  }

  const maxBytes = requireIntegerOption({
    value: options.maxMessageBytes,
    fallback: 1_048_576,
    min: 1,
    name: "maxMessageBytes",
  });
  const maxInFlight = requireIntegerOption({
    value: options.maxInFlight,
    fallback: 16,
    min: 1,
    name: "maxInFlight",
  });
  const maxQueued = requireIntegerOption({
    value: options.maxQueued,
    fallback: 256,
    min: 0,
    name: "maxQueued",
  });

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const controllers = new Map<string, AbortController>();
  const queue: Work[] = [];
  const pending = new Set<Promise<void>>();
  let buffer = "";
  let discarding = false;

  const tooLarge = (text: string): boolean =>
    text.length > maxBytes || (text.length * 3 > maxBytes && encoder.encode(text).byteLength > maxBytes);

  const send = (message: unknown): void => {
    options.write(`${JSON.stringify(message)}\n`);
  };

  function isCancellation(message: unknown): boolean {
    return isRecord(message) && message["method"] === "notifications/cancelled";
  }

  function cancel(message: unknown): void {
    const params = isRecord(message) ? message["params"] : undefined;
    if (!isRecord(params)) return;
    const requestId = params["requestId"];
    if (isRequestId(requestId)) {
      controllers.get(JSON.stringify(requestId))?.abort();
    }
  }

  function track(message: unknown): Tracked {
    const id = isRecord(message) ? message["id"] : undefined;
    const key = isRequestId(id) ? JSON.stringify(id) : undefined;
    const controller = new AbortController();
    if (key !== undefined) {
      controllers.set(key, controller);
    }
    return { message, controller, key };
  }

  async function answer(item: Tracked): Promise<Record<string, unknown> | undefined> {
    try {
      if (item.controller.signal.aborted) {
        return undefined;
      }
      const response = await server.handle(item.message, { signal: item.controller.signal });
      return item.controller.signal.aborted || !isRecord(response) ? undefined : response;
    } finally {
      if (item.key !== undefined && controllers.get(item.key) === item.controller) {
        controllers.delete(item.key);
      }
    }
  }

  function pump(): void {
    while (pending.size < maxInFlight) {
      const work = queue.shift();
      if (work === undefined) {
        return;
      }
      const task = answer(work.item)
        .then(work.settle)
        .finally(() => {
          pending.delete(task);
          pump();
        });
      pending.add(task);
    }
  }

  function admits(count: number): boolean {
    return queue.length + count - Math.max(0, maxInFlight - pending.size) <= maxQueued;
  }

  function enqueueBatch(items: readonly unknown[]): void {
    const tracked = items.map(track);
    const responses: (Record<string, unknown> | undefined)[] = new Array(tracked.length);
    let remaining = tracked.length;
    for (const [index, item] of tracked.entries()) {
      queue.push({
        item,
        settle: (response) => {
          responses[index] = response;
          remaining -= 1;
          if (remaining > 0) return;
          const answered = responses.filter((entry): entry is Record<string, unknown> => entry !== undefined);
          if (answered.length > 0) {
            send(answered);
          }
        },
      });
    }
  }

  function accept(line: string): void {
    if (line.trim() === "") {
      return;
    }
    if (tooLarge(line)) {
      send(jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Message too large"));
      return;
    }
    const parsed = parseJsonLine(line);
    if (!parsed.ok) {
      send(jsonRpcError(null, JSON_RPC_ERROR_CODES.parseError, "Parse error"));
      return;
    }
    const message = parsed.value;
    if (isCancellation(message)) {
      cancel(message);
      return;
    }
    if (Array.isArray(message) && message.length > 0) {
      for (const item of message) {
        if (isCancellation(item)) cancel(item);
      }
      const items = message.filter((item) => !isCancellation(item));
      if (items.length === 0) return;
      if (!admits(items.length)) {
        const busy = items.flatMap((item) => {
          const id = isRecord(item) ? item["id"] : undefined;
          return id === undefined ? [] : [jsonRpcError(isRequestId(id) ? id : null, SERVER_BUSY_CODE, "Server busy")];
        });
        if (busy.length > 0) send(busy);
        return;
      }
      enqueueBatch(items);
    } else {
      if (!admits(1)) {
        const id = isRecord(message) ? message["id"] : undefined;
        if (id !== undefined) {
          send(jsonRpcError(isRequestId(id) ? id : null, SERVER_BUSY_CODE, "Server busy"));
        }
        return;
      }
      queue.push({
        item: track(message),
        settle: (response) => {
          if (response !== undefined) send(response);
        },
      });
    }
    pump();
  }

  for await (const chunk of options.input) {
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (discarding) {
        discarding = false;
      } else {
        accept(line);
      }
      newline = buffer.indexOf("\n");
    }
    if (tooLarge(buffer)) {
      if (!discarding) {
        send(jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Message too large"));
      }
      buffer = "";
      discarding = true;
    }
  }

  buffer += decoder.decode();
  if (!discarding) {
    accept(buffer);
  }
  while (pending.size > 0) {
    await Promise.race(pending);
  }
}

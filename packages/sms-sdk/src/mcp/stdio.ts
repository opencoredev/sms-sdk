import { ConfigurationError } from "../core/errors.js";
import { isRecord } from "../core/http.js";
import {
  classifyJsonRpcEnvelope,
  JSON_RPC_ERROR_CODES,
  jsonRpcError,
  requireIntegerOption,
  type JsonRpcEnvelope,
  type JsonRpcId,
  type SmsMcpServer,
} from "./server.js";

/** Options for {@link serveSmsMcpStdio}. */
export type SmsMcpStdioOptions = {
  /** Message input stream, such as `process.stdin`. The session ends when it closes. */
  readonly input: AsyncIterable<Uint8Array | string>;
  /**
   * Writes one newline-terminated JSON-RPC message. May return a Promise to
   * exert output backpressure.
   */
  readonly write: (line: string) => void | Promise<void>;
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
  readonly key: string;
};

type Work = {
  readonly item: Tracked;
  readonly settle: (response: Record<string, unknown> | undefined) => Promise<void>;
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
 * `maxInFlight`, outgoing writes honor async backpressure, and validated
 * `notifications/cancelled` notifications abort matching queued or active
 * requests.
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
  let writeChain: Promise<void> = Promise.resolve();
  let writeError: { readonly value: unknown } | undefined;

  const tooLarge = (text: string): boolean =>
    text.length > maxBytes || (text.length * 3 > maxBytes && encoder.encode(text).byteLength > maxBytes);

  const send = (message: unknown): Promise<void> => {
    const frame = `${JSON.stringify(message)}\n`;
    const next = writeChain.then(async () => {
      if (writeError !== undefined) {
        return;
      }
      try {
        await options.write(frame);
      } catch (error) {
        writeError = { value: error };
      }
    });
    writeChain = next;
    return next;
  };

  function cancelNotification(params: Record<string, unknown>): void {
    const requestId = Object.hasOwn(params, "requestId") ? params["requestId"] : undefined;
    if (isRequestId(requestId)) {
      controllers.get(JSON.stringify(requestId))?.abort();
    }
  }

  function track(message: unknown, id: JsonRpcId): Tracked | undefined {
    const key = JSON.stringify(id);
    if (controllers.has(key)) {
      return undefined;
    }
    const controller = new AbortController();
    controllers.set(key, controller);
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
      if (controllers.get(item.key) === item.controller) {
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
        .then((response) => work.settle(response))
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

  function classifyBatchItem(raw: unknown):
    | { readonly kind: "immediate"; readonly response: Record<string, unknown> | undefined }
    | { readonly kind: "request"; readonly id: JsonRpcId; readonly raw: unknown } {
    if (Array.isArray(raw)) {
      return {
        kind: "immediate",
        response: jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Invalid Request"),
      };
    }
    const envelope: JsonRpcEnvelope = classifyJsonRpcEnvelope(raw);
    switch (envelope.kind) {
      case "notification":
        if (envelope.method === "notifications/cancelled") {
          cancelNotification(envelope.params);
        }
        return { kind: "immediate", response: undefined };
      case "response":
        return { kind: "immediate", response: undefined };
      case "invalid":
        return { kind: "immediate", response: jsonRpcError(envelope.id, envelope.code, envelope.message) };
      case "request":
        return { kind: "request", id: envelope.id, raw };
      default: {
        const _exhaustive: never = envelope;
        return _exhaustive;
      }
    }
  }

  function accept(line: string): void {
    if (line.trim() === "") {
      return;
    }
    if (tooLarge(line)) {
      void send(jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Message too large"));
      return;
    }
    const parsed = parseJsonLine(line);
    if (!parsed.ok) {
      void send(jsonRpcError(null, JSON_RPC_ERROR_CODES.parseError, "Parse error"));
      return;
    }
    const message = parsed.value;

    if (Array.isArray(message)) {
      if (message.length === 0) {
        void send(jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Invalid Request"));
        return;
      }
      const classified = message.map(classifyBatchItem);
      const responses: (Record<string, unknown> | undefined)[] = new Array(classified.length);
      const executable: Array<{ readonly index: number; readonly id: JsonRpcId; readonly raw: unknown }> = [];

      for (const [index, entry] of classified.entries()) {
        if (entry.kind === "immediate") {
          responses[index] = entry.response;
        } else {
          executable.push({ index, id: entry.id, raw: entry.raw });
        }
      }

      if (executable.length === 0) {
        const answered = responses.filter((entry): entry is Record<string, unknown> => entry !== undefined);
        if (answered.length > 0) {
          void send(answered);
        }
        return;
      }

      if (!admits(executable.length)) {
        for (const item of executable) {
          responses[item.index] = jsonRpcError(item.id, SERVER_BUSY_CODE, "Server busy");
        }
        const answered = responses.filter((entry): entry is Record<string, unknown> => entry !== undefined);
        if (answered.length > 0) {
          void send(answered);
        }
        return;
      }

      const trackedItems: Array<{ readonly index: number; readonly item: Tracked }> = [];
      for (const item of executable) {
        const tracked = track(item.raw, item.id);
        if (tracked === undefined) {
          responses[item.index] = jsonRpcError(item.id, JSON_RPC_ERROR_CODES.invalidRequest, "Duplicate request id");
        } else {
          trackedItems.push({ index: item.index, item: tracked });
        }
      }

      if (trackedItems.length === 0) {
        const answered = responses.filter((entry): entry is Record<string, unknown> => entry !== undefined);
        if (answered.length > 0) {
          void send(answered);
        }
        return;
      }

      let remaining = trackedItems.length;
      for (const entry of trackedItems) {
        queue.push({
          item: entry.item,
          settle: async (response) => {
            responses[entry.index] = response;
            remaining -= 1;
            if (remaining > 0) return;
            const answered = responses.filter((r): r is Record<string, unknown> => r !== undefined);
            if (answered.length > 0) {
              await send(answered);
            }
          },
        });
      }
      pump();
      return;
    }

    const envelope = classifyJsonRpcEnvelope(message);
    switch (envelope.kind) {
      case "notification":
        if (envelope.method === "notifications/cancelled") {
          cancelNotification(envelope.params);
        }
        return;
      case "response":
        return;
      case "invalid":
        void send(jsonRpcError(envelope.id, envelope.code, envelope.message));
        return;
      case "request": {
        if (!admits(1)) {
          void send(jsonRpcError(envelope.id, SERVER_BUSY_CODE, "Server busy"));
          return;
        }
        const tracked = track(message, envelope.id);
        if (tracked === undefined) {
          void send(jsonRpcError(envelope.id, JSON_RPC_ERROR_CODES.invalidRequest, "Duplicate request id"));
          return;
        }
        queue.push({
          item: tracked,
          settle: async (response) => {
            if (response !== undefined) {
              await send(response);
            }
          },
        });
        pump();
        return;
      }
      default: {
        const _exhaustive: never = envelope;
        void _exhaustive;
      }
    }
  }

  for await (const chunk of options.input) {
    if (writeError !== undefined) {
      break;
    }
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
        void send(jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Message too large"));
      }
      buffer = "";
      discarding = true;
    }
  }

  buffer += decoder.decode();
  if (!discarding && writeError === undefined) {
    accept(buffer);
  }
  while (pending.size > 0) {
    await Promise.race(pending);
  }
  await writeChain;
  if (writeError !== undefined) {
    throw writeError.value;
  }
}

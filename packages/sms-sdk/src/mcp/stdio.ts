import { ConfigurationError } from "../core/errors.js";
import { isRecord } from "../core/http.js";
import {
  BATCHLESS_PROTOCOL_VERSION,
  classifyJsonRpcEnvelope,
  encodeJsonRpcReply,
  isRequestId,
  JSON_RPC_ERROR_CODES,
  jsonRpcError,
  planJsonRpcBatch,
  replyOrInternalError,
  requestKey,
  requireIntegerOption,
  runJsonRpcBatch,
  type JsonRpcId,
  type SmsMcpServer,
} from "./server.js";
export {
  createStdioLineWriter,
  type StdioLineWriter,
  type StdioLineWriterOptions,
  type StdioWritableStream,
} from "./stdio-writer.js";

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
const NEWLINE = 0x0a;

function parseJson(text: string): { readonly value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

/**
 * Splits a byte or string stream into newline-delimited UTF-8 lines of at
 * most `maxBytes`. Oversized lines are dropped through their newline and
 * reported once; invalid UTF-8 is reported as `undefined` text.
 */
function createLineFramer(
  maxBytes: number,
  onLine: (text: string | undefined) => void,
  onTooLarge: () => void,
): { readonly push: (chunk: Uint8Array | string) => void; readonly end: () => void } {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let parts: Uint8Array[] = [];
  let size = 0;
  let oversized = false;
  let highSurrogate = "";

  const flush = (): void => {
    if (!oversized && size > 0) {
      const line = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) {
        line.set(part, offset);
        offset += part.byteLength;
      }
      let text: string | undefined;
      try {
        text = decoder.decode(line);
      } catch {
        text = undefined;
      }
      onLine(text);
    }
    parts = [];
    size = 0;
    oversized = false;
  };

  const append = (segment: Uint8Array): void => {
    if (oversized) {
      return;
    }
    if (size + segment.byteLength > maxBytes) {
      oversized = true;
      parts = [];
      size = 0;
      onTooLarge();
      return;
    }
    if (segment.byteLength > 0) {
      // Copy: callers may reuse the chunk buffer after it is yielded.
      parts.push(segment.slice());
      size += segment.byteLength;
    }
  };

  return {
    push: (chunk) => {
      let bytes: Uint8Array;
      if (typeof chunk === "string") {
        // Keep a surrogate pair split across string chunks intact.
        let text = highSurrogate + chunk;
        const last = text.charCodeAt(text.length - 1);
        highSurrogate = last >= 0xd800 && last <= 0xdbff ? text.slice(-1) : "";
        text = highSurrogate === "" ? text : text.slice(0, -1);
        bytes = encoder.encode(text);
      } else {
        if (highSurrogate !== "") {
          append(encoder.encode(highSurrogate));
          highSurrogate = "";
        }
        bytes = chunk;
      }
      for (let newline = bytes.indexOf(NEWLINE); newline !== -1; newline = bytes.indexOf(NEWLINE)) {
        append(bytes.subarray(0, newline));
        flush();
        bytes = bytes.subarray(newline + 1);
      }
      append(bytes);
    },
    end: () => {
      if (highSurrogate !== "") {
        append(encoder.encode(highSurrogate));
      }
      flush();
    },
  };
}

function validateStdioOptions(server: unknown, options: unknown): asserts options is SmsMcpStdioOptions {
  if (!isRecord(server) || typeof server["handle"] !== "function") {
    throw new ConfigurationError("serveSmsMcpStdio requires a valid SmsMcpServer.");
  }
  const input: unknown = isRecord(options) ? options["input"] : undefined;
  if (
    !isRecord(options) ||
    typeof options["write"] !== "function" ||
    typeof input !== "object" ||
    input === null ||
    !(Symbol.asyncIterator in input) ||
    typeof input[Symbol.asyncIterator] !== "function"
  ) {
    throw new ConfigurationError("serveSmsMcpStdio requires input and write options.");
  }
}

/**
 * Serves an {@link SmsMcpServer} over newline-delimited JSON on stdio.
 * Stdout carries protocol frames only. Requests run concurrently up to
 * `maxInFlight` with up to `maxQueued` more waiting, outgoing writes are
 * serialized and honor async backpressure, a write failure stops the session
 * and rejects with that error, `notifications/cancelled` aborts the matching
 * queued or active request, and JSON-RPC batches are rejected after the client
 * negotiates protocol version `2025-06-18`.
 */
export async function serveSmsMcpStdio(server: SmsMcpServer, options: SmsMcpStdioOptions): Promise<void> {
  validateStdioOptions(server, options);
  const maxBytes = requireIntegerOption({ value: options.maxMessageBytes, fallback: 1_048_576, min: 1, name: "maxMessageBytes" });
  const maxInFlight = requireIntegerOption({ value: options.maxInFlight, fallback: 16, min: 1, name: "maxInFlight" });
  const maxQueued = requireIntegerOption({ value: options.maxQueued, fallback: 256, min: 0, name: "maxQueued" });
  const { invalidRequest, parseError } = JSON_RPC_ERROR_CODES;

  /** Queued or running requests by {@link requestKey}; also the duplicate-ID guard. */
  const controllers = new Map<string, AbortController>();
  const queue: Array<() => Promise<void>> = [];
  let running = 0;
  let onIdle: (() => void) | undefined;
  let negotiatedVersion: unknown;

  let writeChain: Promise<void> = Promise.resolve();
  let pendingWrites = 0;
  let writeError: { readonly value: unknown } | undefined;
  let onFatal!: () => void;
  const fatal = new Promise<undefined>((resolve) => {
    onFatal = () => resolve(undefined);
  });

  const fail = (error: unknown): void => {
    if (writeError !== undefined) {
      return;
    }
    writeError = { value: error };
    queue.length = 0;
    for (const controller of controllers.values()) {
      controller.abort(error);
    }
    controllers.clear();
    onFatal();
  };

  const send = (reply: unknown, fallbackId?: JsonRpcId | null): void => {
    if (writeError !== undefined) {
      return;
    }
    const frame = `${encodeJsonRpcReply(reply, fallbackId)}\n`;
    pendingWrites += 1;
    writeChain = writeChain
      .then(async () => {
        if (writeError === undefined) {
          await options.write(frame);
        }
      })
      .catch(fail)
      .finally(() => {
        pendingWrites -= 1;
      });
  };

  const pump = (): void => {
    while (running < maxInFlight && writeError === undefined) {
      const job = queue.shift();
      if (job === undefined) {
        break;
      }
      running += 1;
      void job()
        .catch(() => undefined)
        .finally(() => {
          running -= 1;
          pump();
          if (running === 0 && queue.length === 0) {
            onIdle?.();
          }
        });
    }
  };

  const tryEnqueue = (job: () => Promise<void>): boolean => {
    if (running + queue.length >= maxInFlight + maxQueued) {
      return false;
    }
    queue.push(job);
    pump();
    return true;
  };

  const reserve = (id: JsonRpcId): AbortController => {
    const controller = new AbortController();
    controllers.set(requestKey(id), controller);
    return controller;
  };

  const release = (id: JsonRpcId, controller: AbortController): void => {
    if (controllers.get(requestKey(id)) === controller) {
      controllers.delete(requestKey(id));
    }
  };

  /** Runs one reserved request; resolves `undefined` when it was cancelled. */
  const execute = async (
    message: unknown,
    request: { readonly id: JsonRpcId; readonly method: string },
    controller: AbortController,
  ): Promise<Record<string, unknown> | undefined> => {
    const { signal } = controller;
    try {
      if (signal.aborted) {
        return undefined;
      }
      let reply: Record<string, unknown>;
      try {
        reply = replyOrInternalError(await server.handle(message, { signal }), request.id);
      } catch {
        reply = jsonRpcError(request.id, JSON_RPC_ERROR_CODES.internalError, "Internal error");
      }
      if (signal.aborted) {
        return undefined;
      }
      const result = reply["result"];
      if (request.method === "initialize" && isRecord(result)) {
        negotiatedVersion = result["protocolVersion"];
      }
      return reply;
    } finally {
      release(request.id, controller);
    }
  };

  const cancel = (key: string): void => {
    controllers.get(key)?.abort();
  };

  const acceptBatch = (batch: readonly unknown[]): void => {
    if (negotiatedVersion === BATCHLESS_PROTOCOL_VERSION) {
      send(jsonRpcError(null, invalidRequest, `Batch requests are not supported in MCP protocol version ${BATCHLESS_PROTOCOL_VERSION}`));
      return;
    }
    if (batch.length === 0) {
      send(jsonRpcError(null, invalidRequest, "Invalid Request"));
      return;
    }
    const { slots, cancelledKeys } = planJsonRpcBatch(batch, (key) => controllers.has(key));
    cancelledKeys.forEach(cancel);
    const reserved = new Map(slots.flatMap((slot) => (slot.kind === "request" ? [[slot, reserve(slot.id)] as const] : [])));
    const accepted = tryEnqueue(async () => {
      const replies = await runJsonRpcBatch(slots, { concurrency: maxInFlight }, async (slot) => {
        if (slot.kind === "notification") {
          await server.handle(slot.message);
          return undefined;
        }
        const controller = reserved.get(slot);
        return controller === undefined ? undefined : execute(slot.message, slot, controller);
      });
      if (replies.length > 0) {
        send(replies);
      }
    });
    if (!accepted) {
      reserved.forEach((controller, slot) => release(slot.id, controller));
      const replies = slots.flatMap((slot) =>
        slot.kind === "reply" ? [slot.reply] : slot.kind === "request" ? [jsonRpcError(slot.id, SERVER_BUSY_CODE, "Server busy")] : [],
      );
      if (replies.length > 0) {
        send(replies);
      }
    }
  };

  const acceptMessage = (message: unknown): void => {
    const envelope = classifyJsonRpcEnvelope(message);
    switch (envelope.kind) {
      case "notification": {
        const requestId = envelope.params["requestId"];
        if (envelope.method === "notifications/cancelled") {
          if (isRequestId(requestId)) {
            cancel(requestKey(requestId));
          }
          return;
        }
        // Forward other notifications to the server (dropped silently when saturated).
        tryEnqueue(async () => {
          await server.handle(message);
        });
        return;
      }
      case "response":
      case "ignored":
        return;
      case "invalid": {
        const id = envelope.id !== null && !controllers.has(requestKey(envelope.id)) ? envelope.id : null;
        send(jsonRpcError(id, envelope.code, envelope.message));
        return;
      }
      case "request": {
        if (controllers.has(requestKey(envelope.id))) {
          send(jsonRpcError(null, invalidRequest, "Duplicate request id"));
          return;
        }
        const controller = reserve(envelope.id);
        const accepted = tryEnqueue(async () => {
          const reply = await execute(message, envelope, controller);
          if (reply !== undefined) {
            send(reply, envelope.id);
          }
        });
        if (!accepted) {
          release(envelope.id, controller);
          send(jsonRpcError(envelope.id, SERVER_BUSY_CODE, "Server busy"));
        }
        return;
      }
      default: {
        const _exhaustive: never = envelope;
        void _exhaustive;
      }
    }
  };

  const framer = createLineFramer(
    maxBytes,
    (text) => {
      if (writeError !== undefined || text?.trim() === "") {
        return;
      }
      const parsed = text === undefined ? undefined : parseJson(text);
      if (parsed === undefined) {
        send(jsonRpcError(null, parseError, "Parse error"));
      } else if (Array.isArray(parsed.value)) {
        acceptBatch(parsed.value);
      } else {
        acceptMessage(parsed.value);
      }
    },
    () => send(jsonRpcError(null, invalidRequest, "Message too large")),
  );

  const iterator = options.input[Symbol.asyncIterator]();
  let readError: { readonly value: unknown } | undefined;
  try {
    while (writeError === undefined) {
      // Bound unread output: stop reading while the client is not draining stdout.
      while (pendingWrites > maxInFlight + maxQueued && writeError === undefined) {
        await Promise.race([writeChain, fatal]);
      }
      const step = await Promise.race([iterator.next(), fatal]);
      if (step === undefined || step.done === true) {
        break;
      }
      framer.push(step.value);
    }
  } catch (error) {
    readError = { value: error };
  }

  if (writeError === undefined && readError === undefined) {
    framer.end();
  }
  if (writeError === undefined && (running > 0 || queue.length > 0)) {
    await Promise.race([new Promise<void>((resolve) => (onIdle = resolve)), fatal]);
  }
  await Promise.race([writeChain, fatal]);
  if (writeError !== undefined) {
    // Release a still-pending stdin read; the transport is gone.
    void (async () => iterator.return?.())().catch(() => undefined);
    throw writeError.value;
  }
  if (readError !== undefined) {
    throw readError.value;
  }
}

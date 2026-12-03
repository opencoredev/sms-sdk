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
  readonly id: JsonRpcId;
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
 * `maxInFlight`, outgoing writes honor async backpressure with a bounded output
 * budget, write failures terminate immediately, and validated
 * `notifications/cancelled` notifications abort matching queued or active
 * requests.
 */
export async function serveSmsMcpStdio(server: SmsMcpServer, options: SmsMcpStdioOptions): Promise<void> {
  if (!isRecord(server) || typeof server.handle !== "function") {
    throw new ConfigurationError("serveSmsMcpStdio requires a valid SmsMcpServer.");
  }
  if (
    !isRecord(options) ||
    typeof options.write !== "function" ||
    options.input === null ||
    options.input === undefined ||
    typeof (options.input as unknown as Record<PropertyKey, unknown>)[Symbol.asyncIterator] !== "function"
  ) {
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
  const maxPendingWrites = maxInFlight + maxQueued;

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const activeIds = new Set<string>();
  const controllers = new Map<string, AbortController>();
  const queue: Work[] = [];
  const pending = new Set<Promise<void>>();
  let buffer = "";
  let discarding = false;
  let writeChain: Promise<void> = Promise.resolve();
  let pendingWrites = 0;
  let capacityWaiter: (() => void) | undefined;
  const transportState: { writeError: { readonly value: unknown } | undefined } = { writeError: undefined };

  let resolveFatal!: () => void;
  const fatalSignal = new Promise<void>((resolve) => {
    resolveFatal = resolve;
  });

  const notifyOutputCapacity = (): void => {
    if (capacityWaiter !== undefined) {
      const wake = capacityWaiter;
      capacityWaiter = undefined;
      wake();
    }
  };

  const waitForOutputCapacity = async (): Promise<void> => {
    while (pendingWrites >= maxPendingWrites && transportState.writeError === undefined) {
      await new Promise<void>((resolve) => {
        capacityWaiter = resolve;
      });
    }
  };

  const failTransport = (error: unknown): void => {
    if (transportState.writeError !== undefined) {
      return;
    }
    transportState.writeError = { value: error };
    for (const work of queue.splice(0, queue.length)) {
      work.item.controller.abort(error);
      controllers.delete(work.item.key);
    }
    for (const controller of controllers.values()) {
      controller.abort(error);
    }
    controllers.clear();
    activeIds.clear();
    notifyOutputCapacity();
    resolveFatal();
  };

  const tooLarge = (text: string): boolean =>
    text.length > maxBytes || (text.length * 3 > maxBytes && encoder.encode(text).byteLength > maxBytes);

  const send = (message: unknown): Promise<void> => {
    if (transportState.writeError !== undefined) {
      return Promise.resolve();
    }
    const frame = `${JSON.stringify(message)}\n`;
    pendingWrites += 1;
    const next = writeChain.then(async () => {
      if (transportState.writeError !== undefined) {
        return;
      }
      try {
        await options.write(frame);
      } catch (error) {
        failTransport(error);
      }
    }).finally(() => {
      pendingWrites -= 1;
      if (pendingWrites < maxPendingWrites) {
        notifyOutputCapacity();
      }
    });
    writeChain = next;
    return next;
  };

  const releaseIds = (keys: readonly string[]): void => {
    for (const key of keys) {
      activeIds.delete(key);
    }
  };

  const sendOwned = (message: unknown, ownedKeys: readonly string[]): Promise<void> =>
    send(message).finally(() => {
      releaseIds(ownedKeys);
    });

  function cancelNotification(params: Record<string, unknown>): void {
    const requestId = Object.hasOwn(params, "requestId") ? params["requestId"] : undefined;
    if (isRequestId(requestId)) {
      controllers.get(JSON.stringify(requestId))?.abort();
    }
  }

  function trackReserved(message: unknown, id: JsonRpcId, key: string): Tracked {
    const controller = new AbortController();
    controllers.set(key, controller);
    return { message, id, controller, key };
  }

  async function answer(item: Tracked): Promise<Record<string, unknown> | undefined> {
    try {
      if (item.controller.signal.aborted || transportState.writeError !== undefined) {
        return undefined;
      }
      const response = await server.handle(item.message, { signal: item.controller.signal });
      return item.controller.signal.aborted || transportState.writeError !== undefined || !isRecord(response)
        ? undefined
        : response;
    } catch {
      if (item.controller.signal.aborted || transportState.writeError !== undefined) {
        return undefined;
      }
      return jsonRpcError(item.id, JSON_RPC_ERROR_CODES.internalError, "Internal error");
    } finally {
      if (controllers.get(item.key) === item.controller) {
        controllers.delete(item.key);
      }
    }
  }

  function pump(): void {
    while (pending.size < maxInFlight && transportState.writeError === undefined) {
      const work = queue.shift();
      if (work === undefined) {
        return;
      }
      let task!: Promise<void>;
      task = (async () => {
        try {
          const response = await answer(work.item);
          await work.settle(response);
        } catch {
          // Handler rejections become -32603 replies and writer failures route to failTransport.
        } finally {
          pending.delete(task);
          pump();
        }
      })();
      pending.add(task);
    }
  }

  function admits(count: number): boolean {
    return queue.length + count - Math.max(0, maxInFlight - pending.size) <= maxQueued;
  }

  function classifyBatchItem(raw: unknown):
    | { readonly kind: "none" }
    | { readonly kind: "invalid"; readonly id: JsonRpcId | null; readonly code: number; readonly message: string }
    | { readonly kind: "request"; readonly id: JsonRpcId; readonly raw: unknown } {
    if (Array.isArray(raw)) {
      return {
        kind: "invalid",
        id: null,
        code: JSON_RPC_ERROR_CODES.invalidRequest,
        message: "Invalid Request",
      };
    }
    const envelope: JsonRpcEnvelope = classifyJsonRpcEnvelope(raw);
    switch (envelope.kind) {
      case "notification":
        if (envelope.method === "notifications/cancelled") {
          cancelNotification(envelope.params);
        }
        return { kind: "none" };
      case "response":
        return { kind: "none" };
      case "invalid":
        return { kind: "invalid", id: envelope.id, code: envelope.code, message: envelope.message };
      case "request":
        return { kind: "request", id: envelope.id, raw };
      default: {
        const _exhaustive: never = envelope;
        return _exhaustive;
      }
    }
  }

  function accept(line: string): void {
    if (transportState.writeError !== undefined || line.trim() === "") {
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
      const executable: Array<{ readonly index: number; readonly id: JsonRpcId; readonly key: string; readonly raw: unknown }> = [];
      const batchOwnedKeys: string[] = [];

      for (const [index, entry] of classified.entries()) {
        if (entry.kind === "none") {
          responses[index] = undefined;
          continue;
        }
        if (entry.kind === "invalid") {
          if (entry.id !== null) {
            const key = JSON.stringify(entry.id);
            if (activeIds.has(key)) {
              responses[index] = jsonRpcError(null, entry.code, entry.message);
            } else {
              activeIds.add(key);
              batchOwnedKeys.push(key);
              responses[index] = jsonRpcError(entry.id, entry.code, entry.message);
            }
          } else {
            responses[index] = jsonRpcError(null, entry.code, entry.message);
          }
          continue;
        }
        const key = JSON.stringify(entry.id);
        if (activeIds.has(key)) {
          responses[index] = jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Duplicate request id");
        } else {
          activeIds.add(key);
          batchOwnedKeys.push(key);
          executable.push({ index, id: entry.id, key, raw: entry.raw });
        }
      }

      if (executable.length === 0) {
        const answered = responses.filter((entry): entry is Record<string, unknown> => entry !== undefined);
        if (answered.length > 0) {
          void sendOwned(answered, batchOwnedKeys);
        } else {
          releaseIds(batchOwnedKeys);
        }
        return;
      }

      if (!admits(executable.length)) {
        for (const item of executable) {
          responses[item.index] = jsonRpcError(item.id, SERVER_BUSY_CODE, "Server busy");
        }
        const answered = responses.filter((entry): entry is Record<string, unknown> => entry !== undefined);
        if (answered.length > 0) {
          void sendOwned(answered, batchOwnedKeys);
        } else {
          releaseIds(batchOwnedKeys);
        }
        return;
      }

      const trackedItems = executable.map((item) => ({
        index: item.index,
        item: trackReserved(item.raw, item.id, item.key),
      }));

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
              await sendOwned(answered, batchOwnedKeys);
            } else {
              releaseIds(batchOwnedKeys);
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
      case "invalid": {
        if (envelope.id !== null) {
          const key = JSON.stringify(envelope.id);
          if (activeIds.has(key)) {
            void send(jsonRpcError(null, envelope.code, envelope.message));
          } else {
            activeIds.add(key);
            void sendOwned(jsonRpcError(envelope.id, envelope.code, envelope.message), [key]);
          }
        } else {
          void send(jsonRpcError(null, envelope.code, envelope.message));
        }
        return;
      }
      case "request": {
        const key = JSON.stringify(envelope.id);
        if (activeIds.has(key)) {
          void send(jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Duplicate request id"));
          return;
        }
        activeIds.add(key);
        if (!admits(1)) {
          void sendOwned(jsonRpcError(envelope.id, SERVER_BUSY_CODE, "Server busy"), [key]);
          return;
        }
        const tracked = trackReserved(message, envelope.id, key);
        queue.push({
          item: tracked,
          settle: async (response) => {
            if (response !== undefined) {
              await sendOwned(response, [tracked.key]);
            } else {
              activeIds.delete(tracked.key);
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

  const iterator = options.input[Symbol.asyncIterator]();
  let readFailure: { readonly value: unknown } | undefined;

  for (;;) {
    await waitForOutputCapacity();
    if (transportState.writeError !== undefined) {
      if (typeof iterator.return === "function") {
        void Promise.resolve()
          .then(() => iterator.return?.())
          .catch(() => {});
      }
      break;
    }

    const nextPromise = iterator.next();
    const outcome = await Promise.race([
      nextPromise.then(
        (step) => ({ kind: "step" as const, step }),
        (error: unknown) => ({ kind: "read_error" as const, error }),
      ),
      fatalSignal.then(() => ({ kind: "fatal" as const })),
    ]);

    if (outcome.kind === "fatal") {
      // Prevent unhandled rejection if the pending read later rejects, and request close.
      void nextPromise.catch(() => {});
      if (typeof iterator.return === "function") {
        void Promise.resolve()
          .then(() => iterator.return?.())
          .catch(() => {});
      }
      break;
    }
    if (outcome.kind === "read_error") {
      readFailure = { value: outcome.error };
      break;
    }
    if (outcome.step.done) {
      break;
    }

    const chunk = outcome.step.value;
    buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (discarding) {
        discarding = false;
      } else {
        await waitForOutputCapacity();
        if (transportState.writeError !== undefined) {
          break;
        }
        accept(line);
      }
      newline = buffer.indexOf("\n");
    }
    if (transportState.writeError !== undefined) {
      if (typeof iterator.return === "function") {
        void Promise.resolve()
          .then(() => iterator.return?.())
          .catch(() => {});
      }
      break;
    }
    if (tooLarge(buffer)) {
      if (!discarding) {
        void send(jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Message too large"));
      }
      buffer = "";
      discarding = true;
    }
  }

  const currentWriteError = (): { readonly value: unknown } | undefined => transportState.writeError;

  const initialFailure = currentWriteError();
  if (initialFailure !== undefined) {
    throw initialFailure.value;
  }

  buffer += decoder.decode();
  if (!discarding && readFailure === undefined) {
    await waitForOutputCapacity();
    if (currentWriteError() === undefined) {
      accept(buffer);
    }
  }

  while (pending.size > 0 && currentWriteError() === undefined) {
    await Promise.race([Promise.race(pending), fatalSignal]);
  }
  const drainFailure = currentWriteError();
  if (drainFailure !== undefined) {
    throw drainFailure.value;
  }
  await writeChain;
  const finalFailure = currentWriteError();
  if (finalFailure !== undefined) {
    throw finalFailure.value;
  }
  if (readFailure !== undefined) {
    throw readFailure.value;
  }
}

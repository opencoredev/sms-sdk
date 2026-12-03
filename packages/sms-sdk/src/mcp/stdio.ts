import { ConfigurationError } from "../core/errors.js";
import { isRecord } from "../core/http.js";
import {
  classifyJsonRpcEnvelope,
  encodeJsonRpcReply,
  isRequestId,
  JSON_RPC_ERROR_CODES,
  jsonRpcError,
  requireIntegerOption,
  type JsonRpcEnvelope,
  type JsonRpcId,
  type SmsMcpServer,
} from "./server.js";

type StdioWritableStreamBase = {
  write(chunk: string, callback?: (error?: Error | null) => void): boolean;
  on: {
    (event: "error", listener: (error: Error) => void): unknown;
    (event: "close", listener: () => void): unknown;
  };
  once(event: "drain", listener: () => void): unknown;
  readonly destroyed?: boolean;
  readonly closed?: boolean;
  readonly errored?: Error | null;
  readonly writableEnded?: boolean;
  readonly writableFinished?: boolean;
};

type StdioWritableStreamOff = {
  off: {
    (event: "drain", listener: () => void): unknown;
    (event: "close", listener: () => void): unknown;
    (event: "error", listener: (error: Error) => void): unknown;
  };
};

type StdioWritableStreamRemoveListener = {
  removeListener: {
    (event: "drain", listener: () => void): unknown;
    (event: "close", listener: () => void): unknown;
    (event: "error", listener: (error: Error) => void): unknown;
  };
};

/**
 * Minimal structural subset of a Node/Bun writable stream (such as
 * `process.stdout`) accepted by {@link createStdioLineWriter}. Requires either
 * `off` or `removeListener` so listeners can be detached cleanly.
 */
export type StdioWritableStream = StdioWritableStreamBase &
  (StdioWritableStreamOff | StdioWritableStreamRemoveListener);

/** Options for {@link createStdioLineWriter}. */
export type StdioLineWriterOptions = {
  /**
   * Optional callback invoked once on the first terminal stream or write error
   * (for example to destroy `process.stdin` on `EPIPE`).
   */
  readonly onError?: (error: Error) => void;
};

/**
 * Backpressure- and error-aware writer returned by
 * {@link createStdioLineWriter} for {@link serveSmsMcpStdio}.
 */
export type StdioLineWriter = ((line: string) => Promise<void>) & {
  /** Detaches stream listeners once any pending write errors have cleared. */
  readonly dispose: () => void;
  /** First terminal stream or write error observed by this writer, if any. */
  readonly error: () => Error | undefined;
};

function toStreamError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function detachDrainListener(stream: StdioWritableStream, listener: () => void): void {
  if ("off" in stream && typeof stream.off === "function") {
    stream.off("drain", listener);
  } else if ("removeListener" in stream && typeof stream.removeListener === "function") {
    stream.removeListener("drain", listener);
  }
}

function detachCloseListener(stream: StdioWritableStream, listener: () => void): void {
  if ("off" in stream && typeof stream.off === "function") {
    stream.off("close", listener);
  } else if ("removeListener" in stream && typeof stream.removeListener === "function") {
    stream.removeListener("close", listener);
  }
}

function detachErrorListener(stream: StdioWritableStream, listener: (error: Error) => void): void {
  if ("off" in stream && typeof stream.off === "function") {
    stream.off("error", listener);
  } else if ("removeListener" in stream && typeof stream.removeListener === "function") {
    stream.removeListener("error", listener);
  }
}

function isWritableClosed(stream: StdioWritableStream): boolean {
  return (
    stream.destroyed === true ||
    stream.closed === true ||
    stream.writableEnded === true ||
    stream.writableFinished === true
  );
}

/**
 * Wraps a Node/Bun writable stream (such as `process.stdout`) into a
 * backpressure-aware `write` callback for {@link serveSmsMcpStdio}. Waits for
 * both the write callback and `"drain"` when `stream.write` returns `false`,
 * treats premature `"close"` as a terminal write failure, keeps the `"error"`
 * listener attached until pending write callbacks and queued Node `"error"`
 * events have cleared, and exposes `dispose()` to detach cleanly.
 */
export function createStdioLineWriter(
  stream: StdioWritableStream,
  options?: StdioLineWriterOptions,
): StdioLineWriter {
  if (
    !isRecord(stream) ||
    typeof stream.write !== "function" ||
    typeof stream.on !== "function" ||
    typeof stream.once !== "function" ||
    (typeof (stream as { off?: unknown }).off !== "function" &&
      typeof (stream as { removeListener?: unknown }).removeListener !== "function")
  ) {
    throw new ConfigurationError(
      "createStdioLineWriter requires a writable stream with write, on, once, and off or removeListener methods.",
    );
  }
  if (options !== undefined && !isRecord(options)) {
    throw new ConfigurationError("createStdioLineWriter options must be an object.");
  }
  const onError = options?.onError;
  if (onError !== undefined && typeof onError !== "function") {
    throw new ConfigurationError("createStdioLineWriter onError must be a function.");
  }

  let terminalError: Error | undefined;
  let disposed = false;
  let streamClosed = isWritableClosed(stream);
  let emittedClose = false;
  let streamErrorEventSeen = false;
  let oneTurnErrorFallbackDone = false;
  let destructionRecheckSettled = false;
  let sawDestructionInProgress = false;
  let listenersAttached = true;
  let outstandingCallbacks = 0;
  let pendingErrorEmissions = 0;
  let fallbackDetachTimer: ReturnType<typeof setTimeout> | undefined;
  let destructionPollTimer: ReturnType<typeof setTimeout> | undefined;
  const pendingRejects = new Set<(error: Error) => void>();

  const clearTimers = (): void => {
    if (fallbackDetachTimer !== undefined) {
      clearTimeout(fallbackDetachTimer);
      fallbackDetachTimer = undefined;
    }
    if (destructionPollTimer !== undefined) {
      clearTimeout(destructionPollTimer);
      destructionPollTimer = undefined;
    }
  };

  const isDestroying = (): boolean => stream.destroyed === true && stream.closed === false;

  const scheduleOneTurnFallback = (): void => {
    if (fallbackDetachTimer !== undefined) {
      clearTimeout(fallbackDetachTimer);
    }
    fallbackDetachTimer = setTimeout(() => {
      fallbackDetachTimer = undefined;
      pendingErrorEmissions = 0;
      if (!isDestroying()) {
        oneTurnErrorFallbackDone = true;
        if (sawDestructionInProgress) {
          destructionRecheckSettled = true;
        }
      }
      detachStreamListenersIfReady();
    }, 0);
    // Do not keep the runtime alive solely to clear a deferred error guard.
    (fallbackDetachTimer as { unref?: () => void }).unref?.();
  };

  const scheduleDestructionRecheck = (): void => {
    if (destructionPollTimer !== undefined) {
      return;
    }
    destructionPollTimer = setTimeout(() => {
      destructionPollTimer = undefined;
      if (!disposed || !listenersAttached || emittedClose || streamErrorEventSeen) {
        detachStreamListenersIfReady();
        return;
      }
      if (isDestroying()) {
        scheduleDestructionRecheck();
        return;
      }
      // Destruction finished without emitting error or close yet; allow one turn
      // for any queued nextTick error/close event before releasing listeners.
      scheduleOneTurnFallback();
    }, 10);
    (destructionPollTimer as { unref?: () => void }).unref?.();
  };

  const detachStreamListenersIfReady = (): void => {
    if (!disposed || !listenersAttached) {
      return;
    }
    if (!emittedClose) {
      if (outstandingCallbacks > 0) {
        return;
      }
      if (pendingErrorEmissions > 0) {
        if (fallbackDetachTimer === undefined) {
          scheduleOneTurnFallback();
        }
        return;
      }
      if (isDestroying()) {
        sawDestructionInProgress = true;
        scheduleDestructionRecheck();
        return;
      }
      if (sawDestructionInProgress && !streamErrorEventSeen && !destructionRecheckSettled) {
        if (fallbackDetachTimer === undefined) {
          scheduleOneTurnFallback();
        }
        return;
      }
      if (
        stream.errored !== undefined &&
        stream.errored !== null &&
        !streamErrorEventSeen &&
        !oneTurnErrorFallbackDone
      ) {
        if (fallbackDetachTimer === undefined) {
          scheduleOneTurnFallback();
        }
        return;
      }
    }
    listenersAttached = false;
    clearTimers();
    detachErrorListener(stream, onStreamError);
    detachCloseListener(stream, onStreamClose);
  };

  const recordError = (rawError: unknown): Error => {
    const error = toStreamError(rawError);
    const first = terminalError === undefined;
    terminalError ??= error;
    const active = [...pendingRejects];
    pendingRejects.clear();
    for (const rejectPending of active) {
      rejectPending(terminalError);
    }
    if (first && onError !== undefined) {
      try {
        onError(terminalError);
      } catch {
        // Keep stream error propagation isolated from caller observer faults.
      }
    }
    return terminalError;
  };

  const onStreamError = (error: Error): void => {
    streamErrorEventSeen = true;
    if (pendingErrorEmissions > 0) {
      pendingErrorEmissions -= 1;
    }
    recordError(error);
    detachStreamListenersIfReady();
  };

  const onStreamClose = (): void => {
    emittedClose = true;
    streamClosed = true;
    if (pendingRejects.size > 0) {
      recordError(new Error("Writable stream closed before write completed."));
    }
    detachStreamListenersIfReady();
  };

  // Keep stream-level listeners active because Node invokes write(chunk, cb)
  // before emitting the stream's "error" event and can close without draining.
  stream.on("error", onStreamError);
  stream.on("close", onStreamClose);

  const writeLine = (chunk: string): Promise<void> => {
    if (terminalError !== undefined) {
      return Promise.reject(terminalError);
    }
    if (disposed) {
      return Promise.reject(new Error("Stdio line writer has been disposed."));
    }
    if (streamClosed || isWritableClosed(stream)) {
      streamClosed = true;
      return Promise.reject(recordError(new Error("Writable stream is closed.")));
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let writeDone = false;
      let needDrain = false;
      let drained = false;
      let checkingBackpressure = true;

      const cleanup = (): void => {
        if (needDrain) {
          detachDrainListener(stream, onDrain);
        }
        pendingRejects.delete(onPendingError);
      };
      const finish = (error?: Error | null): void => {
        if (settled) {
          return;
        }
        if (error) {
          settled = true;
          cleanup();
          reject(error);
          return;
        }
        if (writeDone && (!needDrain || drained)) {
          settled = true;
          cleanup();
          resolve();
        }
      };
      const onPendingError = (error: Error): void => {
        finish(error);
      };
      const onDrain = (): void => {
        drained = true;
        finish();
      };

      pendingRejects.add(onPendingError);
      outstandingCallbacks += 1;
      let callbackSettled = false;
      let ok = false;
      try {
        ok = stream.write(chunk, (error) => {
          if (!callbackSettled) {
            callbackSettled = true;
            outstandingCallbacks = Math.max(0, outstandingCallbacks - 1);
          }
          writeDone = true;
          if (error) {
            // Node frequently emits the matching stream "error" event on nextTick
            // or after async _destroy; hold the error listener across it.
            pendingErrorEmissions += 1;
            scheduleOneTurnFallback();
            finish(recordError(error));
          } else if (!checkingBackpressure && !settled) {
            if (needDrain && !drained && (streamClosed || isWritableClosed(stream))) {
              streamClosed = true;
              finish(recordError(new Error("Writable stream closed before write completed.")));
            } else {
              finish();
            }
          }
          detachStreamListenersIfReady();
        });
      } catch (thrown) {
        if (!callbackSettled) {
          callbackSettled = true;
          outstandingCallbacks = Math.max(0, outstandingCallbacks - 1);
        }
        checkingBackpressure = false;
        finish(recordError(thrown));
        detachStreamListenersIfReady();
        return;
      }
      checkingBackpressure = false;
      if (!settled && !ok) {
        if (streamClosed || isWritableClosed(stream)) {
          streamClosed = true;
          finish(recordError(new Error("Writable stream closed before write completed.")));
          return;
        }
        needDrain = true;
        stream.once("drain", onDrain);
      }
      finish();
    });
  };

  const writer = Object.assign(writeLine, {
    dispose: (): void => {
      if (disposed) {
        return;
      }
      disposed = true;
      const disposedError = new Error("Stdio line writer has been disposed.");
      const active = [...pendingRejects];
      pendingRejects.clear();
      for (const rejectPending of active) {
        rejectPending(disposedError);
      }
      detachStreamListenersIfReady();
    },
    error: (): Error | undefined => terminalError,
  });

  return writer;
}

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
  readonly isInitialize: boolean;
  readonly onSettled?: () => void;
};

type Work =
  | {
      readonly kind: "request";
      readonly item: Tracked;
      readonly settle: (response: Record<string, unknown> | undefined) => Promise<void>;
    }
  | {
      readonly kind: "notification";
      readonly message: unknown;
      readonly controller: AbortController;
      readonly onDone?: () => Promise<void>;
    };

type TransportState = {
  writeError: { readonly value: unknown } | undefined;
};

function parseJsonLine(line: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(line) };
  } catch {
    return { ok: false };
  }
}

function concatChunks(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 1 && chunks[0] !== undefined) {
    return chunks[0];
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of chunks) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function collectBatchRequestKeys(message: readonly unknown[]): Set<string> {
  const keys = new Set<string>();
  for (const item of message) {
    if (Array.isArray(item)) {
      continue;
    }
    const envelope = classifyJsonRpcEnvelope(item);
    if (envelope.kind === "request") {
      keys.add(JSON.stringify(envelope.id));
    }
  }
  return keys;
}

function extractNegotiatedProtocolVersionFromWire(id: JsonRpcId, wire: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(wire);
    if (!isRecord(parsed) || parsed["jsonrpc"] !== "2.0" || parsed["id"] !== id) {
      return undefined;
    }
    if (Object.hasOwn(parsed, "error") || !Object.hasOwn(parsed, "result")) {
      return undefined;
    }
    const result = parsed["result"];
    if (!isRecord(result)) {
      return undefined;
    }
    const version = result["protocolVersion"];
    return typeof version === "string" ? version : undefined;
  } catch {
    return undefined;
  }
}

type StdioOutputQueue = {
  readonly notifyCapacity: () => void;
  readonly waitForReadCapacity: () => Promise<void>;
  readonly enqueueWrite: (serialize: () => string, ownedKeys?: readonly string[]) => Promise<void>;
  readonly send: (message: unknown) => Promise<void>;
  readonly sendOwned: (message: unknown, ownedKeys: readonly string[]) => Promise<void>;
  readonly drainWrites: () => Promise<void>;
};

function createStdioOutputQueue(
  write: (line: string) => void | Promise<void>,
  maxPendingWrites: number,
  transportState: TransportState,
  releaseIds: (keys: readonly string[]) => void,
  onWriteFailure: (error: unknown) => void,
): StdioOutputQueue {
  let writeChain: Promise<void> = Promise.resolve();
  let pendingWrites = 0;
  const writeSlotWaiters: Array<(acquired: boolean) => void> = [];
  const readCapacityWaiters: Array<() => void> = [];

  const notifyCapacity = (): void => {
    if (transportState.writeError !== undefined) {
      for (const resolve of writeSlotWaiters.splice(0, writeSlotWaiters.length)) {
        resolve(false);
      }
      for (const wake of readCapacityWaiters.splice(0, readCapacityWaiters.length)) {
        wake();
      }
      return;
    }
    // Hand freed output slots directly to waiting writers in FIFO order, claiming
    // pendingWrites synchronously in the same turn so concurrent writers never
    // claim the same slot.
    while (pendingWrites < maxPendingWrites && writeSlotWaiters.length > 0) {
      pendingWrites += 1;
      const grant = writeSlotWaiters.shift();
      grant?.(true);
    }
    if (pendingWrites < maxPendingWrites && readCapacityWaiters.length > 0) {
      for (const wake of readCapacityWaiters.splice(0, readCapacityWaiters.length)) {
        wake();
      }
    }
  };

  const acquireWriteSlot = (): Promise<boolean> => {
    if (transportState.writeError !== undefined) {
      return Promise.resolve(false);
    }
    if (pendingWrites < maxPendingWrites) {
      pendingWrites += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      writeSlotWaiters.push(resolve);
    });
  };

  const waitForReadCapacity = async (): Promise<void> => {
    while (pendingWrites >= maxPendingWrites && transportState.writeError === undefined) {
      await new Promise<void>((resolve) => {
        readCapacityWaiters.push(resolve);
      });
    }
  };

  const enqueueWrite = (serialize: () => string, ownedKeys: readonly string[] = []): Promise<void> => {
    const runWithSlot = (): Promise<void> => {
      let frame: string;
      try {
        frame = serialize();
      } catch {
        pendingWrites -= 1;
        notifyCapacity();
        releaseIds(ownedKeys);
        return Promise.resolve();
      }
      const next = writeChain
        .then(async () => {
          if (transportState.writeError !== undefined) {
            return;
          }
          try {
            await write(frame);
          } catch (error) {
            onWriteFailure(error);
          }
        })
        .finally(() => {
          pendingWrites -= 1;
          notifyCapacity();
          releaseIds(ownedKeys);
        });
      writeChain = next;
      return next;
    };

    if (transportState.writeError !== undefined) {
      releaseIds(ownedKeys);
      return Promise.resolve();
    }
    if (pendingWrites < maxPendingWrites) {
      pendingWrites += 1;
      return runWithSlot();
    }
    return acquireWriteSlot().then((acquired) => {
      if (!acquired) {
        releaseIds(ownedKeys);
        return;
      }
      return runWithSlot();
    });
  };

  return {
    notifyCapacity,
    waitForReadCapacity,
    enqueueWrite,
    send: (message: unknown) => enqueueWrite(() => `${JSON.stringify(message)}\n`),
    sendOwned: (message: unknown, ownedKeys: readonly string[]) =>
      enqueueWrite(() => `${JSON.stringify(message)}\n`, ownedKeys),
    drainWrites: () => writeChain,
  };
}

type StdioDispatcher = {
  readonly acceptLine: (line: string) => void;
  readonly releaseIds: (keys: readonly string[]) => void;
  readonly abortAll: (error: unknown) => void;
  readonly drain: () => Promise<void>;
};

function createStdioDispatcher(
  server: SmsMcpServer,
  getOutput: () => StdioOutputQueue,
  maxInFlight: number,
  maxQueued: number,
  transportState: TransportState,
): StdioDispatcher {
  const activeIds = new Set<string>();
  const controllers = new Map<string, AbortController>();
  const notificationControllers = new Set<AbortController>();
  const queue: Work[] = [];
  const pendingInits = new Set<Promise<void>>();
  const deferredBatches = new Set<{ readonly requestKeys: ReadonlySet<string>; readonly cancelledKeys: Set<string> }>();
  let inFlight = 0;
  let pendingDeferred = 0;
  let deferredBatchChain: Promise<void> = Promise.resolve();
  let negotiatedProtocolVersion: string | undefined;
  let onDrainComplete: (() => void) | undefined;

  const checkDrain = (): void => {
    if (inFlight === 0 && queue.length === 0 && pendingDeferred === 0 && onDrainComplete !== undefined) {
      const done = onDrainComplete;
      onDrainComplete = undefined;
      done();
    }
  };

  const releaseIds = (keys: readonly string[]): void => {
    for (const key of keys) {
      activeIds.delete(key);
    }
  };

  const cancelNotification = (params: Record<string, unknown>, includeDeferred: boolean): void => {
    const requestId = Object.hasOwn(params, "requestId") ? params["requestId"] : undefined;
    if (isRequestId(requestId)) {
      const key = JSON.stringify(requestId);
      controllers.get(key)?.abort();
      if (includeDeferred) {
        for (const batch of deferredBatches) {
          if (batch.requestKeys.has(key)) {
            batch.cancelledKeys.add(key);
          }
        }
      }
    }
  };

  const trackReserved = (message: unknown, id: JsonRpcId, key: string, isInitialize: boolean): Tracked => {
    const controller = new AbortController();
    controllers.set(key, controller);
    if (!isInitialize) {
      return { message, id, controller, key, isInitialize: false };
    }
    let resolveInit!: () => void;
    const initPromise = new Promise<void>((resolve) => {
      resolveInit = resolve;
    });
    pendingInits.add(initPromise);
    let settled = false;
    const onSettled = (): void => {
      if (settled) return;
      settled = true;
      pendingInits.delete(initPromise);
      resolveInit();
    };
    // Settle negotiation wait immediately on cancellation even if initialize is still queued behind another request.
    controller.signal.addEventListener("abort", onSettled, { once: true });
    return { message, id, controller, key, isInitialize: true, onSettled };
  };

  const recordNegotiatedFromWire = (id: JsonRpcId, wire: string): void => {
    const version = extractNegotiatedProtocolVersionFromWire(id, wire);
    if (version !== undefined) {
      negotiatedProtocolVersion = version;
    }
  };

  const answer = async (item: Tracked): Promise<Record<string, unknown> | undefined> => {
    try {
      if (item.controller.signal.aborted || transportState.writeError !== undefined) {
        return undefined;
      }
      const response = await server.handle(item.message, { signal: item.controller.signal });
      if (item.controller.signal.aborted || transportState.writeError !== undefined) {
        return undefined;
      }
      if (!isRecord(response)) {
        return jsonRpcError(item.id, JSON_RPC_ERROR_CODES.internalError, "Internal error");
      }
      return response;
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
  };

  const pump = (): void => {
    while (inFlight < maxInFlight && transportState.writeError === undefined) {
      const work = queue.shift();
      if (work === undefined) {
        return;
      }
      inFlight += 1;
      void (async () => {
        try {
          if (work.kind === "request") {
            const response = await answer(work.item);
            await work.settle(response);
          } else {
            try {
              await Promise.resolve();
              if (!work.controller.signal.aborted && transportState.writeError === undefined) {
                await server.handle(work.message, { signal: work.controller.signal });
              }
            } catch {
              // Notifications never emit JSON-RPC replies even when a custom handler throws.
            } finally {
              notificationControllers.delete(work.controller);
            }
            if (work.onDone !== undefined) {
              await work.onDone();
            }
          }
        } catch {
          // Handler rejections become -32603 replies and writer failures route to failTransport.
        } finally {
          inFlight -= 1;
          pump();
          checkDrain();
        }
      })();
    }
  };

  const admits = (count: number): boolean => queue.length + count - Math.max(0, maxInFlight - inFlight) <= maxQueued;

  const classifyBatchItem = (
    raw: unknown,
  ):
    | { readonly kind: "none" }
    | { readonly kind: "notification"; readonly raw: unknown }
    | { readonly kind: "invalid"; readonly id: JsonRpcId | null; readonly code: number; readonly message: string }
    | { readonly kind: "request"; readonly id: JsonRpcId; readonly method: string; readonly raw: unknown } => {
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
          cancelNotification(envelope.params, false);
          return { kind: "none" };
        }
        return { kind: "notification", raw };
      case "response":
      case "ignored":
        return { kind: "none" };
      case "invalid":
        return { kind: "invalid", id: envelope.id, code: envelope.code, message: envelope.message };
      case "request":
        return { kind: "request", id: envelope.id, method: envelope.method, raw };
      default: {
        const _exhaustive: never = envelope;
        return _exhaustive;
      }
    }
  };

  const dispatchBatchArray = (message: readonly unknown[], preCancelledKeys?: ReadonlySet<string>): void => {
    const output = getOutput();
    if (transportState.writeError !== undefined) {
      return;
    }
    if (negotiatedProtocolVersion === "2025-06-18") {
      void output.send(
        jsonRpcError(
          null,
          JSON_RPC_ERROR_CODES.invalidRequest,
          "Batch requests are not supported in MCP protocol version 2025-06-18",
        ),
      );
      return;
    }
    if (message.length === 0) {
      void output.send(jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Invalid Request"));
      return;
    }

    const classified = message.map(classifyBatchItem);
    const responses: (Record<string, unknown> | undefined)[] = Array.from({ length: classified.length });
    const preEncodedReplies: (string | undefined)[] = Array.from({ length: classified.length });
    const slotFallbackIds: (JsonRpcId | null)[] = Array.from<JsonRpcId | null>({ length: classified.length }).fill(null);
    type BatchWorkEntry =
      | {
          readonly kind: "request";
          readonly index: number;
          readonly id: JsonRpcId;
          readonly method: string;
          readonly key: string;
          readonly raw: unknown;
        }
      | { readonly kind: "notification"; readonly raw: unknown };
    const executable: BatchWorkEntry[] = [];
    const batchOwnedKeys: string[] = [];
    const cancelledInBatch = new Set<string>();

    for (const [index, entry] of classified.entries()) {
      if (entry.kind === "none") {
        responses[index] = undefined;
        continue;
      }
      if (entry.kind === "notification") {
        responses[index] = undefined;
        executable.push({ kind: "notification", raw: entry.raw });
        continue;
      }
      if (entry.kind === "invalid") {
        if (entry.id !== null) {
          const key = JSON.stringify(entry.id);
          if (activeIds.has(key) || cancelledInBatch.has(key)) {
            responses[index] = jsonRpcError(null, entry.code, entry.message);
          } else {
            activeIds.add(key);
            batchOwnedKeys.push(key);
            slotFallbackIds[index] = entry.id;
            responses[index] = jsonRpcError(entry.id, entry.code, entry.message);
          }
        } else {
          responses[index] = jsonRpcError(null, entry.code, entry.message);
        }
        continue;
      }
      const key = JSON.stringify(entry.id);
      if (activeIds.has(key) || cancelledInBatch.has(key)) {
        responses[index] = jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Duplicate request id");
      } else if (preCancelledKeys?.has(key) === true) {
        cancelledInBatch.add(key);
        responses[index] = undefined;
      } else {
        activeIds.add(key);
        batchOwnedKeys.push(key);
        slotFallbackIds[index] = entry.id;
        executable.push({ kind: "request", index, id: entry.id, method: entry.method, key, raw: entry.raw });
      }
    }

    if (executable.length === 0) {
      const answered = responses.filter((entry): entry is Record<string, unknown> => entry !== undefined);
      if (answered.length > 0) {
        void output.sendOwned(answered, batchOwnedKeys);
      } else {
        releaseIds(batchOwnedKeys);
      }
      return;
    }

    if (!admits(executable.length)) {
      for (const item of executable) {
        if (item.kind === "request") {
          responses[item.index] = jsonRpcError(item.id, SERVER_BUSY_CODE, "Server busy");
        }
      }
      const answered = responses.filter((entry): entry is Record<string, unknown> => entry !== undefined);
      if (answered.length > 0) {
        void output.sendOwned(answered, batchOwnedKeys);
      } else {
        releaseIds(batchOwnedKeys);
      }
      return;
    }

    let remaining = executable.length;
    const finishBatchSlot = async (): Promise<void> => {
      remaining -= 1;
      if (remaining > 0) return;
      const answeredEntries: Array<{
        readonly response: Record<string, unknown>;
        readonly preEncoded: string | undefined;
        readonly fallbackId: JsonRpcId | null;
      }> = [];
      for (let i = 0; i < responses.length; i += 1) {
        const itemResponse = responses[i];
        if (itemResponse !== undefined) {
          answeredEntries.push({
            response: itemResponse,
            preEncoded: preEncodedReplies[i],
            fallbackId: slotFallbackIds[i] ?? null,
          });
        }
      }
      if (answeredEntries.length > 0) {
        await output.enqueueWrite(() => {
          const parts = answeredEntries.map(
            (entry) => entry.preEncoded ?? encodeJsonRpcReply(entry.response, entry.fallbackId),
          );
          return `[${parts.join(",")}]\n`;
        }, batchOwnedKeys);
      } else {
        releaseIds(batchOwnedKeys);
      }
    };

    for (const entry of executable) {
      if (entry.kind === "notification") {
        const controller = new AbortController();
        notificationControllers.add(controller);
        queue.push({
          kind: "notification",
          message: entry.raw,
          controller,
          onDone: finishBatchSlot,
        });
      } else {
        const tracked = trackReserved(entry.raw, entry.id, entry.key, entry.method === "initialize");
        queue.push({
          kind: "request",
          item: tracked,
          settle: async (response) => {
            if (tracked.isInitialize) {
              if (response !== undefined) {
                const wire = encodeJsonRpcReply(response, entry.id);
                preEncodedReplies[entry.index] = wire;
                recordNegotiatedFromWire(entry.id, wire);
              }
              tracked.onSettled?.();
            }
            responses[entry.index] = response;
            await finishBatchSlot();
          },
        });
      }
    }
    pump();
  };

  const acceptBatchArray = (message: readonly unknown[]): void => {
    // If an initialize request is still settling, defer array dispatch until
    // the negotiated protocol version is known without blocking stdin reads
    // (so notifications/cancelled frames still arrive immediately).
    if (pendingInits.size === 0 && pendingDeferred === 0) {
      dispatchBatchArray(message);
      return;
    }
    if (pendingDeferred >= Math.max(1, maxQueued)) {
      void getOutput().send(jsonRpcError(null, SERVER_BUSY_CODE, "Server busy"));
      return;
    }
    pendingDeferred += 1;
    const deferredRecord = {
      requestKeys: collectBatchRequestKeys(message),
      cancelledKeys: new Set<string>(),
    };
    deferredBatches.add(deferredRecord);
    const waitForInits = Promise.all(pendingInits);
    deferredBatchChain = deferredBatchChain
      .then(() => waitForInits)
      .then(() => {
        deferredBatches.delete(deferredRecord);
        try {
          dispatchBatchArray(message, deferredRecord.cancelledKeys);
        } finally {
          pendingDeferred -= 1;
          checkDrain();
        }
      });
  };

  const acceptSingleMessage = (message: unknown): void => {
    const output = getOutput();
    const envelope = classifyJsonRpcEnvelope(message);
    switch (envelope.kind) {
      case "notification": {
        if (envelope.method === "notifications/cancelled") {
          cancelNotification(envelope.params, true);
          return;
        }
        if (!admits(1)) {
          return;
        }
        const controller = new AbortController();
        notificationControllers.add(controller);
        queue.push({ kind: "notification", message, controller });
        pump();
        return;
      }
      case "response":
      case "ignored":
        return;
      case "invalid": {
        if (envelope.id !== null) {
          const key = JSON.stringify(envelope.id);
          if (activeIds.has(key)) {
            void output.send(jsonRpcError(null, envelope.code, envelope.message));
          } else {
            activeIds.add(key);
            void output.sendOwned(jsonRpcError(envelope.id, envelope.code, envelope.message), [key]);
          }
        } else {
          void output.send(jsonRpcError(null, envelope.code, envelope.message));
        }
        return;
      }
      case "request": {
        const key = JSON.stringify(envelope.id);
        if (activeIds.has(key)) {
          void output.send(jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Duplicate request id"));
          return;
        }
        activeIds.add(key);
        if (!admits(1)) {
          void output.sendOwned(jsonRpcError(envelope.id, SERVER_BUSY_CODE, "Server busy"), [key]);
          return;
        }
        const tracked = trackReserved(message, envelope.id, key, envelope.method === "initialize");
        queue.push({
          kind: "request",
          item: tracked,
          settle: async (response) => {
            if (response !== undefined) {
              try {
                await output.enqueueWrite(() => {
                  const wire = encodeJsonRpcReply(response, tracked.id);
                  if (tracked.isInitialize) {
                    recordNegotiatedFromWire(tracked.id, wire);
                    tracked.onSettled?.();
                  }
                  return `${wire}\n`;
                }, [tracked.key]);
              } finally {
                tracked.onSettled?.();
              }
            } else {
              activeIds.delete(tracked.key);
              tracked.onSettled?.();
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
  };

  return {
    acceptLine: (line: string): void => {
      if (transportState.writeError !== undefined || line.trim() === "") {
        return;
      }
      const parsed = parseJsonLine(line);
      if (!parsed.ok) {
        void getOutput().send(jsonRpcError(null, JSON_RPC_ERROR_CODES.parseError, "Parse error"));
        return;
      }
      if (Array.isArray(parsed.value)) {
        acceptBatchArray(parsed.value);
      } else {
        acceptSingleMessage(parsed.value);
      }
    },
    releaseIds,
    abortAll: (error: unknown): void => {
      for (const work of queue.splice(0, queue.length)) {
        if (work.kind === "request") {
          work.item.controller.abort(error);
          work.item.onSettled?.();
          controllers.delete(work.item.key);
        } else {
          work.controller.abort(error);
          notificationControllers.delete(work.controller);
        }
      }
      for (const controller of controllers.values()) {
        controller.abort(error);
      }
      for (const controller of notificationControllers) {
        controller.abort(error);
      }
      controllers.clear();
      notificationControllers.clear();
      deferredBatches.clear();
      activeIds.clear();
      const drain = onDrainComplete;
      onDrainComplete = undefined;
      drain?.();
    },
    drain: async (): Promise<void> => {
      if ((inFlight > 0 || queue.length > 0 || pendingDeferred > 0) && transportState.writeError === undefined) {
        await new Promise<void>((resolve) => {
          if ((inFlight === 0 && queue.length === 0 && pendingDeferred === 0) || transportState.writeError !== undefined) {
            resolve();
            return;
          }
          onDrainComplete = resolve;
        });
      }
    },
  };
}

type StdioLineFramer = {
  readonly feedChunk: (chunk: Uint8Array | string) => Promise<void>;
  readonly flushEof: () => Promise<void>;
};

function createStdioLineFramer(
  maxBytes: number,
  output: StdioOutputQueue,
  onLine: (line: string) => void,
  transportState: TransportState,
): StdioLineFramer {
  const encoder = new TextEncoder();
  const fatalDecoder = new TextDecoder("utf-8", { fatal: true });
  let lineChunks: Uint8Array[] = [];
  let lineBytes = 0;
  let lineInvalidUtf8 = false;
  let pendingHighSurrogate = "";
  let discarding = false;

  const flushLine = async (): Promise<void> => {
    const chunks = lineChunks;
    const total = lineBytes;
    const invalidUtf8 = lineInvalidUtf8 || pendingHighSurrogate.length > 0;
    lineChunks = [];
    lineBytes = 0;
    lineInvalidUtf8 = false;
    pendingHighSurrogate = "";

    if (total === 0 && !invalidUtf8) {
      return;
    }
    await output.waitForReadCapacity();
    if (transportState.writeError !== undefined) {
      return;
    }
    if (invalidUtf8) {
      void output.send(jsonRpcError(null, JSON_RPC_ERROR_CODES.parseError, "Parse error"));
      return;
    }
    let decoded: string;
    try {
      decoded = fatalDecoder.decode(concatChunks(chunks, total));
    } catch {
      void output.send(jsonRpcError(null, JSON_RPC_ERROR_CODES.parseError, "Parse error"));
      return;
    }
    onLine(decoded);
  };

  const processBytes = async (bytes: Uint8Array, segmentInvalid: boolean): Promise<void> => {
    let offset = 0;
    while (offset < bytes.byteLength && transportState.writeError === undefined) {
      const nl = bytes.indexOf(0x0a, offset);
      if (nl === -1) {
        const tail = bytes.subarray(offset);
        if (!discarding) {
          if (lineBytes + tail.byteLength > maxBytes) {
            lineChunks = [];
            lineBytes = 0;
            lineInvalidUtf8 = false;
            discarding = true;
            await output.waitForReadCapacity();
            if (transportState.writeError === undefined) {
              void output.send(jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Message too large"));
            }
          } else {
            if (segmentInvalid) {
              lineInvalidUtf8 = true;
            }
            lineChunks.push(new Uint8Array(tail));
            lineBytes += tail.byteLength;
          }
        }
        break;
      }

      const segment = bytes.subarray(offset, nl);
      offset = nl + 1;

      if (discarding) {
        discarding = false;
        lineChunks = [];
        lineBytes = 0;
        lineInvalidUtf8 = false;
        continue;
      }

      if (lineBytes + segment.byteLength > maxBytes) {
        lineChunks = [];
        lineBytes = 0;
        lineInvalidUtf8 = false;
        await output.waitForReadCapacity();
        if (transportState.writeError === undefined) {
          void output.send(jsonRpcError(null, JSON_RPC_ERROR_CODES.invalidRequest, "Message too large"));
        }
        continue;
      }

      if (segmentInvalid) {
        lineInvalidUtf8 = true;
      }
      if (segment.byteLength > 0) {
        lineChunks.push(new Uint8Array(segment));
        lineBytes += segment.byteLength;
      }
      await flushLine();
    }
  };

  return {
    feedChunk: async (rawChunk: Uint8Array | string): Promise<void> => {
      if (typeof rawChunk === "string") {
        let text = pendingHighSurrogate + rawChunk;
        pendingHighSurrogate = "";
        let trailingHighSurrogate = "";
        if (text.length > 0) {
          const lastCode = text.charCodeAt(text.length - 1);
          if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
            trailingHighSurrogate = text.slice(-1);
            text = text.slice(0, -1);
          }
        }
        if (text.length > 0) {
          if (hasLoneSurrogate(text)) {
            const parts = text.split("\n");
            for (let i = 0; i < parts.length && transportState.writeError === undefined; i += 1) {
              const part = parts[i] ?? "";
              const partInvalid = hasLoneSurrogate(part);
              const encoded = encoder.encode(i < parts.length - 1 ? `${part}\n` : part);
              await processBytes(encoded, partInvalid);
            }
          } else {
            await processBytes(encoder.encode(text), false);
          }
        }
        pendingHighSurrogate = discarding ? "" : trailingHighSurrogate;
        return;
      }

      if (rawChunk.byteLength === 0) {
        return;
      }
      if (pendingHighSurrogate.length > 0) {
        pendingHighSurrogate = "";
        if (!discarding) {
          lineInvalidUtf8 = true;
        }
      }
      await processBytes(rawChunk, false);
    },
    flushEof: async (): Promise<void> => {
      if (!discarding) {
        await flushLine();
      }
    },
  };
}

/**
 * Serves an {@link SmsMcpServer} over newline-delimited JSON on stdio.
 * Stdout carries protocol frames only. Requests run concurrently up to
 * `maxInFlight`, outgoing writes honor async backpressure with a bounded output
 * budget, write failures terminate immediately, validated
 * `notifications/cancelled` notifications abort matching queued or active
 * requests, and JSON-RPC batches are rejected after negotiating protocol
 * version `2025-06-18`.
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

  const transportState: TransportState = { writeError: undefined };
  let onFatalWake: (() => void) | undefined;
  let output!: StdioOutputQueue;

  const dispatcher = createStdioDispatcher(server, () => output, maxInFlight, maxQueued, transportState);
  const failTransport = (error: unknown): void => {
    if (transportState.writeError !== undefined) {
      return;
    }
    transportState.writeError = { value: error };
    dispatcher.abortAll(error);
    output.notifyCapacity();
    const wake = onFatalWake;
    onFatalWake = undefined;
    wake?.();
  };
  output = createStdioOutputQueue(
    (frame) => options.write(frame),
    maxPendingWrites,
    transportState,
    dispatcher.releaseIds,
    failTransport,
  );
  const framer = createStdioLineFramer(maxBytes, output, dispatcher.acceptLine, transportState);

  const iterator = options.input[Symbol.asyncIterator]();
  const closeIterator = (): void => {
    if (typeof iterator.return === "function") {
      void Promise.resolve()
        .then(() => iterator.return?.())
        .catch(() => {});
    }
  };
  let readFailure: { readonly value: unknown } | undefined;

  type ReadStepOutcome =
    | { readonly kind: "step"; readonly step: IteratorResult<Uint8Array | string> }
    | { readonly kind: "read_error"; readonly error: unknown }
    | { readonly kind: "fatal" };

  const readNext = (): Promise<ReadStepOutcome> =>
    new Promise<ReadStepOutcome>((resolve) => {
      if (transportState.writeError !== undefined) {
        resolve({ kind: "fatal" });
        return;
      }
      let settled = false;
      const settle = (outcome: ReadStepOutcome): void => {
        if (settled) return;
        settled = true;
        onFatalWake = undefined;
        resolve(outcome);
      };
      onFatalWake = () => settle({ kind: "fatal" });
      let nextPromise: Promise<IteratorResult<Uint8Array | string>>;
      try {
        nextPromise = Promise.resolve(iterator.next());
      } catch (error) {
        settle({ kind: "read_error", error });
        return;
      }
      void nextPromise.then(
        (step) => settle({ kind: "step", step }),
        (error: unknown) => settle({ kind: "read_error", error }),
      );
    });

  for (;;) {
    await output.waitForReadCapacity();
    if (transportState.writeError !== undefined) {
      closeIterator();
      break;
    }

    const outcome = await readNext();
    if (outcome.kind === "fatal") {
      closeIterator();
      break;
    }
    if (outcome.kind === "read_error") {
      readFailure = { value: outcome.error };
      break;
    }
    if (outcome.step.done) {
      break;
    }

    await framer.feedChunk(outcome.step.value);
    if (transportState.writeError !== undefined) {
      closeIterator();
      break;
    }
  }

  const currentWriteError = (): { readonly value: unknown } | undefined => transportState.writeError;
  const initialFailure = currentWriteError();
  if (initialFailure !== undefined) {
    throw initialFailure.value;
  }

  if (readFailure === undefined) {
    await framer.flushEof();
  }

  await dispatcher.drain();
  const drainFailure = currentWriteError();
  if (drainFailure !== undefined) {
    throw drainFailure.value;
  }
  await output.drainWrites();
  const finalFailure = currentWriteError();
  if (finalFailure !== undefined) {
    throw finalFailure.value;
  }
  if (readFailure !== undefined) {
    throw readFailure.value;
  }
}

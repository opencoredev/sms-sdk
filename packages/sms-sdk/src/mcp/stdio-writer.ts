import { ConfigurationError } from "../core/errors.js";
import { isRecord } from "../core/http.js";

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

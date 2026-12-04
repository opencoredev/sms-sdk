import { ConfigurationError } from "../core/errors.js";
import { isRecord } from "../core/http.js";

type StreamEvent = "drain" | "close" | "error";
type DetachListener = (event: StreamEvent, listener: (error: Error) => void) => unknown;

/**
 * Minimal structural subset of a Node/Bun writable stream (such as
 * `process.stdout`) accepted by {@link createStdioLineWriter}. Requires either
 * `off` or `removeListener` so listeners can be detached cleanly.
 */
export type StdioWritableStream = {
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
} & ({ off: DetachListener } | { removeListener: DetachListener });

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
  /** Rejects pending writes and detaches stream listeners. */
  readonly dispose: () => void;
  /** First terminal stream or write error observed by this writer, if any. */
  readonly error: () => Error | undefined;
};

function isWritableClosed(stream: StdioWritableStream): boolean {
  return stream.destroyed === true || stream.closed === true || stream.writableEnded === true;
}

/**
 * Wraps a Node/Bun writable stream (such as `process.stdout`) into a
 * backpressure-aware `write` callback for {@link serveSmsMcpStdio}. Each write
 * resolves once its callback has fired and, when `stream.write` returned
 * `false`, once `"drain"` has fired. A stream `"error"` or a premature
 * `"close"` rejects every pending and later write.
 */
export function createStdioLineWriter(stream: StdioWritableStream, options?: StdioLineWriterOptions): StdioLineWriter {
  const candidate: unknown = stream;
  if (
    !isRecord(candidate) ||
    typeof candidate["write"] !== "function" ||
    typeof candidate["on"] !== "function" ||
    typeof candidate["once"] !== "function" ||
    (typeof candidate["off"] !== "function" && typeof candidate["removeListener"] !== "function")
  ) {
    throw new ConfigurationError(
      "createStdioLineWriter requires a writable stream with write, on, once, and off or removeListener methods.",
    );
  }
  if (options !== undefined && (!isRecord(options) || (options.onError !== undefined && typeof options.onError !== "function"))) {
    throw new ConfigurationError("createStdioLineWriter options must be an object with an optional onError function.");
  }

  const detach = (event: StreamEvent, listener: (error: Error) => void): void => {
    const remove: DetachListener | undefined =
      "off" in stream && typeof stream.off === "function"
        ? stream.off
        : "removeListener" in stream
          ? stream.removeListener
          : undefined;
    remove?.call(stream, event, listener);
  };

  let failure: Error | undefined;
  let disposed = false;
  let pendingCallbacks = 0;
  const pendingRejects = new Set<(error: Error) => void>();

  const rejectPending = (error: Error): void => {
    const rejects = [...pendingRejects];
    pendingRejects.clear();
    for (const reject of rejects) {
      reject(error);
    }
  };

  const fail = (raw: unknown): Error => {
    if (failure === undefined) {
      failure = raw instanceof Error ? raw : new Error(String(raw));
      try {
        options?.onError?.(failure);
      } catch {
        // An observer fault must not break error propagation.
      }
    }
    rejectPending(failure);
    return failure;
  };

  const onStreamError = (error: Error): void => {
    fail(error);
  };
  const onStreamClose = (): void => {
    if (pendingRejects.size > 0) {
      fail(new Error("Writable stream closed before write completed."));
    }
  };
  stream.on("error", onStreamError);
  stream.on("close", onStreamClose);

  const writeLine = (line: string): Promise<void> => {
    if (failure !== undefined) {
      return Promise.reject(failure);
    }
    if (disposed) {
      return Promise.reject(new Error("Stdio line writer has been disposed."));
    }
    if (isWritableClosed(stream)) {
      return Promise.reject(fail(new Error("Writable stream is closed.")));
    }
    return new Promise<void>((resolve, reject) => {
      let flushed = false;
      let drained = true;
      let settled = false;
      const onDrain = (): void => {
        drained = true;
        settle();
      };
      const finish = (error?: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        pendingRejects.delete(finish);
        if (!drained) {
          detach("drain", onDrain);
        }
        if (error === undefined) {
          resolve();
        } else {
          reject(error);
        }
      };
      const settle = (): void => {
        if (flushed && drained) {
          finish();
        }
      };
      pendingRejects.add(finish);
      pendingCallbacks += 1;
      try {
        const ok = stream.write(line, (error) => {
          pendingCallbacks -= 1;
          flushed = true;
          if (error) {
            fail(error);
          } else {
            settle();
          }
        });
        if (!ok && !settled) {
          drained = false;
          stream.once("drain", onDrain);
        }
      } catch (error) {
        pendingCallbacks -= 1;
        fail(error);
      }
    });
  };

  return Object.assign(writeLine, {
    dispose: (): void => {
      if (disposed) {
        return;
      }
      disposed = true;
      rejectPending(new Error("Stdio line writer has been disposed."));
      detach("close", onStreamClose);
      // Node emits a stream "error" after the failed write callback (often on a
      // later tick or after async destroy). Keep the listener on a failed or
      // still-busy stream so that late event cannot crash the process.
      const busy = failure !== undefined || pendingCallbacks > 0 || stream.errored != null || stream.destroyed === true;
      if (!busy) {
        detach("error", onStreamError);
      }
    },
    error: (): Error | undefined => failure,
  });
}

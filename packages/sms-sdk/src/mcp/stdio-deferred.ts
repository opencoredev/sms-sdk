import { classifyJsonRpcEnvelope } from "./server.js";

/** Collects serialized JSON-RPC IDs for valid request items in a batch array. */
export function collectBatchRequestKeys(message: readonly unknown[]): Set<string> {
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

export type DeferredBatchQueue = {
  /** Registers an in-flight `initialize` request whose settlement gates deferred batches. */
  readonly trackInitialize: (signal: AbortSignal) => () => void;
  /** Whether incoming batch arrays must wait behind an active `initialize` or earlier deferred batches. */
  readonly shouldDefer: () => boolean;
  /** Whether any deferred batches have not finished dispatching yet. */
  readonly hasPending: () => boolean;
  /**
   * Queues a batch array until currently pending `initialize` requests settle.
   * Returns `false` when the deferred queue bound (`Math.max(1, maxQueued)`) is full.
   */
  readonly enqueue: (
    message: readonly unknown[],
    onDispatch: (message: readonly unknown[], cancelledKeys: ReadonlySet<string>) => void,
  ) => boolean;
  /** Records a standalone cancellation against already-queued deferred batches that contain `key`. */
  readonly cancelKey: (key: string) => void;
  /** Drops tracked deferred cancellation sets during fatal transport shutdown. */
  readonly clear: () => void;
};

/**
 * Coordinates stdio JSON-RPC batch arrays arriving while an `initialize`
 * request is still negotiating its protocol version, without blocking stdin
 * reads for `notifications/cancelled`.
 */
export function createDeferredBatchQueue(
  maxQueued: number,
  onBatchComplete: () => void,
): DeferredBatchQueue {
  const maxDeferred = Math.max(1, maxQueued);
  const pendingInits = new Set<Promise<void>>();
  const deferredBatches = new Set<{ readonly requestKeys: ReadonlySet<string>; readonly cancelledKeys: Set<string> }>();
  let pendingDeferred = 0;
  let deferredBatchChain: Promise<void> = Promise.resolve();

  return {
    trackInitialize: (signal: AbortSignal): (() => void) => {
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
      // Settle negotiation wait immediately on abort even if initialize is still queued.
      signal.addEventListener("abort", onSettled, { once: true });
      return onSettled;
    },
    shouldDefer: (): boolean => pendingInits.size > 0 || pendingDeferred > 0,
    hasPending: (): boolean => pendingDeferred > 0,
    enqueue: (
      message: readonly unknown[],
      onDispatch: (message: readonly unknown[], cancelledKeys: ReadonlySet<string>) => void,
    ): boolean => {
      if (pendingDeferred >= maxDeferred) {
        return false;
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
            onDispatch(message, deferredRecord.cancelledKeys);
          } finally {
            pendingDeferred -= 1;
            onBatchComplete();
          }
        });
      return true;
    },
    cancelKey: (key: string): void => {
      for (const batch of deferredBatches) {
        if (batch.requestKeys.has(key)) {
          batch.cancelledKeys.add(key);
        }
      }
    },
    clear: (): void => {
      deferredBatches.clear();
    },
  };
}

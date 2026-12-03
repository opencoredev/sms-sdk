import { describe, expect, test } from "bun:test";
import { collectBatchRequestKeys, createDeferredBatchQueue } from "../../src/mcp/stdio-deferred.js";

describe("stdio deferred batch queue", () => {
  test("collectBatchRequestKeys includes only valid JSON-RPC request IDs", () => {
    const keys = collectBatchRequestKeys([
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", id: "abc", method: "tools/list" },
      { jsonrpc: "2.0", id: 2, result: {} }, // response
      { jsonrpc: "2.0", id: 3, error: { code: -32600, message: "bad" } }, // error response
      { jsonrpc: "2.0", id: 4, method: "" }, // invalid request
      { jsonrpc: "2.0", method: "notifications/initialized" }, // notification
      [{ jsonrpc: "2.0", id: 5, method: "ping" }], // nested array
      null,
    ]);
    expect([...keys].sort()).toEqual(['"abc"', "1"]);
  });

  test("bounds deferred count, scopes cancellations to present request IDs, and settles on abort", async () => {
    let completions = 0;
    const queue = createDeferredBatchQueue(1, () => {
      completions += 1;
    });
    expect(queue.shouldDefer()).toBe(false);

    const controller = new AbortController();
    queue.trackInitialize(controller.signal);
    expect(queue.shouldDefer()).toBe(true);

    const dispatched: Array<{ readonly len: number; readonly cancelled: readonly string[] }> = [];
    const batch1 = [{ jsonrpc: "2.0", id: 10, method: "ping" }];
    const batch2 = [{ jsonrpc: "2.0", id: 11, method: "ping" }];

    expect(
      queue.enqueue(batch1, (msg, cancelled) => {
        dispatched.push({ len: msg.length, cancelled: [...cancelled] });
      }),
    ).toBe(true);
    // Bound of maxQueued=1 rejects a second concurrent deferred batch.
    expect(queue.enqueue(batch2, () => {})).toBe(false);
    expect(queue.hasPending()).toBe(true);

    // Unmatched cancellation IDs are ignored; matching IDs are retained.
    queue.cancelKey("999");
    queue.cancelKey("10");

    // Aborting the tracked initialize settles the wait immediately.
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(dispatched).toEqual([{ len: 1, cancelled: ["10"] }]);
    expect(queue.hasPending()).toBe(false);
    expect(queue.shouldDefer()).toBe(false);
    expect(completions).toBe(1);
  });
});

import { describe, expect, test } from "bun:test";
import { Writable } from "node:stream";
import { ConfigurationError, createSmsClient } from "../../src/index.js";
import {
  createSmsMcpServer,
  createStdioLineWriter,
  JSON_RPC_ERROR_CODES,
  serveSmsMcpStdio,
  type SmsMcpServer,
  type SmsMcpStdioOptions,
  type StdioWritableStream,
} from "../../src/mcp/index.js";
import { memory } from "../../src/testing/index.js";

const memoryServer = (): SmsMcpServer => createSmsMcpServer(createSmsClient({ adapters: [memory()] }));
const rpc = (message: unknown): string => `${JSON.stringify(message)}\n`;
const ping = (id: string | number): string => rpc({ jsonrpc: "2.0", id, method: "ping" });
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function* from(...chunks: ReadonlyArray<string | Uint8Array>): AsyncGenerator<string | Uint8Array> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

/** Serves `chunks` to completion and returns every parsed output frame. */
async function serve(
  server: SmsMcpServer,
  chunks: ReadonlyArray<string | Uint8Array>,
  options: Omit<SmsMcpStdioOptions, "input" | "write"> = {},
): Promise<unknown[]> {
  const frames: unknown[] = [];
  await serveSmsMcpStdio(server, { ...options, input: from(...chunks), write: (line) => void frames.push(JSON.parse(line)) });
  return frames;
}

const error = (id: string | number | null, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

describe("serveSmsMcpStdio framing", () => {
  test("answers newline-delimited requests, skips blank lines, and reports parse errors", async () => {
    const frames = await serve(memoryServer(), [ping(1), "\n  \nnot json\n", rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })]);
    expect(frames).toHaveLength(3);
    expect(frames).toContainEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(frames).toContainEqual(error(null, JSON_RPC_ERROR_CODES.parseError, "Parse error"));
    expect(frames).toContainEqual(expect.objectContaining({ id: 2, result: { tools: expect.any(Array) } }));
  });

  test("rejects oversized lines once and recovers on the next line", async () => {
    const frames = await serve(memoryServer(), ["a".repeat(100), `${"b".repeat(100)}\n`, ping(1)], { maxMessageBytes: 64 });
    expect(frames).toEqual([
      error(null, JSON_RPC_ERROR_CODES.invalidRequest, "Message too large"),
      { jsonrpc: "2.0", id: 1, result: {} },
    ]);
  });

  test("decodes UTF-8 split across chunks and rejects invalid UTF-8", async () => {
    const line = new TextEncoder().encode(ping("sample-🙂"));
    const cut = line.indexOf(0xf0) + 2;
    // A reused read buffer must not corrupt earlier partial lines.
    const scratch = new Uint8Array(line.byteLength);
    scratch.set(line.subarray(0, cut));
    const head = scratch.subarray(0, cut);
    const tail = line.slice(cut);
    const frames = await serve(memoryServer(), [head, tail, new Uint8Array([0xff, 0x0a])]);
    expect(frames).toHaveLength(2);
    expect(frames).toContainEqual({ jsonrpc: "2.0", id: "sample-🙂", result: {} });
    expect(frames).toContainEqual(error(null, JSON_RPC_ERROR_CODES.parseError, "Parse error"));

    const text = ping("pair-🙂");
    const split = text.indexOf("🙂") + 1;
    expect(await serve(memoryServer(), [text.slice(0, split), text.slice(split)])).toEqual([
      { jsonrpc: "2.0", id: "pair-🙂", result: {} },
    ]);
  });
});

describe("serveSmsMcpStdio batches", () => {
  test("answers legacy batches in order, rejecting nested and empty arrays", async () => {
    const frames = await serve(memoryServer(), [
      rpc([[{ jsonrpc: "2.0", id: 1, method: "ping" }], { jsonrpc: "2.0", id: 2, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }]),
      "[]\n",
    ]);
    expect(frames).toHaveLength(2);
    expect(frames).toContainEqual([
      error(null, JSON_RPC_ERROR_CODES.invalidRequest, "Invalid Request"),
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);
    expect(frames).toContainEqual(error(null, JSON_RPC_ERROR_CODES.invalidRequest, "Invalid Request"));
  });

  test("rejects batches after negotiating 2025-06-18 but allows them on 2025-03-26", async () => {
    const initialize = (version: string) => ({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version } });
    const server = memoryServer();
    const outputs: Record<string, unknown[]> = {};
    for (const version of ["2025-06-18", "2025-03-26"]) {
      const frames: unknown[] = [];
      await serveSmsMcpStdio(server, {
        input: (async function* () {
          yield rpc(initialize(version));
          await tick();
          yield rpc([{ jsonrpc: "2.0", id: 2, method: "ping" }]);
        })(),
        write: (line) => void frames.push(JSON.parse(line)),
      });
      outputs[version] = frames.slice(1);
    }
    expect(outputs["2025-06-18"]).toEqual([
      error(null, JSON_RPC_ERROR_CODES.invalidRequest, "Batch requests are not supported in MCP protocol version 2025-06-18"),
    ]);
    expect(outputs["2025-03-26"]).toEqual([[{ jsonrpc: "2.0", id: 2, result: {} }]]);
  });
});

describe("serveSmsMcpStdio concurrency and cancellation", () => {
  test("bounds in-flight work, answers Server busy when the queue is full, and rejects duplicate active IDs", async () => {
    let active = 0;
    let maxActive = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const server: SmsMcpServer = {
      async handle(message) {
        const { id } = message as { id: number };
        active += 1;
        maxActive = Math.max(maxActive, active);
        await gate;
        active -= 1;
        return { jsonrpc: "2.0", id, result: {} };
      },
    };
    const frames: unknown[] = [];
    const done = serveSmsMcpStdio(server, {
      maxInFlight: 2,
      maxQueued: 1,
      input: from(ping(1), ping(2), ping(3), ping(4), ping(1)),
      write: (line) => void frames.push(JSON.parse(line)),
    });
    await tick();
    expect(frames).toEqual([
      error(4, -32000, "Server busy"),
      error(null, JSON_RPC_ERROR_CODES.invalidRequest, "Duplicate request id"),
    ]);
    release();
    await done;
    expect(maxActive).toBe(2);
    expect(frames.slice(2)).toEqual([1, 2, 3].map((id) => ({ jsonrpc: "2.0", id, result: {} })));
  });

  test("notifications/cancelled aborts the matching active or queued request without a reply", async () => {
    const started: number[] = [];
    const aborted: number[] = [];
    const server: SmsMcpServer = {
      handle(message, context) {
        const { id } = message as { id: number };
        started.push(id);
        return new Promise((resolve) => {
          context?.signal?.addEventListener("abort", () => {
            aborted.push(id);
            resolve({ jsonrpc: "2.0", id, result: {} });
          });
        });
      },
    };
    const cancel = (requestId: number) => rpc({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
    const frames = await serve(server, [ping(1), ping(2), cancel(2), cancel(1)], { maxInFlight: 1 });
    expect(frames).toEqual([]);
    expect(started).toEqual([1]);
    expect(aborted).toEqual([1]);
  });

  test("forwards notifications and turns handler faults into -32603", async () => {
    const notified: string[] = [];
    const server: SmsMcpServer = {
      async handle(message) {
        const { id, method } = message as { id?: number; method: string };
        if (id === undefined) {
          notified.push(method);
          throw new Error("notification handlers never reply");
        }
        if (id === 1) throw new Error("boom");
        if (id === 2) return undefined;
        return { jsonrpc: "2.0", id, result: {} };
      },
    };
    const frames = await serve(server, [rpc({ jsonrpc: "2.0", method: "notifications/initialized" }), ping(1), ping(2), ping(3)]);
    expect(notified).toEqual(["notifications/initialized"]);
    expect(frames).toEqual([
      error(1, JSON_RPC_ERROR_CODES.internalError, "Internal error"),
      error(2, JSON_RPC_ERROR_CODES.internalError, "Internal error"),
      { jsonrpc: "2.0", id: 3, result: {} },
    ]);
  });
});

describe("serveSmsMcpStdio failures", () => {
  test("rejects with the write error, aborts in-flight requests, and stops waiting on stdin", async () => {
    const writeError = new Error("EPIPE");
    let slowAborted = false;
    const server: SmsMcpServer = {
      handle(message, context) {
        const { id } = message as { id: number };
        if (id === 2) {
          return new Promise((resolve) => context?.signal?.addEventListener("abort", () => {
            slowAborted = true;
            resolve(undefined);
          }));
        }
        return Promise.resolve({ jsonrpc: "2.0", id, result: {} });
      },
    };
    const neverEnds: AsyncIterable<string> = {
      [Symbol.asyncIterator]: () => {
        let sent = false;
        return {
          next: () => {
            if (sent) return new Promise(() => undefined);
            sent = true;
            return Promise.resolve({ value: `${ping(2)}${ping(1)}`, done: false });
          },
        };
      },
    };
    await expect(
      serveSmsMcpStdio(server, {
        input: neverEnds,
        write: () => Promise.reject(writeError),
      }),
    ).rejects.toBe(writeError);
    expect(slowAborted).toBe(true);
  });

  test("drains pending replies before rejecting with a read error", async () => {
    const readError = new Error("EIO");
    const frames: unknown[] = [];
    const input = (async function* () {
      yield ping(1);
      throw readError;
    })();
    await expect(
      serveSmsMcpStdio(memoryServer(), { input, write: (line) => void frames.push(JSON.parse(line)) }),
    ).rejects.toBe(readError);
    expect(frames).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
  });

  test("validates server and options with ConfigurationError", async () => {
    const server = memoryServer();
    const write = (): void => undefined;
    const input = from();
    await expect(serveSmsMcpStdio(null as never, { input, write })).rejects.toThrow(ConfigurationError);
    await expect(serveSmsMcpStdio(server, { input: {} as never, write })).rejects.toThrow(ConfigurationError);
    await expect(serveSmsMcpStdio(server, { input, write: "x" as never })).rejects.toThrow(ConfigurationError);
    for (const bad of [{ maxMessageBytes: 0 }, { maxInFlight: 0 }, { maxQueued: -1 }, { maxInFlight: 1.5 }]) {
      await expect(serveSmsMcpStdio(server, { input, write, ...bad })).rejects.toThrow(ConfigurationError);
    }
  });
});

describe("createStdioLineWriter", () => {
  type Listener = (error: Error) => void;

  function fakeStream() {
    const listeners = { error: new Set<Listener>(), close: new Set<Listener>(), drain: new Set<Listener>() };
    const state = { ok: true, pending: undefined as ((error?: Error | null) => void) | undefined, written: [] as string[] };
    const stream: StdioWritableStream = {
      write(chunk, callback) {
        state.written.push(chunk);
        if (state.ok) {
          callback?.(null);
          return true;
        }
        state.pending = callback;
        return false;
      },
      on(event: "error" | "close", listener: Listener) {
        listeners[event].add(listener);
      },
      once(_event, listener) {
        listeners.drain.add(listener);
      },
      off(event, listener) {
        listeners[event].delete(listener);
      },
    };
    const emit = (event: keyof typeof listeners, error = new Error(event)): void => {
      for (const listener of listeners[event]) {
        if (event === "drain") listeners.drain.delete(listener);
        listener(error);
      }
    };
    return { stream, state, listeners, emit };
  }

  test("validates the stream shape and options", () => {
    const { stream } = fakeStream();
    expect(() => createStdioLineWriter({} as never)).toThrow(ConfigurationError);
    const { off: _off, ...noOff } = stream as StdioWritableStream & { off: unknown };
    expect(() => createStdioLineWriter(noOff as never)).toThrow(ConfigurationError);
    expect(() => createStdioLineWriter(stream, { onError: "x" as never })).toThrow(ConfigurationError);
  });

  test("waits for the write callback and drain, then rejects pending and later writes on a stream error", async () => {
    const { stream, state, listeners, emit } = fakeStream();
    const errors: Error[] = [];
    const writer = createStdioLineWriter(stream, { onError: (err) => void errors.push(err) });
    await writer("one\n");

    state.ok = false;
    let settled = false;
    const second = writer("two\n").then(() => (settled = true));
    state.pending?.(null);
    await tick();
    expect(settled).toBe(false);
    emit("drain");
    await second;

    const third = writer("three\n");
    const epipe = new Error("write EPIPE");
    emit("error", epipe);
    emit("error", new Error("second error"));
    await expect(third).rejects.toBe(epipe);
    await expect(writer("four\n")).rejects.toBe(epipe);
    expect(writer.error()).toBe(epipe);
    expect(errors).toEqual([epipe]);
    expect(listeners.drain.size).toBe(0);
  });

  test("rejects a backpressured write when the stream closes before draining", async () => {
    const { stream, state, emit } = fakeStream();
    const writer = createStdioLineWriter(stream);
    state.ok = false;
    const pending = writer("line\n");
    emit("close");
    await expect(pending).rejects.toThrow("closed before write completed");
  });

  test("dispose detaches listeners on an idle stream and rejects later writes", async () => {
    const writable = new Writable({ write: (_chunk, _encoding, callback) => callback(null) });
    const writer = createStdioLineWriter(writable);
    await writer("ok\n");
    writer.dispose();
    expect(writable.listenerCount("error")).toBe(0);
    expect(writable.listenerCount("close")).toBe(0);
    await expect(writer("after\n")).rejects.toThrow("disposed");
  });

  test("keeps absorbing a late EPIPE error event after dispose so the process does not crash", async () => {
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const writable = new Writable({ write: (_chunk, _encoding, callback) => callback(epipe) });
    const writer = createStdioLineWriter(writable);
    try {
      await expect(writer("line\n")).rejects.toBe(epipe);
    } finally {
      writer.dispose();
    }
    expect(writable.listenerCount("error")).toBe(1);
    await tick();
    expect(writer.error()).toBe(epipe);
  });
});

import { describe, expect, test } from "bun:test";
import { Writable } from "node:stream";
import { ConfigurationError, createSmsClient } from "../../src/index.js";
import {
  createSmsMcpHttpHandler,
  createSmsMcpServer,
  createStdioLineWriter,
  JSON_RPC_ERROR_CODES,
  serveSmsMcpStdio,
  type StdioWritableStream,
} from "../../src/mcp/index.js";
import { memory } from "../../src/testing/index.js";

describe("serveSmsMcpStdio", () => {
  test("frames newline-delimited JSON-RPC messages and handles parse errors", async () => {
    const sms = createSmsClient({ adapters: [memory()] });
    const server = createSmsMcpServer(sms);
    const out: string[] = [];

    async function* chunks(): AsyncGenerator<string> {
      yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n';
      yield "not json\n";
      yield '{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n';
    }

    await serveSmsMcpStdio(server, {
      input: chunks(),
      write: (line) => {
        out.push(line);
      },
    });
    const parsed = out.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsed).toHaveLength(3);
    expect(parsed.find((m) => m["id"] === 1)).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(parsed.find((m) => m["id"] === null)).toMatchObject({ error: { code: JSON_RPC_ERROR_CODES.parseError } });
    expect(parsed.find((m) => m["id"] === 2)).toMatchObject({ id: 2, result: { tools: expect.any(Array) } });
  });

  test("enforces maxMessageBytes", async () => {
    const sms = createSmsClient({ adapters: [memory()] });
    const server = createSmsMcpServer(sms);
    const out: string[] = [];
    async function* chunks(): AsyncGenerator<string> {
      yield `${"a".repeat(200)}\n`;
    }
    await serveSmsMcpStdio(server, {
      input: chunks(),
      write: (line) => {
        out.push(line);
      },
      maxMessageBytes: 64,
    });
    expect(JSON.parse(out[0] ?? "{}")).toMatchObject({
      error: { code: JSON_RPC_ERROR_CODES.invalidRequest, message: "Message too large" },
    });
  });

  test("rejects nested batches, honors async backpressure, and validates cancellation envelopes", async () => {
    const sms = createSmsClient({ adapters: [memory()] });
    const server = createSmsMcpServer(sms);

    // Nested batch array must return -32600 without invoking server.handle on the nested array.
    let nestedDelegated = 0;
    const watched = {
      handle: async (msg: unknown, ctx?: { readonly signal?: AbortSignal }) => {
        if (Array.isArray(msg)) nestedDelegated += 1;
        return server.handle(msg, ctx);
      },
    };
    const nestedOut: string[] = [];
    await serveSmsMcpStdio(watched, {
      input: (async function* () {
        yield `${JSON.stringify([[{ jsonrpc: "2.0", id: 1, method: "ping" }], { jsonrpc: "2.0", id: 2, method: "ping" }])}\n`;
      })(),
      write: (line) => {
        nestedOut.push(line);
      },
    });
    expect(nestedDelegated).toBe(0);
    expect(JSON.parse(nestedOut[0] ?? "[]")).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: JSON_RPC_ERROR_CODES.invalidRequest, message: "Invalid Request" } },
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);

    // A request (with id) for notifications/cancelled is dispatched and returns -32601.
    const cancelReqOut: string[] = [];
    await serveSmsMcpStdio(server, {
      input: (async function* () {
        yield `${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "notifications/cancelled", params: { requestId: 1 } })}\n`;
      })(),
      write: (line) => {
        cancelReqOut.push(line);
      },
    });
    expect(JSON.parse(cancelReqOut[0] ?? "{}")).toMatchObject({
      id: 9,
      error: { code: JSON_RPC_ERROR_CODES.methodNotFound },
    });

    // Blocked async writer exerts backpressure when maxInFlight is 1.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let writeCount = 0;
    const running = serveSmsMcpStdio(server, {
      input: (async function* () {
        yield `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`;
        yield `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`;
      })(),
      maxInFlight: 1,
      write: async () => {
        writeCount += 1;
        await gate;
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(writeCount).toBe(1);
    release();
    await running;
    expect(writeCount).toBe(2);
  });

  test("stdio bounds output pressure, fails immediately on write error, keeps IDs until write settles, and catches handler throws", async () => {
    const sms = createSmsClient({ adapters: [memory()] });
    const server = createSmsMcpServer(sms);

    // 1. Output budget pauses input reads while writer is blocked.
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    let writerStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      writerStarted = resolve;
    });
    let reads = 0;
    let writes = 0;
    const bounded = serveSmsMcpStdio(server, {
      input: (async function* () {
        for (let i = 0; i < 6; i += 1) {
          reads += 1;
          yield "[]\n";
        }
      })(),
      write: async () => {
        writes += 1;
        writerStarted();
        await writeGate;
      },
      maxInFlight: 1,
      maxQueued: 0,
    });
    await startedPromise;
    await new Promise((resolve) => setImmediate(resolve));
    expect({ reads, writes }).toEqual({ reads: 1, writes: 1 });
    releaseWrite();
    await bounded;

    // 2. Write failure rejects immediately without waiting for stdin EOF.
    const sentinel = new Error("broken pipe");
    let releaseInput!: () => void;
    const holdInput = new Promise<void>((resolve) => {
      releaseInput = resolve;
    });
    const failOp = serveSmsMcpStdio(server, {
      input: (async function* () {
        yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n';
        await holdInput;
      })(),
      write: () => {
        throw sentinel;
      },
    });
    await expect(failOp).rejects.toBe(sentinel);
    releaseInput();

    // 3. Request ID remains owned until response write completes, and duplicate uses id: null.
    let releaseBlocked!: () => void;
    const blockedGate = new Promise<void>((resolve) => {
      releaseBlocked = resolve;
    });
    let firstWriteOpen!: () => void;
    const firstWriteReady = new Promise<void>((resolve) => {
      firstWriteOpen = resolve;
    });
    let firstHandled!: () => void;
    const firstHandledReady = new Promise<void>((resolve) => {
      firstHandled = resolve;
    });
    let handleCount = 0;
    const idFrames: Record<string, unknown>[] = [];
    const idOp = serveSmsMcpStdio(
      {
        async handle(msg) {
          handleCount += 1;
          firstHandled();
          return { jsonrpc: "2.0", id: (msg as { id: number }).id, result: {} };
        },
      },
      {
        input: (async function* () {
          yield "[]\n";
          await firstWriteReady;
          yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n';
          await firstHandledReady;
          await new Promise((resolve) => setImmediate(resolve));
          yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n';
          await new Promise((resolve) => setImmediate(resolve));
          releaseBlocked();
        })(),
        write: async (line) => {
          firstWriteOpen();
          await blockedGate;
          idFrames.push(JSON.parse(line) as Record<string, unknown>);
        },
        maxInFlight: 2,
      },
    );
    await idOp;
    expect(handleCount).toBe(1);
    expect(idFrames.filter((frame) => frame["id"] === 1 && frame["result"] !== undefined)).toHaveLength(1);
    expect(idFrames.some((frame) => frame["id"] === null && (frame["error"] as { message?: string })?.message === "Duplicate request id")).toBe(true);

    // 4. Throwing custom handler converts to -32603 without unhandled rejection.
    const errFrames: Record<string, unknown>[] = [];
    await serveSmsMcpStdio(
      {
        async handle(msg) {
          const id = (msg as { id: number }).id;
          if (id === 1) throw new Error("boom");
          return { jsonrpc: "2.0", id, result: {} };
        },
      },
      {
        input: (async function* () {
          yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n';
        })(),
        write: (line) => {
          errFrames.push(JSON.parse(line) as Record<string, unknown>);
        },
      },
    );
    expect(errFrames.find((f) => f["id"] === 1)).toMatchObject({ error: { code: JSON_RPC_ERROR_CODES.internalError } });
    expect(errFrames.find((f) => f["id"] === 2)).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
  });


  test("handles non-serializable replies, output budget for worker completions, empty Accept params, frozen tools/list, and validityPeriodSec maximum", async () => {
    // 1. Deep-frozen tools/list and shared validityPeriodSec maximum.
    const firstServer = createSmsMcpServer(createSmsClient({ adapters: [memory()] }));
    const secondServer = createSmsMcpServer(createSmsClient({ adapters: [memory()] }));
    const listed = (await firstServer.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })) as {
      result: { tools: Array<{ name: string; inputSchema: { properties?: { validityPeriodSec?: { maximum?: number } } } }> };
    };
    expect(() => listed.result.tools.pop()).toThrow(TypeError);
    expect(listed.result.tools.find((t) => t.name === "sms_validate")?.inputSchema.properties?.validityPeriodSec?.maximum).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(listed.result.tools.find((t) => t.name === "sms_send")?.inputSchema.properties?.validityPeriodSec?.maximum).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    const secondListed = (await secondServer.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" })) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(secondListed.result.tools.map((t) => t.name)).toContain("sms_send");

    // 2. Empty parameter slots in HTTP Accept header still match per RFC 9110.
    const handler = createSmsMcpHttpHandler(firstServer, { authorize: () => true });
    const emptyParamsRes = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json; ;charset=utf-8; , text/event-stream;q=0.5",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
      }),
    );
    expect(emptyParamsRes.headers.get("content-type")).toBe("application/json; charset=utf-8");

    // 3. Non-serializable custom handler reply emits -32603 and releases ID (single and batch).
    let attempt = 0;
    const serFrames: unknown[] = [];
    await serveSmsMcpStdio(
      {
        async handle(msg) {
          const id = (msg as { id: number }).id;
          attempt += 1;
          if (id === 1 && attempt === 1) {
            return { jsonrpc: "2.0", id: 1, result: { count: 1n } };
          }
          if (id === 3) {
            return { jsonrpc: "2.0", id: 3, result: { count: 2n } };
          }
          return { jsonrpc: "2.0", id, result: {} };
        },
      },
      {
        input: (async function* () {
          yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n';
          await new Promise((resolve) => setImmediate(resolve));
          yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n';
          yield '[{"jsonrpc":"2.0","id":3,"method":"ping"},{"jsonrpc":"2.0","id":4,"method":"ping"}]\n';
        })(),
        write: (line) => {
          serFrames.push(JSON.parse(line));
        },
      },
    );
    const flat = serFrames.flat() as Array<{ id: number; result?: unknown; error?: { code: number } }>;
    expect(flat.filter((f) => f.id === 1).map((f) => f.error?.code ?? "ok")).toEqual([-32603, "ok"]);
    expect(flat.find((f) => f.id === 3)?.error?.code).toBe(-32603);
    expect(flat.find((f) => f.id === 4)?.result).toEqual({});

    // 4. Worker completions wait for output capacity before serializing.
    let workerStarted!: () => void;
    const workerStartedP = new Promise<void>((resolve) => {
      workerStarted = resolve;
    });
    let releaseWorker!: () => void;
    const workerGate = new Promise<void>((resolve) => {
      releaseWorker = resolve;
    });
    let writeStarted!: () => void;
    const writeStartedP = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    let endInput!: () => void;
    const inputGate = new Promise<void>((resolve) => {
      endInput = resolve;
    });
    let serialized = 0;
    const budgetFrames: Array<{ id: number }> = [];
    const budgetOp = serveSmsMcpStdio(
      {
        async handle(msg) {
          workerStarted();
          await workerGate;
          return {
            jsonrpc: "2.0",
            id: (msg as { id: number }).id,
            result: {
              toJSON() {
                serialized += 1;
                return {};
              },
            },
          };
        },
      },
      {
        maxInFlight: 1,
        maxQueued: 0,
        input: (async function* () {
          yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n';
          await workerStartedP;
          yield '{"jsonrpc":"2.0","id":2,"method":""}\n';
          await inputGate;
        })(),
        write: async (line) => {
          writeStarted();
          await writeGate;
          budgetFrames.push(JSON.parse(line) as { id: number });
        },
      },
    );
    await writeStartedP;
    releaseWorker();
    await new Promise((resolve) => setImmediate(resolve));
    expect(serialized).toBe(0);
    releaseWrite();
    endInput();
    await budgetOp;
    expect(budgetFrames.map((f) => f.id)).toEqual([2, 1]);
    expect(serialized).toBe(1);
  });

  test("hands off stdio output slots atomically, serializes batch siblings once, handles undefined toJSON, parses Accept params after q, and isolates HTTP custom server faults", async () => {
    // 1. Atomic output slot handoff: only 1 waiting worker claims the 1 freed slot.
    let finishHandlers!: () => void;
    const handlersGate = new Promise<void>((resolve) => {
      finishHandlers = resolve;
    });
    const writeGates = Array.from({ length: 6 }, () => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    });
    const serializedIds: number[] = [];
    let writeIdx = 0;
    const slotOp = serveSmsMcpStdio(
      {
        async handle(msg) {
          const id = (msg as { id: number }).id;
          await handlersGate;
          return {
            jsonrpc: "2.0",
            id,
            result: {
              toJSON() {
                serializedIds.push(id);
                return {};
              },
            },
          };
        },
      },
      {
        maxInFlight: 3,
        maxQueued: 0,
        input: (async function* () {
          yield [1, 2, 3].map((id) => JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }) + "\n").join("") +
            "x\nx\nx\n";
        })(),
        write: () => {
          const gate = writeGates[writeIdx];
          writeIdx += 1;
          return gate?.promise;
        },
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    finishHandlers();
    await new Promise((resolve) => setImmediate(resolve));
    expect(serializedIds).toEqual([]);
    writeGates[0]?.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(serializedIds).toEqual([1]);
    for (const gate of writeGates) gate.release();
    await slotOp;

    // 2. Single-pass batch serialization + undefined toJSON -> -32603.
    let readOnceCalls = 0;
    const singlePassFrames: string[] = [];
    await serveSmsMcpStdio(
      {
        async handle(msg) {
          const id = (msg as { id: number }).id;
          if (id === 1) {
            return {
              jsonrpc: "2.0",
              id: 1,
              result: {
                toJSON() {
                  readOnceCalls += 1;
                  if (readOnceCalls > 1) throw new Error("read twice");
                  return { ok: true };
                },
              },
            };
          }
          if (id === 2) {
            return { jsonrpc: "2.0", id: 2, result: { bad: 1n } };
          }
          return {
            jsonrpc: "2.0",
            id,
            toJSON() {
              return undefined;
            },
          };
        },
      },
      {
        input: (async function* () {
          yield '[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","id":2,"method":"ping"}]\n';
          yield '{"jsonrpc":"2.0","id":3,"method":"ping"}\n';
        })(),
        write: (line) => {
          singlePassFrames.push(line);
        },
      },
    );
    expect(readOnceCalls).toBe(1);
    expect(JSON.parse(singlePassFrames[0] ?? "[]")).toEqual([
      { jsonrpc: "2.0", id: 1, result: { ok: true } },
      { jsonrpc: "2.0", id: 2, error: { code: -32603, message: "Internal error" } },
    ]);
    expect(JSON.parse(singlePassFrames[1] ?? "{}")).toEqual({
      jsonrpc: "2.0",
      id: 3,
      error: { code: -32603, message: "Internal error" },
    });

    // 3. HTTP Accept parameters after `q` and malformed tokens after `q`.
    const stdServer = createSmsMcpServer(createSmsClient({ adapters: [memory()] }));
    const stdHttp = createSmsMcpHttpHandler(stdServer, { authorize: () => true });
    for (const accept of [
      "application/json;q=1;charset=iso-8859-1, text/event-stream;q=0.5",
      "application/json;q=1;bogus, text/event-stream;q=0.5",
    ]) {
      const res = await stdHttp(
        new Request("https://mcp.example.com", {
          method: "POST",
          headers: { "content-type": "application/json", accept },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        }),
      );
      expect(res.headers.get("content-type")).toBe("text/event-stream");
    }

    // 4. HTTP custom handler rejection and non-serializable output -> -32603 in both JSON and SSE.
    for (const accept of ["application/json", "text/event-stream"]) {
      for (const mode of ["reject", "serialize"] as const) {
        const customHttp = createSmsMcpHttpHandler(
          {
            async handle() {
              if (mode === "reject") throw new Error("boom");
              return { jsonrpc: "2.0", id: 42, result: { bad: 1n } };
            },
          },
          { authorize: () => true },
        );
        const res = await customHttp(
          new Request("https://mcp.example.com", {
            method: "POST",
            headers: { "content-type": "application/json", accept },
            body: JSON.stringify({ jsonrpc: "2.0", id: 42, method: "ping" }),
          }),
        );
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).toContain("-32603");
        expect(text).toContain('"id":42');
      }
    }
  });


  test("rejects invalid UTF-8 in HTTP and stdio without altering text, preserves valid U+FFFD, and validates custom reply envelopes", async () => {
    const reqJson = (body: string) =>
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "tools/call",
        id: 1,
        params: { name: "sms_send", arguments: { to: "+14155550123", body, confirmSend: true } },
      })}\n`;

    const invalid = new TextEncoder().encode(reqJson("hello x"));
    const xIdx = new TextDecoder().decode(invalid).indexOf("hello x") + 6;
    invalid[xIdx] = 0xff;
    const valid = new TextEncoder().encode(reqJson("hello \uFFFD"));
    const ping = new TextEncoder().encode('{"jsonrpc":"2.0","method":"ping","id":2}\n');

    // Invalid UTF-8 rejected in HTTP (400 -32700) and stdio (-32700, subsequent ping succeeds), 0 sends.
    const badHttpAdapter = memory({ from: "+15005550006" });
    const badHttp = createSmsMcpHttpHandler(
      createSmsMcpServer(createSmsClient({ adapters: [badHttpAdapter] }), { allowLiveSend: true }),
      { authorize: () => true },
    );
    const badHttpRes = await badHttp(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: invalid,
      }),
    );
    expect(badHttpRes.status).toBe(400);
    expect(await badHttpRes.json()).toMatchObject({ error: { code: JSON_RPC_ERROR_CODES.parseError } });
    expect(badHttpAdapter.sent).toHaveLength(0);

    const badStdioAdapter = memory({ from: "+15005550006" });
    const badStdioFrames: Array<{ id: unknown; error?: { code: number } }> = [];
    await serveSmsMcpStdio(
      createSmsMcpServer(createSmsClient({ adapters: [badStdioAdapter] }), { allowLiveSend: true }),
      {
        input: (async function* () {
          const split = xIdx + 1;
          yield invalid.subarray(0, split);
          const merged = new Uint8Array(invalid.byteLength - split + ping.byteLength);
          merged.set(invalid.subarray(split), 0);
          merged.set(ping, invalid.byteLength - split);
          yield merged;
        })(),
        write: (line) => {
          badStdioFrames.push(JSON.parse(line) as { id: unknown; error?: { code: number } });
        },
      },
    );
    expect(badStdioAdapter.sent).toHaveLength(0);
    expect(badStdioFrames.some((f) => f.error?.code === JSON_RPC_ERROR_CODES.parseError)).toBe(true);
    expect(badStdioFrames.some((f) => f.id === 2)).toBe(true);

    // Valid UTF-8 containing U+FFFD split across chunks succeeds in both transports.
    const goodAdapter = memory({ from: "+15005550006" });
    const goodServer = createSmsMcpServer(createSmsClient({ adapters: [goodAdapter] }), { allowLiveSend: true });
    const goodRes = await createSmsMcpHttpHandler(goodServer, { authorize: () => true })(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: valid,
      }),
    );
    expect(goodRes.status).toBe(200);
    expect(goodAdapter.sent[0]?.message.body).toBe("hello \uFFFD");

    const goodStdioAdapter = memory({ from: "+15005550006" });
    const goodStdioFrames: unknown[] = [];
    await serveSmsMcpStdio(
      createSmsMcpServer(createSmsClient({ adapters: [goodStdioAdapter] }), { allowLiveSend: true }),
      {
        input: (async function* () {
          const at = new TextDecoder().decode(valid).indexOf("hello ") + 7;
          yield valid.subarray(0, at);
          yield valid.subarray(at);
        })(),
        write: (line) => {
          goodStdioFrames.push(JSON.parse(line));
        },
      },
    );
    expect(goodStdioAdapter.sent[0]?.message.body).toBe("hello \uFFFD");
    expect(goodStdioFrames).toHaveLength(1);

    // Malformed / mismatched-ID custom replies convert to -32603 for each affected ID in stdio, HTTP JSON, and HTTP SSE.
    const batch = [1, 2, 3, 4].map((id) => ({ jsonrpc: "2.0", id, method: "ping" }));
    const customServer = {
      async handle(msg: unknown) {
        const id = (msg as { id: number }).id;
        if (id === 2) return { result: {} };
        if (id === 3) return { jsonrpc: "2.0", id: 1, result: {} };
        if (id === 4) {
          return {
            jsonrpc: "2.0",
            id: 4,
            result: {},
            toJSON() {
              return { jsonrpc: "2.0", id: 4 };
            },
          };
        }
        return { jsonrpc: "2.0", id, result: {} };
      },
    };
    const expected = [
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: 2, error: { code: -32603, message: "Internal error" } },
      { jsonrpc: "2.0", id: 3, error: { code: -32603, message: "Internal error" } },
      { jsonrpc: "2.0", id: 4, error: { code: -32603, message: "Internal error" } },
    ];
    const stdioOut: unknown[] = [];
    await serveSmsMcpStdio(customServer, {
      input: (async function* () {
        yield `${JSON.stringify(batch)}\n`;
      })(),
      write: (line) => {
        stdioOut.push(...(JSON.parse(line) as unknown[]));
      },
    });
    expect(stdioOut).toEqual(expected);

    const customHttp = createSmsMcpHttpHandler(customServer, { authorize: () => true });
    for (const accept of ["application/json", "text/event-stream"]) {
      const res = await customHttp(
        new Request("https://mcp.example.com", {
          method: "POST",
          headers: { "content-type": "application/json", accept, "mcp-protocol-version": "2025-03-26" },
          body: JSON.stringify(batch),
        }),
      );
      const text = await res.text();
      const parsed =
        accept === "application/json"
          ? (JSON.parse(text) as unknown[])
          : text
              .split("\n")
              .filter((line) => line.startsWith("data: "))
              .map((line) => JSON.parse(line.slice(6)) as unknown);
      expect(parsed).toEqual(expected);
    }
  });

  test("preserves astral surrogate pairs split across string chunks and copied tails from reused byte buffers", async () => {
    const server = createSmsMcpServer(createSmsClient({ adapters: [memory()] }));

    // 1. Astral emoji split across two string chunks.
    const first = `${JSON.stringify({ jsonrpc: "2.0", id: "sample-🙂", method: "ping" })}\n`;
    const cut = first.indexOf("🙂") + 1;
    const splitFrames: unknown[] = [];
    await serveSmsMcpStdio(server, {
      input: (async function* () {
        yield first.slice(0, cut);
        yield `${first.slice(cut)}${JSON.stringify({ jsonrpc: "2.0", id: "next", method: "ping" })}\n`;
      })(),
      write: (line) => {
        splitFrames.push(JSON.parse(line));
      },
    });
    expect(splitFrames).toEqual([
      { jsonrpc: "2.0", id: "sample-🙂", result: {} },
      { jsonrpc: "2.0", id: "next", result: {} },
    ]);

    // 2. Reused mutable Uint8Array read buffer across chunks.
    const payload = new TextEncoder().encode(
      `${JSON.stringify({ jsonrpc: "2.0", id: "first", method: "ping" })}\n${JSON.stringify({ jsonrpc: "2.0", id: "second", method: "ping" })}\n`,
    );
    const reusedFrames: unknown[] = [];
    await serveSmsMcpStdio(server, {
      input: (async function* () {
        const scratch = new Uint8Array(24);
        for (let offset = 0; offset < payload.byteLength; offset += scratch.byteLength) {
          const slice = payload.subarray(offset, offset + scratch.byteLength);
          scratch.set(slice, 0);
          yield scratch.subarray(0, slice.byteLength);
        }
      })(),
      write: (line) => {
        reusedFrames.push(JSON.parse(line));
      },
    });
    expect(reusedFrames).toEqual([
      { jsonrpc: "2.0", id: "first", result: {} },
      { jsonrpc: "2.0", id: "second", result: {} },
    ]);

    // 3. Multi-line string chunk ending halfway through an emoji preserves earlier lines and rejoins the split pair.
    const line1 = `${JSON.stringify({ jsonrpc: "2.0", id: "first", method: "ping" })}\n`;
    const line2 = `${JSON.stringify({ jsonrpc: "2.0", id: "second-🙂", method: "ping" })}\n`;
    const splitAt = line2.indexOf("🙂") + 1;
    const multiCases: Array<readonly [readonly (string | Uint8Array)[], readonly unknown[]]> = [
      [
        [line1 + line2.slice(0, splitAt), line2.slice(splitAt)],
        [
          { jsonrpc: "2.0", id: "first", result: {} },
          { jsonrpc: "2.0", id: "second-🙂", result: {} },
        ],
      ],
      [
        [line1 + "\ud83d"],
        [
          { jsonrpc: "2.0", id: "first", result: {} },
          { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
        ],
      ],
      [
        [line1 + "\ud83d", new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", id: "third", method: "ping" })}\n`)],
        [
          { jsonrpc: "2.0", id: "first", result: {} },
          { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
        ],
      ],
      [
        [line1 + line2.slice(0, splitAt), "\n"],
        [
          { jsonrpc: "2.0", id: "first", result: {} },
          { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
        ],
      ],
      [
        [line2.slice(0, splitAt), "", line2.slice(splitAt)],
        [{ jsonrpc: "2.0", id: "second-🙂", result: {} }],
      ],
      [
        [line1 + line2.slice(0, splitAt), new Uint8Array(0), line2.slice(splitAt)],
        [
          { jsonrpc: "2.0", id: "first", result: {} },
          { jsonrpc: "2.0", id: "second-🙂", result: {} },
        ],
      ],
    ];
    for (const [chunks, expectedReplies] of multiCases) {
      const actual: unknown[] = [];
      await serveSmsMcpStdio(server, {
        input: (async function* () {
          for (const chunk of chunks) yield chunk;
        })(),
        write: (line) => {
          actual.push(JSON.parse(line));
        },
      });
      expect(actual).toEqual([...expectedReplies]);
    }
  });

  test("forwards non-cancellation stdio notifications (single and batch) through the handler queue without emitting replies", async () => {
    const builtIn = createSmsMcpServer(createSmsClient({ adapters: [memory()] }));
    const initReq = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    };
    const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };
    const listReq = { jsonrpc: "2.0", id: 2, method: "tools/list" };

    for (const notifFrame of [initialized, [initialized]]) {
      const seen: string[] = [];
      let ready = false;
      const out: Array<{ id?: unknown; result?: { tools?: unknown[] } }> = [];
      await serveSmsMcpStdio(
        {
          async handle(msg, ctx) {
            const m = msg as { method?: string; id?: number };
            if (m.method) seen.push(m.method);
            if (m.method === "notifications/initialized") {
              ready = true;
              return { jsonrpc: "2.0", id: 99, result: { ignored: true } };
            }
            if (m.method === "tools/list" && !ready) {
              return { jsonrpc: "2.0", id: m.id, error: { code: -32002, message: "Server not initialized" } };
            }
            return builtIn.handle(msg, ctx);
          },
        },
        {
          maxInFlight: 1,
          maxQueued: 8,
          input: (async function* () {
            for (const frame of [initReq, notifFrame, listReq]) {
              yield `${JSON.stringify(frame)}\n`;
            }
          })(),
          write: (line) => {
            out.push(JSON.parse(line) as { id?: unknown; result?: { tools?: unknown[] } });
          },
        },
      );
      expect(seen).toEqual(["initialize", "notifications/initialized", "tools/list"]);
      expect(out.map((entry) => entry.id)).toEqual([1, 2]);
      expect(out[1]?.result?.tools).toHaveLength(5);
    }

    // A throwing custom notification handler over stdio still emits no reply and does not fail siblings.
    const throwOut: unknown[] = [];
    await serveSmsMcpStdio(
      {
        async handle(msg) {
          const m = msg as { method?: string; id?: number };
          if (m.method === "notifications/initialized") throw new Error("notif boom");
          return { jsonrpc: "2.0", id: m.id, result: {} };
        },
      },
      {
        input: (async function* () {
          yield `${JSON.stringify(initialized)}\n${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" })}\n`;
        })(),
        write: (line) => {
          throwOut.push(JSON.parse(line));
        },
      },
    );
    expect(throwOut).toEqual([{ jsonrpc: "2.0", id: 7, result: {} }]);

    // A synchronous throw from a custom notification handler frees the worker slot and drains cleanly at EOF.
    const syncThrowOut: unknown[] = [];
    await serveSmsMcpStdio(
      {
        handle(msg) {
          const m = msg as { method?: string; id?: number };
          if (m.method === "notifications/initialized") {
            throw new Error("sync notif boom");
          }
          return Promise.resolve({ jsonrpc: "2.0", id: m.id, result: {} });
        },
      },
      {
        maxInFlight: 1,
        maxQueued: 0,
        input: (async function* () {
          yield `${JSON.stringify(initialized)}\n`;
          await new Promise((resolve) => setImmediate(resolve));
          yield `${JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" })}\n`;
        })(),
        write: (line) => {
          syncThrowOut.push(JSON.parse(line));
        },
      },
    );
    expect(syncThrowOut).toEqual([{ jsonrpc: "2.0", id: 8, result: {} }]);

    // Rechecks abort and writeError after microtask yield before invoking a queued notification handler.
    let notifCalled = false;
    let triggerWriteFail!: (err: Error) => void;
    const writeFailPromise = new Promise<void>((_resolve, reject) => {
      triggerWriteFail = reject;
    });
    const writeErr = new Error("stdout failed");
    await expect(
      serveSmsMcpStdio(
        {
          handle(msg) {
            const m = msg as { method?: string; id?: number };
            if (m.method === "notifications/initialized") {
              notifCalled = true;
              return Promise.resolve(undefined);
            }
            if (m.id === 1) {
              triggerWriteFail(writeErr);
            }
            return Promise.resolve({ jsonrpc: "2.0", id: m.id, result: {} });
          },
        },
        {
          maxInFlight: 2,
          input: (async function* () {
            yield "[]\n";
            await new Promise((resolve) => setImmediate(resolve));
            yield `${JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }, initialized])}\n`;
          })(),
          write: () => writeFailPromise,
        },
      ),
    ).rejects.toBe(writeErr);
    expect(notifCalled).toBe(false);
  });

  test("ignores JSON-RPC notifications with non-object params without emitting stdio replies", async () => {
    const server = createSmsMcpServer(createSmsClient({ adapters: [memory()] }));
    const frames: unknown[] = [];
    await serveSmsMcpStdio(server, {
      input: (async function* () {
        yield '{"jsonrpc":"2.0","method":"notifications/initialized","params":[]}\n';
        yield '{"jsonrpc":"2.0","method":"notifications/progress","params":"bad"}\n';
        yield '[{"jsonrpc":"2.0","method":"notifications/initialized","params":123},{"jsonrpc":"2.0","id":7,"method":"ping"}]\n';
      })(),
      write: (line) => {
        frames.push(JSON.parse(line));
      },
    });
    expect(frames).toEqual([[{ jsonrpc: "2.0", id: 7, result: {} }]]);
  });

  test("rejects JSON-RPC batch arrays on stdio after negotiating 2025-06-18 while allowing 2025-03-26", async () => {
    // 1. Both separate chunks and same-chunk pipelined batch after 2025-06-18 initialize are rejected before dispatch.
    const handledMethods: string[] = [];
    const baseServer = createSmsMcpServer(createSmsClient({ adapters: [memory()] }));
    const spyServer = {
      handle(msg: unknown, ctx?: { readonly signal?: AbortSignal }) {
        if (typeof msg === "object" && msg !== null && "method" in msg && typeof msg.method === "string") {
          handledMethods.push(msg.method);
        }
        return baseServer.handle(msg, ctx);
      },
    };
    const init20250618 = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    const batchPing = JSON.stringify([{ jsonrpc: "2.0", id: 2, method: "ping" }]);
    const singlePing = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" });

    const frames0618: Array<{ id: unknown; result?: unknown; error?: { code: number; message: string } }> = [];
    await serveSmsMcpStdio(spyServer, {
      input: (async function* () {
        // Pipelined in the same chunk: initialize + batch + single request.
        yield `${init20250618}\n${batchPing}\n${singlePing}\n`;
      })(),
      write: (line) => {
        frames0618.push(JSON.parse(line) as { id: unknown; result?: unknown; error?: { code: number; message: string } });
      },
    });
    expect(handledMethods).toEqual(["initialize", "ping"]);
    expect(frames0618.find((f) => f.id === 1)?.result).toMatchObject({ protocolVersion: "2025-06-18" });
    expect(frames0618.find((f) => f.id === null)?.error).toEqual({
      code: JSON_RPC_ERROR_CODES.invalidRequest,
      message: "Batch requests are not supported in MCP protocol version 2025-06-18",
    });
    expect(frames0618.find((f) => f.id === 3)?.result).toEqual({});

    // 2. Negotiating 2025-03-26 still allows legacy JSON-RPC batches.
    const init20250326 = JSON.stringify({
      jsonrpc: "2.0",
      id: 10,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    const frames0326: unknown[] = [];
    await serveSmsMcpStdio(baseServer, {
      input: (async function* () {
        yield `${init20250326}\n${batchPing}\n`;
      })(),
      write: (line) => {
        frames0326.push(JSON.parse(line));
      },
    });
    expect(frames0326).toHaveLength(2);
    expect(frames0326[1]).toEqual([{ jsonrpc: "2.0", id: 2, result: {} }]);

    // 3. Queued cancelled initialize settles negotiation immediately so a deferred batch can cancel an in-flight request.
    let slowAborted = false;
    const deadlockFrames: unknown[] = [];
    await serveSmsMcpStdio(
      {
        async handle(msg, ctx) {
          const m = msg as { id: number; method: string };
          if (m.id === 1) {
            await new Promise<void>((resolve) => {
              ctx?.signal?.addEventListener("abort", () => {
                slowAborted = true;
                resolve();
              });
            });
            return undefined;
          }
          return { jsonrpc: "2.0", id: m.id, result: {} };
        },
      },
      {
        maxInFlight: 1,
        input: (async function* () {
          yield `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "slow" })}\n`;
          yield `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`;
          yield `${JSON.stringify([{ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }, { jsonrpc: "2.0", id: 3, method: "ping" }])}\n`;
          yield `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })}\n`;
        })(),
        write: (line) => {
          deadlockFrames.push(JSON.parse(line));
        },
      },
    );
    expect(slowAborted).toBe(true);
    expect(deadlockFrames).toEqual([[{ jsonrpc: "2.0", id: 3, result: {} }]]);

    // 4. Standalone cancellation cancels a request waiting inside a deferred legacy batch.
    let releaseInit!: () => void;
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });
    const deferredCancelHandled: number[] = [];
    const deferredCancelFrames: unknown[] = [];
    await serveSmsMcpStdio(
      {
        async handle(msg) {
          const m = msg as { id: number; method: string };
          deferredCancelHandled.push(m.id);
          if (m.method === "initialize") {
            await initGate;
            return { jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-03-26" } };
          }
          return { jsonrpc: "2.0", id: m.id, result: {} };
        },
      },
      {
        input: (async function* () {
          yield `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })}\n`;
          yield `${JSON.stringify([{ jsonrpc: "2.0", id: 2, method: "ping" }, { jsonrpc: "2.0", id: 3, method: "ping" }])}\n`;
          yield `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })}\n`;
          releaseInit();
        })(),
        write: (line) => {
          deferredCancelFrames.push(JSON.parse(line));
        },
      },
    );
    expect(deferredCancelHandled).toEqual([1, 3]);
    expect(deferredCancelFrames).toEqual([
      { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } },
      [{ jsonrpc: "2.0", id: 3, result: {} }],
    ]);

    // 5. Negotiation follows the actual wire-serialized initialize reply (BigInt -> -32603, toJSON override -> 2025-03-26)
    // and preserves options.write receiver `this`.
    for (const mode of ["bigint", "tojson"] as const) {
      const writerObj = {
        frames: [] as unknown[],
        input: (async function* () {
          yield `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`;
          yield `${JSON.stringify([{ jsonrpc: "2.0", id: 2, method: "ping" }])}\n`;
        })(),
        write(line: string) {
          this.frames.push(JSON.parse(line));
        },
      };
      await serveSmsMcpStdio(
        {
          async handle(msg) {
            const m = msg as { id: number; method: string };
            if (m.method === "initialize") {
              if (mode === "bigint") {
                return { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", extra: 1n } };
              }
              return {
                jsonrpc: "2.0",
                id: 1,
                result: { protocolVersion: "2025-06-18" },
                toJSON() {
                  return { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } };
                },
              };
            }
            return { jsonrpc: "2.0", id: m.id, result: {} };
          },
        },
        writerObj,
      );
      expect(writerObj.frames).toHaveLength(2);
      expect(writerObj.frames[1]).toEqual([{ jsonrpc: "2.0", id: 2, result: {} }]);
    }

    // 6. Batched initialize settles negotiation immediately once its own handler returns
    // so a following batch can cancel a slow sibling without deadlocking.
    let batchSiblingAborted = false;
    const batchInitFrames: unknown[] = [];
    await serveSmsMcpStdio(
      {
        async handle(msg, ctx) {
          const m = msg as { id: number; method: string };
          if (m.method === "initialize") {
            return { jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-03-26" } };
          }
          if (m.method === "slow") {
            await new Promise<void>((resolve) => {
              ctx?.signal?.addEventListener("abort", () => {
                batchSiblingAborted = true;
                resolve();
              });
            });
            return undefined;
          }
          return { jsonrpc: "2.0", id: m.id, result: {} };
        },
      },
      {
        maxInFlight: 2,
        input: (async function* () {
          yield `${JSON.stringify([
            { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
            { jsonrpc: "2.0", id: 2, method: "slow" },
          ])}\n`;
          yield `${JSON.stringify([
            { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } },
            { jsonrpc: "2.0", id: 3, method: "ping" },
          ])}\n`;
        })(),
        write: (line) => {
          batchInitFrames.push(JSON.parse(line));
        },
      },
    );
    expect(batchSiblingAborted).toBe(true);
    expect(batchInitFrames).toHaveLength(2);
    expect(batchInitFrames).toContainEqual([{ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } }]);
    expect(batchInitFrames).toContainEqual([{ jsonrpc: "2.0", id: 3, result: {} }]);

    // 7. A cancellation inside an earlier deferred batch does not suppress a request first introduced in a later batch.
    let releaseInit2!: () => void;
    const initGate2 = new Promise<void>((resolve) => {
      releaseInit2 = resolve;
    });
    const orderHandled: number[] = [];
    const orderFrames: unknown[] = [];
    await serveSmsMcpStdio(
      {
        async handle(msg) {
          const m = msg as { id: number; method: string };
          orderHandled.push(m.id);
          if (m.method === "initialize") {
            await initGate2;
            return { jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-03-26" } };
          }
          return { jsonrpc: "2.0", id: m.id, result: {} };
        },
      },
      {
        input: (async function* () {
          yield `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })}\n`;
          yield `${JSON.stringify([
            { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99 } },
            { jsonrpc: "2.0", id: 2, method: "ping" },
          ])}\n`;
          yield `${JSON.stringify([{ jsonrpc: "2.0", id: 99, method: "ping" }])}\n`;
          releaseInit2();
        })(),
        write: (line) => {
          orderFrames.push(JSON.parse(line));
        },
      },
    );
    expect(orderHandled).toEqual([1, 2, 99]);
    expect(orderFrames).toEqual([
      { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } },
      [{ jsonrpc: "2.0", id: 2, result: {} }],
      [{ jsonrpc: "2.0", id: 99, result: {} }],
    ]);

    // 8. A legacy batch containing a confirmed sms_send followed by its cancellation never sends.
    const liveAdapter = memory({ from: "+15005550006" });
    const liveMcp = createSmsMcpServer(createSmsClient({ adapters: [liveAdapter] }), { allowLiveSend: true });
    const sameBatchFrames: unknown[] = [];
    await serveSmsMcpStdio(liveMcp, {
      input: (async function* () {
        yield `${init20250326}\n`;
        yield `${JSON.stringify([
          {
            jsonrpc: "2.0",
            id: 50,
            method: "tools/call",
            params: {
              name: "sms_send",
              arguments: { to: "+14155550123", body: "do not send", confirmSend: true },
            },
          },
          { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 50 } },
          { jsonrpc: "2.0", id: 51, method: "ping" },
        ])}\n`;
      })(),
      write: (line) => {
        sameBatchFrames.push(JSON.parse(line));
      },
    });
    expect(liveAdapter.sent).toHaveLength(0);
    expect(sameBatchFrames).toHaveLength(2);
    expect(sameBatchFrames[1]).toEqual([{ jsonrpc: "2.0", id: 51, result: {} }]);
  });

});

describe("createStdioLineWriter lifecycle", () => {
  test("validates stream shape and requires off or removeListener", () => {
    expect(() => createStdioLineWriter(null as unknown as StdioWritableStream)).toThrow(ConfigurationError);
    expect(() =>
      createStdioLineWriter({
        write: () => true,
        on: () => undefined,
        once: () => undefined,
      } as unknown as StdioWritableStream),
    ).toThrow(ConfigurationError);
  });

  test("waits for both callback and drain under backpressure and forwards stream errors once", async () => {
    const errorListeners = new Set<(error: Error) => void>();
    const closeListeners = new Set<() => void>();
    const drainListeners = new Set<() => void>();
    const written: string[] = [];
    let nextOk = true;
    let deferCallback: ((error?: Error | null) => void) | undefined;

    const fakeStream: StdioWritableStream = {
      write(chunk, cb) {
        written.push(chunk);
        if (!nextOk) {
          deferCallback = cb;
          return false;
        }
        cb?.(null);
        return true;
      },
      on(event: "error" | "close", listener: ((error: Error) => void) | (() => void)) {
        if (event === "error") {
          errorListeners.add(listener as (error: Error) => void);
        } else {
          closeListeners.add(listener as () => void);
        }
      },
      once(_event, listener) {
        drainListeners.add(listener);
      },
      off(event: "drain" | "close" | "error", listener: (() => void) | ((error: Error) => void)) {
        if (event === "drain") {
          drainListeners.delete(listener as () => void);
        } else if (event === "close") {
          closeListeners.delete(listener as () => void);
        } else {
          errorListeners.delete(listener as (error: Error) => void);
        }
      },
    };

    const observedErrors: Error[] = [];
    const writer = createStdioLineWriter(fakeStream, {
      onError: (err) => {
        observedErrors.push(err);
      },
    });
    expect(errorListeners.size).toBe(1);
    expect(closeListeners.size).toBe(1);

    await writer("line-1\n");
    expect(written).toEqual(["line-1\n"]);

    nextOk = false;
    let settled = false;
    const second = writer("line-2\n").then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(drainListeners.size).toBe(1);

    deferCallback?.(null);
    await Promise.resolve();
    expect(settled).toBe(false);

    for (const listener of drainListeners) {
      drainListeners.delete(listener);
      listener();
    }
    await second;
    expect(settled).toBe(true);
    expect(drainListeners.size).toBe(0);

    const third = writer("line-3\n");
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    for (const listener of errorListeners) {
      listener(epipe);
    }
    await expect(third).rejects.toBe(epipe);
    await expect(writer("line-4\n")).rejects.toBe(epipe);
    expect(writer.error()).toBe(epipe);
    expect(observedErrors).toEqual([epipe]);

    deferCallback?.(null);
    writer.dispose();
    expect(errorListeners.size).toBe(0);
    expect(closeListeners.size).toBe(0);
  });

  test("detaches listeners synchronously on idle dispose and rejects later writes", async () => {
    const writable = new Writable({ write(_c, _e, cb) { cb(null); } });
    const writer = createStdioLineWriter(writable);
    expect(writable.listenerCount("error")).toBe(1);
    expect(writable.listenerCount("close")).toBe(1);
    writer.dispose();
    expect(writable.listenerCount("error")).toBe(0);
    expect(writable.listenerCount("close")).toBe(0);
    await expect(writer("after-dispose\n")).rejects.toThrow("disposed");
  });

  test("rejects backpressured and subsequent writes when Writable closes prematurely", async () => {
    const closingWritable = new Writable({
      highWaterMark: 1,
      write(_chunk, _enc, cb) {
        this.destroy();
        cb(null);
      },
    });
    const closeWriter = createStdioLineWriter(closingWritable);
    await expect(closeWriter("12345\n")).rejects.toThrow("closed");
    closeWriter.dispose();
    expect(closingWritable.listenerCount("drain")).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closingWritable.listenerCount("error")).toBe(0);
    expect(closingWritable.listenerCount("close")).toBe(0);

    const deadWriter = createStdioLineWriter(closingWritable);
    await expect(deadWriter("more\n")).rejects.toThrow("closed");
    deadWriter.dispose();
  });

  test("absorbs queued EPIPE error when disposed in finally after write callback failure", async () => {
    const epipeWritable = new Writable({
      write(_chunk, _enc, cb) {
        queueMicrotask(() => cb(Object.assign(new Error("write EPIPE"), { code: "EPIPE" })));
      },
    });
    const epipeWriter = createStdioLineWriter(epipeWritable);
    try {
      await expect(epipeWriter("boom\n")).rejects.toThrow("EPIPE");
    } finally {
      epipeWriter.dispose();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(epipeWritable.listenerCount("error")).toBe(0);
    expect(epipeWritable.listenerCount("close")).toBe(0);
  });

  test("absorbs late EPIPE error when disposed while a write callback is still pending", async () => {
    let finishPending!: (err?: Error | null) => void;
    const lateErrorWritable = new Writable({
      write(_chunk, _enc, cb) {
        finishPending = cb;
      },
    });
    const lateWriter = createStdioLineWriter(lateErrorWritable);
    const lateWrite = lateWriter("pending\n");
    lateWriter.dispose();
    await expect(lateWrite).rejects.toThrow("disposed");
    finishPending(Object.assign(new Error("late EPIPE"), { code: "EPIPE" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lateErrorWritable.listenerCount("error")).toBe(0);
    expect(lateErrorWritable.listenerCount("close")).toBe(0);
  });

  test.each([true, false])(
    "holds error listener across async _destroy failure after write error (emitClose=%s)",
    async (emitClose) => {
      const asyncDestroyWritable = new Writable({
        emitClose,
        write(_chunk, _enc, cb) {
          cb(Object.assign(new Error("async destroy EPIPE"), { code: "EPIPE" }));
        },
        destroy(err, cb) {
          setTimeout(() => cb(err), 30);
        },
      });
      const asyncWriter = createStdioLineWriter(asyncDestroyWritable);
      try {
        await expect(asyncWriter("boom\n")).rejects.toThrow("EPIPE");
      } finally {
        asyncWriter.dispose();
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(asyncDestroyWritable.listenerCount("error")).toBe(0);
      expect(asyncDestroyWritable.listenerCount("close")).toBe(0);
    },
  );

  test.each([false, true])(
    "absorbs queued error from idle destroy(error) on dispose (createdLate=%s)",
    async (createdLate) => {
      const writable = new Writable({ write(_c, _e, cb) { cb(null); } });
      let writer: ReturnType<typeof createStdioLineWriter>;
      if (!createdLate) {
        writer = createStdioLineWriter(writable);
      }
      writable.destroy(Object.assign(new Error("idle EPIPE"), { code: "EPIPE" }));
      if (createdLate) {
        writer = createStdioLineWriter(writable);
      }
      writer!.dispose();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(writable.listenerCount("error")).toBe(0);
      expect(writable.listenerCount("close")).toBe(0);
    },
  );

  test.each(["finish", "no-close"] as const)(
    "rejects backpressured write when Writable terminates without close (%s)",
    async (mode) => {
      let releaseWrite!: () => void;
      const noCloseWritable = new Writable({
        highWaterMark: 1,
        autoDestroy: mode !== "finish",
        emitClose: mode !== "no-close",
        write(_chunk, _enc, cb) {
          releaseWrite = () => cb(null);
        },
      });
      const noCloseWriter = createStdioLineWriter(noCloseWritable);
      const pending = noCloseWriter("12345\n");
      if (mode === "finish") {
        noCloseWritable.end();
      } else {
        noCloseWritable.destroy();
      }
      releaseWrite();
      await expect(pending).rejects.toThrow("closed");
      expect(noCloseWritable.listenerCount("drain")).toBe(0);
      noCloseWriter.dispose();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(noCloseWritable.listenerCount("error")).toBe(0);
      expect(noCloseWritable.listenerCount("close")).toBe(0);
    },
  );

  test.each([true, false])(
    "holds error listener across clean destroy() whose async _destroy fails (emitClose=%s)",
    async (emitClose) => {
      const cleanDestroyFails = new Writable({
        emitClose,
        write(_c, _e, cb) {
          cb(null);
        },
        destroy(_err, cb) {
          setTimeout(() => cb(Object.assign(new Error("async clean destroy failed"), { code: "EPIPE" })), 30);
        },
      });
      const w = createStdioLineWriter(cleanDestroyFails);
      cleanDestroyFails.destroy();
      w.dispose();
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(cleanDestroyFails.listenerCount("error")).toBe(0);
      expect(cleanDestroyFails.listenerCount("close")).toBe(0);
    },
  );

  test("releases listeners after clean emitClose:false async _destroy completes", async () => {
    const cleanDestroyOk = new Writable({
      emitClose: false,
      write(_c, _e, cb) {
        cb(null);
      },
      destroy(err, cb) {
        setTimeout(() => cb(err), 30);
      },
    });
    const w = createStdioLineWriter(cleanDestroyOk);
    cleanDestroyOk.destroy();
    w.dispose();
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(cleanDestroyOk.listenerCount("error")).toBe(0);
    expect(cleanDestroyOk.listenerCount("close")).toBe(0);
  });

  test("releases listeners on already-errored autoDestroy:false stream via one-turn fallback", async () => {
    const alreadyErrored = new Writable({
      autoDestroy: false,
      write(_c, _e, cb) {
        cb(new Error("earlier write error"));
      },
    });
    const firstError = new Promise<void>((resolve) => {
      alreadyErrored.once("error", () => resolve());
    });
    alreadyErrored.write("x", () => {});
    await firstError;
    const w = createStdioLineWriter(alreadyErrored);
    w.dispose();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(alreadyErrored.listenerCount("error")).toBe(0);
    expect(alreadyErrored.listenerCount("close")).toBe(0);
  });

  test("does not invoke onError when a disposed backpressured autoDestroy:false writer ends normally", async () => {
    let releaseWrite!: () => void;
    const normalEnd = new Writable({
      highWaterMark: 1,
      autoDestroy: false,
      write(_c, _e, cb) {
        releaseWrite = () => cb(null);
      },
    });
    const observerCalls: Error[] = [];
    const w = createStdioLineWriter(normalEnd, {
      onError: (err) => {
        observerCalls.push(err);
      },
    });
    const pending = w("12345\n");
    w.dispose();
    await expect(pending).rejects.toThrow("disposed");
    normalEnd.end();
    releaseWrite();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(observerCalls).toEqual([]);
    expect(w.error()).toBeUndefined();
    expect(normalEnd.listenerCount("drain")).toBe(0);
    expect(normalEnd.listenerCount("error")).toBe(0);
    expect(normalEnd.listenerCount("close")).toBe(0);
  });
});

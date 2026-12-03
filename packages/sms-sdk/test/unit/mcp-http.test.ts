import { describe, expect, test } from "bun:test";
import { ConfigurationError, createSmsClient } from "../../src/index.js";
import {
  createSmsMcpHttpHandler,
  createSmsMcpServer,
  serveSmsMcpStdio,
  type SmsMcpServer,
} from "../../src/mcp/index.js";
import { memory } from "../../src/testing/index.js";

describe("createSmsMcpHttpHandler", () => {
  test("enforces origin allowlist, method, authorization, protocol version, content-type, and body limit", async () => {
    const sms = createSmsClient({ adapters: [memory()] });
    const server = createSmsMcpServer(sms);
    const handler = createSmsMcpHttpHandler(server, {
      authorize: (req) => req.headers.get("authorization") === "Bearer ok",
      allowedOrigins: ["https://app.example.com"],
      maxBodyBytes: 256,
    });

    const badOrigin = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { origin: "https://evil.example.com", authorization: "Bearer ok", "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(badOrigin.status).toBe(403);

    const getReq = await handler(new Request("https://mcp.example.com", { method: "GET" }));
    expect(getReq.status).toBe(405);
    expect(getReq.headers.get("allow")).toBe("POST");

    const unauth = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(unauth.status).toBe(401);

    const badVer = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: {
          authorization: "Bearer ok",
          "content-type": "application/json",
          "mcp-protocol-version": "1999-01-01",
        },
        body: "{}",
      }),
    );
    expect(badVer.status).toBe(400);

    const badType = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { authorization: "Bearer ok", "content-type": "text/plain" },
        body: "{}",
      }),
    );
    expect(badType.status).toBe(415);

    const bogusCt = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { authorization: "Bearer ok", "content-type": "text/plain; note=application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
      }),
    );
    expect(bogusCt.status).toBe(415);

    const tooBig = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { authorization: "Bearer ok", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", pad: "x".repeat(300) }),
      }),
    );
    expect(tooBig.status).toBe(413);

    const failingAuth = createSmsMcpHttpHandler(server, {
      authorize: async () => {
        throw new Error("auth down");
      },
    });
    const authErr = await failingAuth(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 14, method: "ping" }),
      }),
    );
    expect(authErr.status).toBe(500);
  });

  test("negotiates JSON and SSE responses via Accept headers including representation parameters", async () => {
    const sms = createSmsClient({ adapters: [memory()] });
    const server = createSmsMcpServer(sms);
    const handler = createSmsMcpHttpHandler(server, {
      authorize: (req) => req.headers.get("authorization") === "Bearer ok",
      allowedOrigins: ["https://app.example.com"],
    });

    const okJson = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: {
          origin: "https://app.example.com",
          authorization: "Bearer ok",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }),
      }),
    );
    expect(okJson.status).toBe(200);
    expect(await okJson.json()).toEqual({ jsonrpc: "2.0", id: 7, result: {} });

    const okSse = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: {
          authorization: "Bearer ok",
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" }),
      }),
    );
    expect(okSse.status).toBe(200);
    expect(okSse.headers.get("content-type")).toBe("text/event-stream");
    expect(await okSse.text()).toContain('data: {"jsonrpc":"2.0","id":8,"result":{}}');

    const qSse = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: {
          authorization: "Bearer ok",
          "content-type": "application/json",
          accept: "application/json;q=0, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" }),
      }),
    );
    expect(qSse.status).toBe(200);
    expect(qSse.headers.get("content-type")).toBe("text/event-stream");

    const notAcc = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { authorization: "Bearer ok", "content-type": "application/json", accept: "text/xml" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" }),
      }),
    );
    expect(notAcc.status).toBe(406);

    const isoJson = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: {
          authorization: "Bearer ok",
          "content-type": "application/json",
          accept: "application/json;charset=iso-8859-1;q=1, application/json;q=0, text/event-stream;q=0.5",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 15, method: "ping" }),
      }),
    );
    expect(isoJson.status).toBe(200);
    expect(isoJson.headers.get("content-type")).toBe("text/event-stream");

    const excludedUtf8 = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: {
          authorization: "Bearer ok",
          "content-type": "application/json",
          accept: "application/json;q=1, application/json;charset=utf-8;q=0, text/event-stream;q=0.5",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 16, method: "ping" }),
      }),
    );
    expect(excludedUtf8.status).toBe(200);
    expect(excludedUtf8.headers.get("content-type")).toBe("text/event-stream");

    const quotedUtf8 = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: {
          authorization: "Bearer ok",
          "content-type": "application/json",
          accept: 'application/json;charset="UTF-8";q=0.9, text/event-stream;q=0.5',
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 17, method: "ping" }),
      }),
    );
    expect(quotedUtf8.status).toBe(200);
    expect(quotedUtf8.headers.get("content-type")).toContain("application/json");
  });

  test("handles notifications, rejects 2025-06-18 batches, and guards already-consumed bodies", async () => {
    const sms = createSmsClient({ adapters: [memory()] });
    const server = createSmsMcpServer(sms);
    const handler = createSmsMcpHttpHandler(server, {
      authorize: (req) => req.headers.get("authorization") === "Bearer ok",
    });

    const notif = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { authorization: "Bearer ok", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      }),
    );
    expect(notif.status).toBe(202);

    // JSON-RPC 2.0 §4.1: notifications with non-object params still produce 202 and no reply body.
    for (const badParams of [[1, 2], "bad", 42]) {
      const badNotif = await handler(
        new Request("https://mcp.example.com", {
          method: "POST",
          headers: { authorization: "Bearer ok", "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/custom", params: badParams }),
        }),
      );
      expect(badNotif.status).toBe(202);
      expect(await badNotif.text()).toBe("");
    }

    const batch202506 = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: {
          authorization: "Bearer ok",
          "content-type": "application/json",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify([{ jsonrpc: "2.0", id: 12, method: "ping" }]),
      }),
    );
    expect(batch202506.status).toBe(400);

    const consumed = new Request("https://mcp.example.com", {
      method: "POST",
      headers: { authorization: "Bearer ok", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 13, method: "ping" }),
    });
    await consumed.text();
    expect((await handler(consumed)).status).toBe(400);
  });

  test("aborts cleanly before auth, during body reading, and before single-request dispatch", async () => {
    let authCalls = 0;
    let handleCalls = 0;
    const handler = createSmsMcpHttpHandler(
      {
        async handle() {
          handleCalls += 1;
          return { jsonrpc: "2.0", id: 1, result: {} };
        },
      },
      {
        authorize: () => {
          authCalls += 1;
          return true;
        },
      },
    );

    // 1. Pre-aborted streaming POST cancels the unread body and never runs authorize or server.handle.
    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortedCancelled = false;
    const preAbortedBody = new ReadableStream<Uint8Array>({
      start() {},
      cancel() {
        preAbortedCancelled = true;
      },
    });
    const res1 = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        signal: preAborted.signal,
        headers: { "content-type": "application/json" },
        body: preAbortedBody,
      }),
    );
    expect(res1.status).toBe(499);
    expect(preAbortedCancelled).toBe(true);
    expect(authCalls).toBe(0);
    expect(handleCalls).toBe(0);

    // 2. Aborting during a stalled body stream cancels reading immediately without hanging.
    const midRead = new AbortController();
    let streamCancelled = false;
    const stalledStream = new ReadableStream<Uint8Array>({
      start() {},
      cancel() {
        streamCancelled = true;
      },
    });
    const pendingRes = handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        signal: midRead.signal,
        headers: { "content-type": "application/json" },
        body: stalledStream,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    midRead.abort();
    const res2 = await Promise.race([
      pendingRes,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("timed out waiting for abort")), 200)),
    ]);
    expect(res2.status).toBe(499);
    expect(streamCancelled).toBe(true);
    expect(handleCalls).toBe(0);

    // 3. Aborting during a stalled or abort-rejecting authorize returns 499 immediately (never 500 or hang).
    const stalledAuthAc = new AbortController();
    let stalledAuthBodyCancelled = false;
    const stalledAuthHandler = createSmsMcpHttpHandler(
      {
        async handle() {
          handleCalls += 1;
          return { jsonrpc: "2.0", id: 2, result: {} };
        },
      },
      {
        authorize: () => new Promise<boolean>(() => {}),
      },
    );
    const pendingStalledAuth = stalledAuthHandler(
      new Request("https://mcp.example.com", {
        method: "POST",
        signal: stalledAuthAc.signal,
        headers: { "content-type": "application/json" },
        body: new ReadableStream<Uint8Array>({
          start() {},
          cancel() {
            stalledAuthBodyCancelled = true;
          },
        }),
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    stalledAuthAc.abort();
    const res3 = await Promise.race([
      pendingStalledAuth,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("stalled auth hung")), 200)),
    ]);
    expect(res3.status).toBe(499);
    expect(stalledAuthBodyCancelled).toBe(true);
    expect(handleCalls).toBe(0);

    const rejectingAuthAc = new AbortController();
    const rejectingAuthHandler = createSmsMcpHttpHandler(
      {
        async handle() {
          handleCalls += 1;
          return { jsonrpc: "2.0", id: 3, result: {} };
        },
      },
      {
        authorize: async () => {
          rejectingAuthAc.abort();
          throw new Error("aborted during auth");
        },
      },
    );
    const res4 = await rejectingAuthHandler(
      new Request("https://mcp.example.com", {
        method: "POST",
        signal: rejectingAuthAc.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" }),
      }),
    );
    expect(res4.status).toBe(499);
    expect(handleCalls).toBe(0);

    // 4. Rejecting authorize with a revoked Proxy returns 500 instead of throwing.
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const revokedAuthHandler = createSmsMcpHttpHandler(
      {
        async handle() {
          handleCalls += 1;
          return { jsonrpc: "2.0", id: 4, result: {} };
        },
      },
      {
        authorize: () => Promise.reject(revoked.proxy),
      },
    );
    const res5 = await revokedAuthHandler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
      }),
    );
    expect(res5.status).toBe(500);
    expect(handleCalls).toBe(0);
  });

  test("returns 499 immediately when a dispatched single handler ignores request.signal", async () => {
    const ac = new AbortController();
    const handler = createSmsMcpHttpHandler(
      {
        handle: () => new Promise(() => {}),
      },
      { authorize: () => true },
    );
    const pending = handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        signal: ac.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    ac.abort();
    const res = await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("single dispatch hung on abort")), 200)),
    ]);
    expect(res.status).toBe(499);
  });

  test("keeps response IDs unambiguous under stdio overload and in legacy HTTP batches", async () => {
    const adapter = memory();
    const sms = createSmsClient({ adapters: [adapter] });
    const server = createSmsMcpServer(sms);

    // Legacy HTTP batch with duplicate request IDs executes once and emits unique non-null IDs.
    const handler = createSmsMcpHttpHandler(server, { authorize: () => true });
    const batchRes = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": "2025-03-26",
        },
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 7, method: "ping" },
          { jsonrpc: "2.0", id: 7, method: "ping" },
          { jsonrpc: "2.0", id: 7, method: "" },
        ]),
      }),
    );
    expect(batchRes.status).toBe(200);
    const batchPayload = (await batchRes.json()) as Array<{
      jsonrpc?: string;
      id: unknown;
      result?: unknown;
      error?: { message: string };
    }>;
    expect(batchPayload).toHaveLength(3);
    expect(batchPayload.filter((entry) => entry.id === 7)).toHaveLength(1);
    expect(batchPayload[0]).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
    expect(batchPayload[1]).toMatchObject({ id: null, error: { message: "Duplicate request id" } });
    expect(batchPayload[2]).toMatchObject({ id: null, error: { message: "Invalid Request" } });

    // Under stdio saturation (maxInFlight: 1, maxQueued: 0), duplicate ID gets id: null (not Server busy on id: 1).
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let startedFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      startedFirst = resolve;
    });
    const stdioFrames: Record<string, unknown>[] = [];
    const run = serveSmsMcpStdio(
      {
        async handle(msg) {
          startedFirst();
          await firstGate;
          return { jsonrpc: "2.0", id: (msg as { id: number }).id, result: { ok: true } };
        },
      },
      {
        input: (async function* () {
          yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n';
          await firstStarted;
          yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n';
          yield '{"jsonrpc":"2.0","id":1,"method":""}\n';
          await new Promise((resolve) => setImmediate(resolve));
          releaseFirst();
        })(),
        write: (line) => {
          stdioFrames.push(JSON.parse(line) as Record<string, unknown>);
        },
        maxInFlight: 1,
        maxQueued: 0,
      },
    );
    await run;
    expect(stdioFrames.filter((frame) => frame["id"] === 1)).toEqual([
      { jsonrpc: "2.0", id: 1, result: { ok: true } },
    ]);
    expect(stdioFrames.filter((frame) => frame["id"] === null)).toHaveLength(2);
  });


  test("enforces envelope-driven replies, HTTP per-item batch fault/encoding isolation, and stdio sync iterator drain", async () => {
    // 1. Stdio converts invalid raw handler responses (undefined or array) to -32603 for live requests.
    const invalidRawFrames: unknown[] = [];
    await serveSmsMcpStdio(
      {
        async handle(msg) {
          const id = (msg as { id: number }).id;
          if (id === 1 || id === 4) return undefined;
          if (id === 2 || id === 5) return [{ jsonrpc: "2.0", id, result: {} }];
          return { jsonrpc: "2.0", id, result: {} };
        },
      },
      {
        input: (async function* () {
          yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n';
          yield '[{"jsonrpc":"2.0","id":3,"method":"ping"},{"jsonrpc":"2.0","id":4,"method":"ping"},{"jsonrpc":"2.0","id":5,"method":"ping"}]\n';
        })(),
        write: (line) => {
          invalidRawFrames.push(JSON.parse(line));
        },
      },
    );
    expect(invalidRawFrames).toEqual([
      { jsonrpc: "2.0", id: 1, error: { code: -32603, message: "Internal error" } },
      { jsonrpc: "2.0", id: 2, error: { code: -32603, message: "Internal error" } },
      [
        { jsonrpc: "2.0", id: 3, result: {} },
        { jsonrpc: "2.0", id: 4, error: { code: -32603, message: "Internal error" } },
        { jsonrpc: "2.0", id: 5, error: { code: -32603, message: "Internal error" } },
      ],
    ]);

    // 2. HTTP: live request returning undefined gets -32603; throwing notification (single or batch) gets 202.
    const undefHttp = createSmsMcpHttpHandler(
      {
        async handle() {
          return undefined;
        },
      },
      { authorize: () => true },
    );
    const undefRes = await undefHttp(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    expect(undefRes.status).toBe(200);
    expect(await undefRes.json()).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "Internal error" } });

    const throwNotifHttp = createSmsMcpHttpHandler(
      {
        async handle() {
          throw new Error("boom");
        },
      },
      { authorize: () => true },
    );
    for (const payload of [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      [{ jsonrpc: "2.0", method: "notifications/initialized" }],
    ]) {
      const res = await throwNotifHttp(
        new Request("https://mcp.example.com", {
          method: "POST",
          headers: { "content-type": "application/json", "mcp-protocol-version": "2025-03-26" },
          body: JSON.stringify(payload),
        }),
      );
      expect(res.status).toBe(202);
      expect(await res.text()).toBe("");
    }

    // 3. HTTP legacy batch dispatches per-item with fault isolation and preserves classified ID on toJSON failure.
    const dispatchedIds: number[] = [];
    const batchHttp = createSmsMcpHttpHandler(
      {
        async handle(msg) {
          const id = (msg as { id: number }).id;
          dispatchedIds.push(id);
          if (id === 2) throw new Error("item 2 boom");
          if (id === 3) {
            return {
              toJSON() {
                return { jsonrpc: "2.0", id: 3, result: { value: 1n } };
              },
            };
          }
          return { jsonrpc: "2.0", id, result: {} };
        },
      },
      { authorize: () => true },
    );
    for (const accept of ["application/json", "text/event-stream"]) {
      const res = await batchHttp(
        new Request("https://mcp.example.com", {
          method: "POST",
          headers: { "content-type": "application/json", accept, "mcp-protocol-version": "2025-03-26" },
          body: JSON.stringify([
            { jsonrpc: "2.0", id: 1, method: "ping" },
            { jsonrpc: "2.0", id: 2, method: "ping" },
            { jsonrpc: "2.0", id: 3, method: "ping" },
          ]),
        }),
      );
      const body = await res.text();
      const parsed =
        accept === "application/json"
          ? (JSON.parse(body) as unknown[])
          : body
              .split("\n")
              .filter((line) => line.startsWith("data: "))
              .map((line) => JSON.parse(line.slice(6)) as unknown);
      expect(parsed).toEqual([
        { jsonrpc: "2.0", id: 1, result: {} },
        { jsonrpc: "2.0", id: 2, error: { code: -32603, message: "Internal error" } },
        { jsonrpc: "2.0", id: 3, error: { code: -32603, message: "Internal error" } },
      ]);
    }
    expect(dispatchedIds).toEqual([1, 2, 3, 1, 2, 3]);

    // 4. Stdio synchronous iterator throw still drains pending writes before rejecting.
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const ioErr = new Error("sync EIO");
    let cursor = 0;
    let settled = false;
    let wrote = false;
    const op = serveSmsMcpStdio(
      {
        async handle(msg) {
          return { jsonrpc: "2.0", id: (msg as { id: number }).id, result: {} };
        },
      },
      {
        input: {
          [Symbol.asyncIterator]() {
            return {
              next() {
                if (cursor === 0) {
                  cursor += 1;
                  return Promise.resolve({ value: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n', done: false });
                }
                throw ioErr;
              },
            };
          },
        },
        async write() {
          wrote = true;
          await writeGate;
        },
      },
    ).catch((err) => {
      settled = true;
      return err;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(wrote).toBe(true);
    expect(settled).toBe(false);
    releaseWrite();
    expect(await op).toBe(ioErr);
  });


  test("bounds legacy HTTP batch concurrency while preserving reply order", async () => {
    const sms = createSmsClient({ adapters: [memory()] });
    const realServer = createSmsMcpServer(sms);
    expect(() =>
      createSmsMcpHttpHandler(realServer, { authorize: () => true, maxBatchConcurrency: 0 }),
    ).toThrow(ConfigurationError);
    expect(() =>
      createSmsMcpHttpHandler(realServer, { authorize: () => true, maxBatchConcurrency: 101 }),
    ).toThrow(ConfigurationError);
    expect(() =>
      createSmsMcpHttpHandler(realServer, {
        authorize: () => true,
        maxBatchConcurrency: null as unknown as number,
      }),
    ).toThrow(ConfigurationError);

    let active = 0;
    let maxActive = 0;
    const handler = createSmsMcpHttpHandler(
      {
        async handle(message) {
          const req = message as { id: number };
          active += 1;
          maxActive = Math.max(maxActive, active);
          try {
            // Make earlier items resolve slightly slower to prove output stays in input order.
            await new Promise((resolve) => setTimeout(resolve, (20 - req.id) % 5));
            return { jsonrpc: "2.0", id: req.id, result: { echoed: req.id } };
          } finally {
            active -= 1;
          }
        },
      },
      { authorize: () => true, maxBatchConcurrency: 4 },
    );

    const batch = Array.from({ length: 20 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "ping" }));
    const response = await handler(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": "2025-03-26",
        },
        body: JSON.stringify(batch),
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Array<{ id: number; result: { echoed: number } }>;
    expect(body.map((entry) => entry.id)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(body.map((entry) => entry.result.echoed)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(4);

    // Aborting the request stops workers from starting queued batch items.
    const ac = new AbortController();
    const startedIds: number[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const abortHandler = createSmsMcpHttpHandler(
      {
        async handle(message) {
          const req = message as { id: number };
          startedIds.push(req.id);
          if (req.id === 1) {
            await firstGate;
          }
          return { jsonrpc: "2.0", id: req.id, result: {} };
        },
      },
      { authorize: () => true, maxBatchConcurrency: 1 },
    );
    const pendingAbort = abortHandler(
      new Request("https://example.com/mcp", {
        method: "POST",
        signal: ac.signal,
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": "2025-03-26",
        },
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 1, method: "ping" },
          { jsonrpc: "2.0", id: 2, method: "ping" },
          { jsonrpc: "2.0", id: 3, method: "ping" },
        ]),
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(startedIds).toEqual([1]);
    ac.abort();
    releaseFirst();
    const abortBatchRes = await pendingAbort;
    expect(abortBatchRes.status).toBe(499);
    expect(startedIds).toEqual([1]);
  });

  test("suppresses confirmed sms_send cancelled in the same legacy HTTP batch with exact ID type matching", async () => {
    const adapter = memory({ from: "+15005550006" });
    const server = createSmsMcpServer(createSmsClient({ adapters: [adapter] }), { allowLiveSend: true });
    const handler = createSmsMcpHttpHandler(server, { authorize: () => true });

    // Confirmed sms_send (id: 1) + notifications/cancelled (requestId: 1) must record 0 sends,
    // while unrelated items (including string id: "1") still succeed in input order.
    const mixedRes = await handler(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": "2025-03-26",
        },
        body: JSON.stringify([
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "sms_send",
              arguments: { to: "+14155550123", body: "do not send", confirmSend: true },
            },
          },
          { jsonrpc: "2.0", id: "1", method: "ping" },
          { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
          { jsonrpc: "2.0", id: 2, method: "ping" },
        ]),
      }),
    );
    expect(mixedRes.status).toBe(200);
    expect(await mixedRes.json()).toEqual([
      { jsonrpc: "2.0", id: "1", result: {} },
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);
    expect(adapter.sent).toHaveLength(0);

    // When every request in the batch is cancelled, return 202 with an empty body and 0 sends.
    const allCancelledRes = await handler(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": "2025-03-26",
        },
        body: JSON.stringify([
          { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 10 } },
          {
            jsonrpc: "2.0",
            id: 10,
            method: "tools/call",
            params: {
              name: "sms_send",
              arguments: { to: "+14155550123", body: "also do not send", confirmSend: true },
            },
          },
        ]),
      }),
    );
    expect(allCancelledRes.status).toBe(202);
    expect(await allCancelledRes.text()).toBe("");
    expect(adapter.sent).toHaveLength(0);

    // Duplicate ID alongside a same-batch cancellation still rejects the duplicate with id: null and 0 sends.
    const dupCancelledRes = await handler(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": "2025-03-26",
        },
        body: JSON.stringify([
          {
            jsonrpc: "2.0",
            id: 11,
            method: "tools/call",
            params: {
              name: "sms_send",
              arguments: { to: "+14155550123", body: "first", confirmSend: true },
            },
          },
          {
            jsonrpc: "2.0",
            id: 11,
            method: "tools/call",
            params: {
              name: "sms_send",
              arguments: { to: "+14155550123", body: "second", confirmSend: true },
            },
          },
          { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 11 } },
        ]),
      }),
    );
    expect(dupCancelledRes.status).toBe(200);
    expect(await dupCancelledRes.json()).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Duplicate request id" } },
    ]);
    expect(adapter.sent).toHaveLength(0);
  });

  test("forwards legacy batch notifications/cancelled to custom servers", async () => {
    const received: unknown[] = [];
    const customServer: SmsMcpServer = {
      handle: async (payload) => {
        received.push(payload);
        return undefined;
      },
    };
    const handler = createSmsMcpHttpHandler(customServer, {
      authorize: () => true,
    });

    const cancelNotification = {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 42 },
    };
    const res = await handler(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-protocol-version": "2025-03-26",
        },
        body: JSON.stringify([cancelNotification]),
      }),
    );

    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    expect(received).toEqual([cancelNotification]);
  });
});

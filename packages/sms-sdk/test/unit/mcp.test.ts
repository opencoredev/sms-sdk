import { describe, expect, test } from "bun:test";
import { Writable } from "node:stream";
import { ConfigurationError, createSmsClient } from "../../src/index.js";
import { SDK_VERSION } from "../../src/version.js";
import {
  createSmsMcpHttpHandler,
  createSmsMcpServer,
  createStdioLineWriter,
  JSON_RPC_ERROR_CODES,
  serveSmsMcpStdio,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  type StdioWritableStream,
} from "../../src/mcp/index.js";
import { memory, unknownOutcome } from "../../src/testing/index.js";

describe("createSmsMcpServer", () => {
  test("validates client and options with ConfigurationError", () => {
    const sms = createSmsClient({ adapters: [memory()] });
    expect(() => createSmsMcpServer(null as never)).toThrow(ConfigurationError);
    expect(() => createSmsMcpServer(sms, null as never)).toThrow(ConfigurationError);
    expect(() => createSmsMcpServer(sms, { name: "" })).toThrow(ConfigurationError);
    expect(() => createSmsMcpServer(sms, { version: "" })).toThrow(ConfigurationError);
    expect(() => createSmsMcpServer(sms, { allowLiveSend: "yes" as never })).toThrow(ConfigurationError);
  });

  test("handles initialize, ping, notifications, and tools/list", async () => {
    const sms = createSmsClient({ adapters: [memory()] });
    const server = createSmsMcpServer(sms);

    const init = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    expect(init).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "sms-sdk", version: SDK_VERSION },
      },
    });

    const fallbackInit = await server.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    expect(fallbackInit).toMatchObject({
      result: { protocolVersion: SUPPORTED_MCP_PROTOCOL_VERSIONS[0] },
    });

    expect(await server.handle({ jsonrpc: "2.0", id: 3, method: "ping" })).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: {},
    });

    // Notifications receive no reply.
    expect(await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeUndefined();

    const list = (await server.handle({ jsonrpc: "2.0", id: 4, method: "tools/list" })) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(list.result.tools.map((t) => t.name)).toEqual([
      "sms_capabilities",
      "sms_estimate_segments",
      "sms_validate",
      "sms_get_message",
      "sms_send",
    ]);
  });

  test("executes read-only tools: capabilities, estimate_segments, validate, get_message", async () => {
    const adapter = memory();
    const sms = createSmsClient({ adapters: [adapter] });
    const server = createSmsMcpServer(sms);

    const caps = (await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "sms_capabilities", arguments: {} },
    })) as { result: { isError: boolean; structuredContent: { ok: boolean; adapters: Array<{ name: string }> } } };
    expect(caps.result.isError).toBe(false);
    expect(caps.result.structuredContent.adapters[0]?.name).toBe("memory");

    const est = (await server.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "sms_estimate_segments", arguments: { body: "Hello 📦" } },
    })) as { result: { isError: boolean; structuredContent: { estimate: { encoding: string; segments: number } } } };
    expect(est.result.isError).toBe(false);
    expect(est.result.structuredContent.estimate.encoding).toBe("ucs2");
    expect(est.result.structuredContent.estimate.segments).toBe(1);

    const val = (await server.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "sms_validate", arguments: { to: "+14155550123", body: "Hi" } },
    })) as { result: { isError: boolean; structuredContent: { validation: { supported: boolean } } } };
    expect(val.result.isError).toBe(false);
    expect(val.result.structuredContent.validation.supported).toBe(true);

    const sent = await sms.send({ to: "+14155550123", body: "lookup me" });
    const found = (await server.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "sms_get_message", arguments: { providerId: sent.providerId } },
    })) as { result: { isError: boolean; structuredContent: { found: boolean; status: { providerId: string } } } };
    expect(found.result.isError).toBe(false);
    expect(found.result.structuredContent.found).toBe(true);
    expect(found.result.structuredContent.status.providerId).toBe(sent.providerId);

    const missing = (await server.handle({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "sms_get_message", arguments: { providerId: "does-not-exist" } },
    })) as { result: { isError: boolean; structuredContent: { found: boolean } } };
    expect(missing.result.isError).toBe(false);
    expect(missing.result.structuredContent.found).toBe(false);
  });

  test("sms_send is dry-run by default even with confirmSend: true, and sends only when allowLiveSend: true", async () => {
    const adapter = memory();
    const sms = createSmsClient({ adapters: [adapter] });

    const dryServer = createSmsMcpServer(sms);
    const preview = (await dryServer.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "sms_send",
        arguments: { to: "+14155550123", body: "hello", confirmSend: true },
      },
    })) as { result: { isError: boolean; structuredContent: { ok: boolean; dryRun: boolean; liveSendEnabled: boolean } } };
    expect(preview.result.isError).toBe(false);
    expect(preview.result.structuredContent.dryRun).toBe(true);
    expect(preview.result.structuredContent.liveSendEnabled).toBe(false);
    expect(adapter.sent).toHaveLength(0);

    const liveServer = createSmsMcpServer(sms, { allowLiveSend: true });
    // Without confirmSend: true, still dry-run.
    const unconfirmed = (await liveServer.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "sms_send", arguments: { to: "+14155550123", body: "hello" } },
    })) as { result: { isError: boolean; structuredContent: { dryRun: boolean } } };
    expect(unconfirmed.result.structuredContent.dryRun).toBe(true);
    expect(adapter.sent).toHaveLength(0);

    // With confirmSend: true and allowLiveSend: true, sends once.
    const live = (await liveServer.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "sms_send", arguments: { to: "+14155550123", body: "hello", confirmSend: true } },
    })) as { result: { isError: boolean; structuredContent: { dryRun: boolean; result: { provider: string } } } };
    expect(live.result.isError).toBe(false);
    expect(live.result.structuredContent.dryRun).toBe(false);
    expect(live.result.structuredContent.result.provider).toBe("memory");
    expect(adapter.sent).toHaveLength(1);

    // HandoffUnknownError is serialized with retrySafe: false and isError: true.
    adapter.enqueue(unknownOutcome("timeout"));
    const unknown = (await liveServer.handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "sms_send", arguments: { to: "+14155550123", body: "hello", confirmSend: true } },
    })) as { result: { isError: boolean; structuredContent: { ok: boolean; error: { code: string; retrySafe: boolean } } } };
    expect(unknown.result.isError).toBe(true);
    expect(unknown.result.structuredContent.ok).toBe(false);
    expect(unknown.result.structuredContent.error.code).toBe("handoff_unknown");
    expect(unknown.result.structuredContent.error.retrySafe).toBe(false);
  });

  test("handles JSON-RPC errors and batches", async () => {
    const sms = createSmsClient({ adapters: [memory()] });
    const server = createSmsMcpServer(sms);

    expect(await server.handle({ jsonrpc: "1.0", id: 1, method: "ping" })).toMatchObject({
      error: { code: JSON_RPC_ERROR_CODES.invalidRequest },
    });
    expect(await server.handle({ jsonrpc: "2.0", id: 1, method: "nope" })).toMatchObject({
      error: { code: JSON_RPC_ERROR_CODES.methodNotFound },
    });
    expect(
      await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nope" } }),
    ).toMatchObject({
      error: { code: JSON_RPC_ERROR_CODES.invalidParams },
    });

    const batch = (await server.handle([
      { jsonrpc: "2.0", id: "a", method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: "b", method: "ping" },
    ])) as Array<{ id: string }>;
    expect(batch.map((r) => r.id)).toEqual(["a", "b"]);
  });
});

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
});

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
});

describe("MCP protocol and transport boundary behavior", () => {
  test("rejects malformed JSON-RPC error responses, non-integer validityPeriodSec, and isolates throwing batch slots", async () => {
    const adapter = memory();
    const sms = createSmsClient({ adapters: [adapter] });
    const server = createSmsMcpServer(sms);

    // Valid client error response is ignored; malformed error objects return -32600.
    expect(await server.handle({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "ok" } })).toBeUndefined();
    expect(await server.handle({ jsonrpc: "2.0", id: 1, error: {} })).toMatchObject({
      error: { code: JSON_RPC_ERROR_CODES.invalidRequest },
    });
    expect(await server.handle({ jsonrpc: "2.0", id: 1, error: { code: "1", message: "bad" } })).toMatchObject({
      error: { code: JSON_RPC_ERROR_CODES.invalidRequest },
    });

    // validityPeriodSec enforces positive safe integer at schema boundary.
    for (const bad of [0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(
        await server.handle({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "sms_validate", arguments: { to: "+14155550123", body: "hi", validityPeriodSec: bad } },
        }),
      ).toMatchObject({ error: { code: JSON_RPC_ERROR_CODES.invalidParams } });
    }

    // Revoked proxy and throwing batch slot getter isolate to -32600 without failing siblings.
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const revokedBatch = (await server.handle([
      { jsonrpc: "2.0", id: 1, method: "ping" },
      revoked.proxy,
      { jsonrpc: "2.0", id: 3, method: "ping" },
    ])) as Array<{ id: unknown; error?: { code: number } }>;
    expect(revokedBatch.map((entry) => entry.error?.code ?? entry.id)).toEqual([1, -32600, 3]);

    const throwingBatch = [{ jsonrpc: "2.0", id: 1, method: "ping" }, null, { jsonrpc: "2.0", id: 3, method: "ping" }];
    Object.defineProperty(throwingBatch, 1, {
      get() {
        throw new Error("slot getter boom");
      },
    });
    const getterBatch = (await server.handle(throwingBatch)) as Array<{ id: unknown; error?: { code: number } }>;
    expect(getterBatch.map((entry) => entry.error?.code ?? entry.id)).toEqual([1, -32600, 3]);
  });

  test("preserves __proto__ key in fromByAdapter and lets primary send succeed when secondary lacks a sender", async () => {
    const protoAdapter = { ...memory(), name: "__proto__" };
    const protoClient = createSmsClient({ adapters: [protoAdapter] });
    const protoServer = createSmsMcpServer(protoClient, { allowLiveSend: true });
    const protoArgs = JSON.parse(
      '{"to":"+14155550123","body":"hi","fromByAdapter":{"__proto__":"+14155550125"},"confirmSend":true}',
    ) as Record<string, unknown>;
    const protoReply = (await protoServer.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "sms_send", arguments: protoArgs },
    })) as { result: { structuredContent: { ok: boolean } } };
    expect(protoReply.result.structuredContent.ok).toBe(true);
    expect(protoAdapter.sent[0]?.message.from.value).toBe("+14155550125");

    // Primary adapter has defaultFrom, secondary adapter does not.
    const primary = memory({ name: "primary", from: "+15005550006" });
    const { defaultFrom: _omitted, ...secondary } = memory({ name: "secondary" });
    const multiClient = createSmsClient({ adapters: [primary, secondary] });
    const multiServer = createSmsMcpServer(multiClient, { allowLiveSend: true });
    const multiReply = (await multiServer.handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "sms_send", arguments: { to: "+14155550123", body: "hi", confirmSend: true } },
    })) as { result: { structuredContent: { ok: boolean; dryRun: boolean } } };
    expect(multiReply.result.structuredContent).toMatchObject({ ok: true, dryRun: false });
    expect(primary.sent).toHaveLength(1);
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

  test("rejects non-boolean confirmSend on sms_send with JSON-RPC invalid params (-32602)", async () => {
    const adapter = memory();
    const sms = createSmsClient({ adapters: [adapter] });
    const server = createSmsMcpServer(sms, { allowLiveSend: true });

    const reply = await server.handle({
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: {
        name: "sms_send",
        arguments: { to: "+14155550123", body: "hi", confirmSend: "true" },
      },
    });
    expect(reply).toEqual({
      jsonrpc: "2.0",
      id: 77,
      error: { code: JSON_RPC_ERROR_CODES.invalidParams, message: "confirmSend must be a boolean" },
    });
    expect(adapter.sent).toHaveLength(0);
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
    await pendingAbort;
    expect(startedIds).toEqual([1]);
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

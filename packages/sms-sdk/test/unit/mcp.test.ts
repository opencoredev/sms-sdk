import { describe, expect, test } from "bun:test";
import { ConfigurationError, createSmsClient } from "../../src/index.js";
import {
  createSmsMcpHttpHandler,
  createSmsMcpServer,
  JSON_RPC_ERROR_CODES,
  serveSmsMcpStdio,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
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
        serverInfo: { name: "sms-sdk" },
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

    // Disallowed origin -> 403
    const badOrigin = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { origin: "https://evil.example.com", authorization: "Bearer ok", "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(badOrigin.status).toBe(403);

    // Wrong method -> 405
    const getReq = await handler(new Request("https://mcp.example.com", { method: "GET" }));
    expect(getReq.status).toBe(405);
    expect(getReq.headers.get("allow")).toBe("POST");

    // Unauthorized -> 401
    const unauth = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(unauth.status).toBe(401);

    // Unsupported protocol version -> 400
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

    // Wrong content-type -> 415
    const badType = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { authorization: "Bearer ok", "content-type": "text/plain" },
        body: "{}",
      }),
    );
    expect(badType.status).toBe(415);

    // Oversized body -> 413
    const tooBig = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { authorization: "Bearer ok", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", pad: "x".repeat(300) }),
      }),
    );
    expect(tooBig.status).toBe(413);

    // Valid JSON response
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

    // Valid SSE response when Accept requests only text/event-stream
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

    // Notification -> 202
    const notif = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { authorization: "Bearer ok", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      }),
    );
    expect(notif.status).toBe(202);

    // Content-Type media-type essence check rejects text/plain; note=application/json -> 415
    const bogusCt = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { authorization: "Bearer ok", "content-type": "text/plain; note=application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
      }),
    );
    expect(bogusCt.status).toBe(415);

    // Accept quality negotiation: application/json;q=0, text/event-stream -> SSE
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

    // Unacceptable Accept -> 406
    const notAcc = await handler(
      new Request("https://mcp.example.com", {
        method: "POST",
        headers: { authorization: "Bearer ok", "content-type": "application/json", accept: "text/xml" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" }),
      }),
    );
    expect(notAcc.status).toBe(406);

    // 2025-06-18 rejects batch requests -> 400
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

    // Already-consumed body -> 400
    const consumed = new Request("https://mcp.example.com", {
      method: "POST",
      headers: { authorization: "Bearer ok", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 13, method: "ping" }),
    });
    await consumed.text();
    expect((await handler(consumed)).status).toBe(400);

    // Throwing authorize -> 500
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
});

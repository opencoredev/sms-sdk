import { describe, expect, test } from "bun:test";
import { ConfigurationError, createSmsClient } from "../../src/index.js";
import {
  createSmsMcpHttpHandler,
  createSmsMcpServer,
  JSON_RPC_ERROR_CODES,
  type SmsMcpHttpOptions,
  type SmsMcpServer,
} from "../../src/mcp/index.js";
import { memory } from "../../src/testing/index.js";

const memoryServer = (allowLiveSend = false, adapter = memory()): SmsMcpServer =>
  createSmsMcpServer(createSmsClient({ adapters: [adapter] }), { allowLiveSend });

function post(
  body: unknown,
  headers: Record<string, string> = {},
  init: { readonly signal?: AbortSignal; readonly raw?: BodyInit } = {},
): Request {
  return new Request("https://mcp.example.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: init.raw ?? JSON.stringify(body),
    ...(init.signal === undefined ? {} : { signal: init.signal }),
  });
}

const ping = (id: string | number) => ({ jsonrpc: "2.0", id, method: "ping" });
const LEGACY = { "mcp-protocol-version": "2025-03-26" };

function handlerFor(server: SmsMcpServer, options: Partial<SmsMcpHttpOptions> = {}) {
  return createSmsMcpHttpHandler(server, { authorize: () => true, ...options });
}

describe("createSmsMcpHttpHandler request guards", () => {
  test("enforces origin, method, auth, protocol version, content type, and body limits", async () => {
    const handler = handlerFor(memoryServer(), {
      authorize: (request) => request.headers.get("authorization") === "Bearer ok",
      allowedOrigins: ["https://app.example.com"],
      maxBodyBytes: 256,
    });
    const auth = { authorization: "Bearer ok" };
    const cases: Array<readonly [Request, number]> = [
      [post(ping(1), { ...auth, origin: "https://evil.example.com" }), 403],
      [new Request("https://mcp.example.com/mcp", { method: "GET" }), 405],
      [post(ping(1)), 401],
      [post(ping(1), { ...auth, "mcp-protocol-version": "1999-01-01" }), 400],
      [post(ping(1), { ...auth, "content-type": "text/plain" }), 415],
      [post(ping(1), { ...auth, "content-type": "text/plain; note=application/json" }), 415],
      [post(ping(1), { ...auth, accept: "text/xml" }), 406],
      [post({ ...ping(1), pad: "x".repeat(300) }, auth), 413],
      [post(undefined, auth, { raw: "not json" }), 400],
      [post(undefined, auth, { raw: new Uint8Array([0x7b, 0xff, 0x7d]) }), 400],
      [post([ping(1)], { ...auth, "mcp-protocol-version": "2025-06-18" }), 400],
      [post(ping(1), { ...auth, origin: "https://app.example.com" }), 200],
    ];
    for (const [request, status] of cases) {
      expect((await handler(request)).status).toBe(status);
    }
    expect((await handler(new Request("https://mcp.example.com/mcp"))).headers.get("allow")).toBe("POST");

    const invalidUtf8 = await handler(post(undefined, auth, { raw: new Uint8Array([0x7b, 0xff, 0x7d]) }));
    expect(await invalidUtf8.json()).toMatchObject({ error: { code: JSON_RPC_ERROR_CODES.parseError } });

    const failingAuth = handlerFor(memoryServer(), {
      authorize: () => {
        throw new Error("auth down");
      },
    });
    expect((await failingAuth(post(ping(1)))).status).toBe(500);
  });

  test("validates options with ConfigurationError", () => {
    const server = memoryServer();
    expect(() => createSmsMcpHttpHandler(null as never, { authorize: () => true })).toThrow(ConfigurationError);
    expect(() => createSmsMcpHttpHandler(server, {} as never)).toThrow(ConfigurationError);
    expect(() => handlerFor(server, { allowedOrigins: [1] as never })).toThrow(ConfigurationError);
    expect(() => handlerFor(server, { maxBodyBytes: 0 })).toThrow(ConfigurationError);
    for (const bad of [0, 101, 1.5]) {
      expect(() => handlerFor(server, { maxBatchConcurrency: bad })).toThrow(ConfigurationError);
    }
  });
});

describe("createSmsMcpHttpHandler responses", () => {
  test("negotiates JSON or SSE from Accept", async () => {
    const handler = handlerFor(memoryServer());
    const cases: Array<readonly [string | undefined, string]> = [
      [undefined, "application/json; charset=utf-8"],
      ["application/json, text/event-stream", "application/json; charset=utf-8"],
      ["text/event-stream", "text/event-stream"],
      ["application/json;q=0, text/event-stream", "text/event-stream"],
      ["application/json;q=0.4, text/*;q=0.9", "text/event-stream"],
      ["*/*", "application/json; charset=utf-8"],
    ];
    for (const [accept, contentType] of cases) {
      const response = await handler(post(ping(7), accept === undefined ? {} : { accept }));
      expect(response.headers.get("content-type")).toBe(contentType);
      const body = await response.text();
      expect(body).toContain('{"jsonrpc":"2.0","id":7,"result":{}}');
    }
  });

  test("returns 202 for notifications and client responses, even when a custom handler throws", async () => {
    const throwing = handlerFor({
      async handle() {
        throw new Error("boom");
      },
    });
    for (const payload of [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      [{ jsonrpc: "2.0", method: "notifications/initialized" }],
      { jsonrpc: "2.0", id: 1, result: {} },
    ]) {
      const response = await throwing(post(payload, LEGACY));
      expect(response.status).toBe(202);
      expect(await response.text()).toBe("");
    }
  });

  test("turns custom server faults into -32603 replies for that request only", async () => {
    const handler = handlerFor({
      async handle(message) {
        const { id } = message as { id: number };
        if (id === 2) throw new Error("boom");
        if (id === 3) return undefined;
        if (id === 4) return { jsonrpc: "2.0", id, result: { value: 1n } };
        return { jsonrpc: "2.0", id, result: {} };
      },
    });
    const internal = (id: number) => ({ jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error" } });
    expect(await (await handler(post(ping(3)))).json()).toEqual(internal(3));
    expect(await (await handler(post(ping(4)))).json()).toEqual(internal(4));
    const batch = await handler(post([ping(1), ping(2), ping(3), ping(4)], LEGACY));
    expect(await batch.json()).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }, internal(2), internal(3), internal(4)]);
  });
});

describe("createSmsMcpHttpHandler legacy batches", () => {
  test("bounds batch concurrency and preserves reply order", async () => {
    let active = 0;
    let maxActive = 0;
    const handler = handlerFor(
      {
        async handle(message) {
          const { id } = message as { id: number };
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, (10 - id) % 3));
          active -= 1;
          return { jsonrpc: "2.0", id, result: {} };
        },
      },
      { maxBatchConcurrency: 3 },
    );
    const ids = Array.from({ length: 10 }, (_, index) => index + 1);
    const replies = (await (await handler(post(ids.map(ping), LEGACY))).json()) as Array<{ id: number }>;
    expect(replies.map((reply) => reply.id)).toEqual(ids);
    expect(maxActive).toBe(3);
  });

  test("suppresses a live sms_send cancelled in the same batch and forwards the cancellation", async () => {
    const adapter = memory({ from: "+15005550006" });
    const handler = handlerFor(memoryServer(true, adapter));
    const send = (id: number) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "sms_send", arguments: { to: "+14155550123", body: "do not send", confirmSend: true } },
    });
    const cancel = (requestId: number) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });

    const mixed = await handler(post([send(1), ping("1"), cancel(1), ping(2)], LEGACY));
    expect(await mixed.json()).toEqual([
      { jsonrpc: "2.0", id: "1", result: {} },
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);
    const onlyCancelled = await handler(post([cancel(10), send(10)], LEGACY));
    expect(onlyCancelled.status).toBe(202);
    const duplicate = await handler(post([send(11), send(11), cancel(11)], LEGACY));
    expect(await duplicate.json()).toEqual([
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Duplicate request id" } },
    ]);
    expect(adapter.sent).toHaveLength(0);

    const received: unknown[] = [];
    const custom = handlerFor({
      async handle(message) {
        received.push(message);
        return undefined;
      },
    });
    expect((await custom(post([cancel(42)], LEGACY))).status).toBe(202);
    expect(received).toEqual([cancel(42)]);
  });
});

describe("createSmsMcpHttpHandler cancellation", () => {
  test("answers 499 when the caller aborts before, during body read, or during dispatch", async () => {
    let authCalls = 0;
    const handler = handlerFor(
      { handle: () => new Promise(() => undefined) },
      {
        authorize: () => {
          authCalls += 1;
          return true;
        },
      },
    );

    const preAborted = new AbortController();
    preAborted.abort();
    let bodyCancelled = false;
    const unread = new ReadableStream<Uint8Array>({ cancel: () => void (bodyCancelled = true) });
    expect((await handler(post(undefined, {}, { raw: unread, signal: preAborted.signal }))).status).toBe(499);
    expect(bodyCancelled).toBe(true);
    expect(authCalls).toBe(0);

    const midRead = new AbortController();
    const stalled = new ReadableStream<Uint8Array>({ start: () => undefined });
    const reading = handler(post(undefined, {}, { raw: stalled, signal: midRead.signal }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    midRead.abort();
    expect((await reading).status).toBe(499);

    const midDispatch = new AbortController();
    const dispatching = handler(post(ping(1), {}, { signal: midDispatch.signal }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    midDispatch.abort();
    expect((await dispatching).status).toBe(499);
  });
});

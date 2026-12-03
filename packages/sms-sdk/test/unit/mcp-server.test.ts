import { describe, expect, test } from "bun:test";
import { ConfigurationError, createSmsClient } from "../../src/index.js";
import {
  createSmsMcpServer,
  JSON_RPC_ERROR_CODES,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
} from "../../src/mcp/index.js";
import { memory, unknownOutcome } from "../../src/testing/index.js";
import { SDK_VERSION } from "../../src/version.js";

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

  test("bounds direct server.handle(batch) concurrency, defaults to 16, stops on abort, and honors same-batch cancellations", async () => {
    const adapter = memory();
    const sms = createSmsClient({ adapters: [adapter] });
    for (const bad of [0, -1, 1.5, 101, null as unknown as number]) {
      expect(() => createSmsMcpServer(sms, { maxBatchConcurrency: bad })).toThrow(ConfigurationError);
    }

    // Explicit maxBatchConcurrency: 3 bounds concurrent tool calls and preserves reply order.
    let active = 0;
    let maxActive = 0;
    const boundedClient = {
      send: sms.send,
      validate: sms.validate,
      capabilities: sms.capabilities,
      async getMessage(providerId: string) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          const index = Number(providerId.slice(4));
          await new Promise((resolve) => setTimeout(resolve, (12 - index) % 4));
          return {
            provider: "memory",
            providerId,
            delivery: "delivered" as const,
            providerStatus: "delivered",
            raw: { providerId },
          };
        } finally {
          active -= 1;
        }
      },
    };
    const boundedServer = createSmsMcpServer(boundedClient, { maxBatchConcurrency: 3 });
    const smallBatch = Array.from({ length: 12 }, (_, i) => ({
      jsonrpc: "2.0",
      id: i + 1,
      method: "tools/call",
      params: { name: "sms_get_message", arguments: { providerId: `msg-${i + 1}` } },
    }));
    const smallReplies = (await boundedServer.handle(smallBatch)) as Array<{
      id: number;
      result: { structuredContent: { status: { providerId: string } } };
    }>;
    expect(smallReplies.map((r) => r.id)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(smallReplies.map((r) => r.result.structuredContent.status.providerId)).toEqual(
      Array.from({ length: 12 }, (_, i) => `msg-${i + 1}`),
    );
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(3);

    // Default maxBatchConcurrency caps concurrent tool calls at 16.
    active = 0;
    maxActive = 0;
    const defaultServer = createSmsMcpServer(boundedClient);
    const largeBatch = Array.from({ length: 24 }, (_, i) => ({
      jsonrpc: "2.0",
      id: i + 1,
      method: "tools/call",
      params: { name: "sms_get_message", arguments: { providerId: `msg-${i + 1}` } },
    }));
    const largeReplies = (await defaultServer.handle(largeBatch)) as Array<{ id: number }>;
    expect(largeReplies.map((r) => r.id)).toEqual(Array.from({ length: 24 }, (_, i) => i + 1));
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(16);

    // Aborting context.signal prevents queued batch items from starting.
    const ac = new AbortController();
    const started: string[] = [];
    const abortServer = createSmsMcpServer(
      {
        send: sms.send,
        validate: sms.validate,
        capabilities: sms.capabilities,
        async getMessage(providerId: string) {
          started.push(providerId);
          if (providerId === "m1") {
            ac.abort();
          }
          return undefined;
        },
      },
      { maxBatchConcurrency: 1 },
    );
    const abortReplies = (await abortServer.handle(
      [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sms_get_message", arguments: { providerId: "m1" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sms_get_message", arguments: { providerId: "m2" } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "sms_get_message", arguments: { providerId: "m3" } } },
      ],
      { signal: ac.signal },
    )) as Array<{ id: number }>;
    expect(started).toEqual(["m1"]);
    expect(abortReplies.map((r) => r.id)).toEqual([1]);

    // Same-batch notifications/cancelled suppresses exact-type matching sms_send and returns undefined when nothing remains.
    const liveAdapter = memory({ from: "+15005550006" });
    const liveServer = createSmsMcpServer(createSmsClient({ adapters: [liveAdapter] }), { allowLiveSend: true });
    const mixedBatch = (await liveServer.handle([
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sms_send", arguments: { to: "+14155550123", body: "cancelled", confirmSend: true } },
      },
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } },
      { jsonrpc: "2.0", id: "1", method: "ping" },
      { jsonrpc: "2.0", id: 2, method: "ping" },
    ])) as Array<{ id: string | number }>;
    expect(liveAdapter.sent).toHaveLength(0);
    expect(mixedBatch.map((r) => r.id)).toEqual(["1", 2]);

    const allCancelled = await liveServer.handle([
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "sms_send", arguments: { to: "+14155550123", body: "cancelled", confirmSend: true } },
      },
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 9 } },
    ]);
    expect(allCancelled).toBeUndefined();
    expect(liveAdapter.sent).toHaveLength(0);
  });

});

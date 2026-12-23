import { describe, expect, test } from "bun:test";
import { createSmsClient } from "../../src/core/client.js";
import { ConfigurationError, HandoffUnknownError } from "../../src/core/errors.js";
import { basicAuthorization, bearerAuthorization, exchange, MAX_RESPONSE_BYTES, type FetchLike } from "../../src/core/http.js";
import { bandwidth } from "../../src/providers/bandwidth.js";
import { plivo } from "../../src/providers/plivo.js";
import { sinch } from "../../src/providers/sinch.js";
import { telnyx } from "../../src/providers/telnyx.js";
import { twilio } from "../../src/providers/twilio.js";
import { vonage } from "../../src/providers/vonage.js";
import { memory } from "../../src/testing/memory.js";
import { parseSmsWebhook } from "../../src/webhooks/index.js";
import { rejection, TWILIO_SID } from "../helpers.js";

const signal = new AbortController().signal;

/** A response whose body streams `chunks` chunks of `chunkBytes` bytes, without a Content-Length header. */
function streamed(chunks: number, chunkBytes: number, status = 201): { readonly fetch: FetchLike; readonly pulled: () => number } {
  let pulled = 0;
  const chunk = new Uint8Array(chunkBytes).fill(0x61);
  return {
    pulled: () => pulled,
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulled >= chunks) {
              controller.close();
              return;
            }
            pulled += 1;
            controller.enqueue(chunk);
          },
        }),
        { status },
      ),
  };
}

test.each([302, 307])("does not follow HTTP %i redirects on sends or lookups", async (status) => {
  const loopback = { hostname: "127.0.0.1", port: 0 };
  const redirected: string[] = [];
  using target = Bun.serve({
    ...loopback,
    async fetch(request) {
      redirected.push(`${request.method} ${(await request.text()).length} bytes`);
      return new Response(null, { status: 503 });
    },
  });
  const requests: string[] = [];
  using provider = Bun.serve({
    ...loopback,
    fetch(request) {
      requests.push(`${request.method} ${request.headers.get("authorization")}`);
      return new Response(null, { status, headers: { Location: target.url.href } });
    },
  });

  const backup = memory({ name: "backup" });
  const sms = createSmsClient({
    adapters: [telnyx({ apiKey: "fixture", from: "+15005550006", baseUrl: provider.url.href }), backup],
    fallback: "on-known-rejection",
    retry: { maxAttempts: 2, baseDelayMs: 0 },
  });
  const sendError = await rejection(sms.send({ to: "+14155550123", body: "Your code is 123456." }));
  const lookupError = await rejection(sms.getMessage("msg-1"));

  expect(redirected).toEqual([]);
  expect(requests).toEqual(["POST Bearer fixture", "GET Bearer fixture"]);
  expect(backup.sent).toHaveLength(0);
  expect(sendError).toBeInstanceOf(HandoffUnknownError);
  expect(sendError).toMatchObject({ reason: "unexpected_status", retrySafe: false, provider: { httpStatus: status } });
  expect(lookupError).toMatchObject({ code: "message_lookup_failed", provider: { httpStatus: status } });
});

describe("exchange body limit", () => {
  test("reads a body up to the limit", async () => {
    const source = streamed(4, 1024);
    const result = await exchange(source.fetch, "https://example.test", { method: "POST", headers: {}, body: "", signal });
    expect(result).toMatchObject({ kind: "response", status: 201 });
    expect(result.kind === "response" && result.text.length).toBe(4096);
  });

  test("stops reading a streamed body past the limit", async () => {
    const chunkBytes = 64 * 1024;
    const source = streamed(1_000, chunkBytes);
    const result = await exchange(source.fetch, "https://example.test", { method: "POST", headers: {}, body: "", signal });
    expect(result).toMatchObject({ kind: "failed", reason: "malformed_response" });
    expect(source.pulled()).toBeLessThanOrEqual(MAX_RESPONSE_BYTES / chunkBytes + 2);
  });

  test("refuses a declared Content-Length over the limit without reading the body", async () => {
    let pulls = 0;
    const fetcher: FetchLike = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            controller.enqueue(new Uint8Array(1));
          },
        }),
        { status: 200, headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) } },
      );
    const result = await exchange(fetcher, "https://example.test", { method: "POST", headers: {}, body: "", signal });
    expect(result).toMatchObject({ kind: "failed", reason: "malformed_response" });
    // A stream may pull once on its own to fill its queue; the client never reads further.
    expect(pulls).toBeLessThanOrEqual(1);
  });

  test("an oversized provider response is an unknown outcome, never a resend", async () => {
    const source = streamed(20, 64 * 1024);
    const sms = createSmsClient({
      adapters: [twilio({ accountSid: TWILIO_SID, authToken: "token", from: "+15005550006", fetch: source.fetch })],
    });
    const error = await rejection(sms.send({ to: "+14155550123", body: "hi" }));
    expect(error).toBeInstanceOf(HandoffUnknownError);
    expect(error).toMatchObject({ reason: "malformed_response", retrySafe: false });
  });

  test("aborts a stalled provider response body stream when init.signal aborts", async () => {
    const controller = new AbortController();
    let cancelled = false;
    const fetcher: FetchLike = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start() {},
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200 },
      );
    const pending = exchange(fetcher, "https://example.test", {
      method: "POST",
      headers: {},
      body: "",
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    const outcome = await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("exchange hung on stalled body")), 200)),
    ]);
    expect(outcome).toMatchObject({ kind: "failed", reason: "network" });
    expect(cancelled).toBe(true);
  });
});

describe("Basic authorization encoding", () => {
  test("encodes Latin-1 credentials", () => {
    expect(basicAuthorization("user", "pass")).toBe(`Basic ${btoa("user:pass")}`);
  });

  test("throws ConfigurationError for characters outside Latin-1", () => {
    expect(() => basicAuthorization("user", "pass’word")).toThrow(ConfigurationError);
  });

  test("adapter construction throws ConfigurationError for non-ASCII credentials across all 6 adapters", () => {
    expect(() => twilio({ accountSid: TWILIO_SID, authToken: "token✓" })).toThrow(ConfigurationError);
    expect(() => telnyx({ apiKey: "key\u{1F511}" })).toThrow(ConfigurationError);
    expect(() => telnyx({ apiKey: "key\r\nX-Injected: 1" })).toThrow(ConfigurationError);
    expect(() => plivo({ authId: "MA1", authToken: "token✓" })).toThrow(ConfigurationError);
    expect(() => vonage({ apiKey: "k", apiSecret: "secret✓" })).toThrow(ConfigurationError);
    expect(() =>
      bandwidth({ userId: "u", apiToken: "token", apiSecret: "secret\u{1F511}", applicationId: "app" }),
    ).toThrow(ConfigurationError);
    expect(() => sinch({ servicePlanId: "sp", apiToken: "token✓" })).toThrow(ConfigurationError);
    expect(() => sinch({ servicePlanId: "sp", apiToken: "bad token" })).toThrow(ConfigurationError);
    expect(() => bearerAuthorization("ok-token", "Test")).not.toThrow();
    expect(bearerAuthorization("ok-token", "Test")).toBe("Bearer ok-token");
  });

  test("webhook Basic credentials outside Latin-1 throw ConfigurationError", async () => {
    const request = new Request("https://example.test/bw", { method: "POST", body: "[]", headers: { authorization: "Basic x" } });
    await expect(
      parseSmsWebhook({ provider: "bandwidth", request, credentials: { username: "u", password: "p’" } }),
    ).rejects.toBeInstanceOf(ConfigurationError);
  });
});

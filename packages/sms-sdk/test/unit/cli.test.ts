import { describe, expect, test } from "bun:test";
import { runCli } from "../../src/cli/index.js";
import { generateTelnyxKeyPair, mockFetch, signedTelnyxRequest, signedTwilioRequest } from "../../src/testing/index.js";
import { TWILIO_MESSAGE_SID, TWILIO_SID } from "../helpers.js";

const twilioEnv = {
  TWILIO_ACCOUNT_SID: TWILIO_SID,
  TWILIO_AUTH_TOKEN: "super-secret-token",
  TWILIO_FROM: "+15005550006",
};

type CliRun = { code: number; out: string; err: string; calls: number };

async function cli(
  argv: readonly string[],
  options: {
    env?: Record<string, string>;
    reply?: { status: number; body: string | object };
    stdin?: readonly string[];
  } = {},
): Promise<CliRun> {
  const mock = mockFetch(options.reply ?? { status: 201, body: { sid: TWILIO_MESSAGE_SID, status: "queued" } });
  const out: string[] = [];
  const err: string[] = [];
  async function* toStream(chunks: readonly string[]): AsyncGenerator<string> {
    for (const chunk of chunks) yield chunk;
  }
  const code = await runCli({
    argv,
    env: options.env ?? {},
    fetch: mock.fetch,
    ...(options.stdin === undefined ? {} : { stdin: toStream(options.stdin) }),
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      writeRaw: (chunk) => {
        out.push(chunk.replace(/\n$/, ""));
      },
    },
  });
  return { code, out: out.join("\n"), err: err.join("\n"), calls: mock.calls.length };
}

describe("sms-sdk providers", () => {
  test("lists all 6 built-in providers and reports env configuration status", async () => {
    const text = await cli(["providers"], { env: twilioEnv });
    expect(text.code).toBe(0);
    expect(text.out).toContain("twilio");
    expect(text.out).toContain("[configured]");
    expect(text.out).toContain("bandwidth");

    const json = await cli(["providers", "--json"], { env: twilioEnv });
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.out) as Array<{ name: string; configured: boolean; capabilities: { mms: boolean } }>;
    expect(parsed.map((p) => p.name)).toEqual(["twilio", "telnyx", "plivo", "vonage", "bandwidth", "sinch"]);
    expect(parsed.find((p) => p.name === "twilio")?.configured).toBe(true);
    expect(parsed.find((p) => p.name === "telnyx")?.configured).toBe(false);
    expect(parsed.find((p) => p.name === "bandwidth")?.capabilities.mms).toBe(true);
  });
});

describe("sms-sdk send", () => {
  test("validates locally in dry-run mode without making network calls", async () => {
    const run = await cli(["send", "--adapter", "twilio", "--to", "+14155550123", "--body", "Hello"], { env: twilioEnv });
    expect(run.code).toBe(0);
    expect(run.calls).toBe(0);
    expect(run.out).toContain("dry run, no network calls");
    expect(run.out).not.toContain("+14155550123");
    expect(run.out).not.toContain("super-secret-token");
  });

  test("returns structured JSON in dry-run and live modes with confirmation gate", async () => {
    const blocked = await cli(
      ["send", "--adapter", "twilio", "--to", "+14155550123", "--body", "Hello", "--live"],
      { env: twilioEnv },
    );
    expect(blocked.code).toBe(2);
    expect(blocked.calls).toBe(0);

    const live = await cli(
      [
        "send",
        "--adapter",
        "twilio",
        "--to",
        "+14155550123",
        "--body",
        "Hello",
        "--live",
        "--confirm-to",
        "+14155550123",
        "--confirm-from",
        "+15005550006",
        "--json",
      ],
      { env: twilioEnv },
    );
    expect(live.code).toBe(0);
    expect(live.calls).toBe(1);
    const parsed = JSON.parse(live.out) as { ok: boolean; dryRun: boolean; result: { providerId: string } };
    expect(parsed.ok).toBe(true);
    expect(parsed.dryRun).toBe(false);
    expect(parsed.result.providerId).toBe(TWILIO_MESSAGE_SID);
  });
});

describe("sms-sdk lookup", () => {
  test("looks up a sent message and formats found, not_found, and errors", async () => {
    const found = await cli(["lookup", "--adapter", "twilio", "--id", TWILIO_MESSAGE_SID, "--json"], {
      env: twilioEnv,
      reply: { status: 200, body: { sid: TWILIO_MESSAGE_SID, status: "delivered" } },
    });
    expect(found.code).toBe(0);
    expect(found.calls).toBe(1);
    expect(JSON.parse(found.out)).toMatchObject({
      ok: true,
      found: true,
      status: { provider: "twilio", providerId: TWILIO_MESSAGE_SID, delivery: "delivered" },
    });

    const missing = await cli(["lookup", "--adapter", "twilio", "--id", TWILIO_MESSAGE_SID], {
      env: twilioEnv,
      reply: { status: 404, body: { code: 20404, message: "not found" } },
    });
    expect(missing.code).toBe(0);
    expect(missing.out).toContain("[not found]");

    const failed = await cli(["lookup", "--adapter", "twilio", "--id", TWILIO_MESSAGE_SID], {
      env: twilioEnv,
      reply: { status: 500, body: { message: "boom" } },
    });
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("message_lookup");
  });
});

describe("sms-sdk webhooks verify", () => {
  test("verifies a signed Twilio webhook", async () => {
    const url = "https://example.com/webhooks/twilio";
    const req = await signedTwilioRequest({
      authToken: "tw-secret",
      url,
      params: { MessageSid: TWILIO_MESSAGE_SID, MessageStatus: "delivered" },
    });
    const body = await req.text();
    const sig = req.headers.get("x-twilio-signature") ?? "";

    const ok = await cli([
      "webhooks",
      "verify",
      "--provider",
      "twilio",
      "--url",
      url,
      "--header",
      `x-twilio-signature:${sig}`,
      "--header",
      "content-type:application/x-www-form-urlencoded",
      "--body",
      body,
      "--auth-token",
      "tw-secret",
      "--json",
    ]);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out)).toMatchObject({
      ok: true,
      count: 1,
      events: [{ type: "message.delivered", providerId: TWILIO_MESSAGE_SID }],
    });

    const bad = await cli([
      "webhooks",
      "verify",
      "--provider",
      "twilio",
      "--url",
      url,
      "--header",
      "x-twilio-signature:invalid",
      "--body",
      body,
      "--auth-token",
      "tw-secret",
    ]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("webhook_signature");
  });

  test("preserves exact --url characters (such as literal apostrophes) during Twilio verification without --public-url", async () => {
    const url = "https://example.com/webhooks/sms?tag=O'Reilly";
    const req = await signedTwilioRequest({
      authToken: "tw-secret",
      url,
      params: { MessageSid: TWILIO_MESSAGE_SID, MessageStatus: "delivered" },
    });
    const body = await req.text();
    const sig = req.headers.get("x-twilio-signature") ?? "";

    const ok = await cli([
      "webhooks",
      "verify",
      "--provider",
      "twilio",
      "--url",
      url,
      "--header",
      `x-twilio-signature:${sig}`,
      "--header",
      "content-type:application/x-www-form-urlencoded",
      "--body",
      body,
      "--auth-token",
      "tw-secret",
      "--json",
    ]);
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out)).toMatchObject({
      ok: true,
      count: 1,
      events: [{ type: "message.delivered", providerId: TWILIO_MESSAGE_SID }],
    });

    // --trust-proxy still takes precedence over --url when --public-url is omitted.
    const proxiedUrl = "https://proxy.example.com/webhooks/sms?tag=1";
    const proxiedReq = await signedTwilioRequest({
      authToken: "tw-secret",
      url: proxiedUrl,
      params: { MessageSid: TWILIO_MESSAGE_SID, MessageStatus: "delivered" },
    });
    const proxiedBody = await proxiedReq.text();
    const proxiedSig = proxiedReq.headers.get("x-twilio-signature") ?? "";

    const proxied = await cli([
      "webhooks",
      "verify",
      "--provider",
      "twilio",
      "--url",
      "http://127.0.0.1:3000/webhooks/sms?tag=1",
      "--trust-proxy",
      "--header",
      "x-forwarded-proto:https",
      "--header",
      "x-forwarded-host:proxy.example.com",
      "--header",
      `x-twilio-signature:${proxiedSig}`,
      "--header",
      "content-type:application/x-www-form-urlencoded",
      "--body",
      proxiedBody,
      "--auth-token",
      "tw-secret",
      "--json",
    ]);
    expect(proxied.code).toBe(0);
    expect(JSON.parse(proxied.out)).toMatchObject({
      ok: true,
      count: 1,
      events: [{ type: "message.delivered", providerId: TWILIO_MESSAGE_SID }],
    });
  });

  test("verifies a Telnyx Ed25519 webhook read from stdin (--body -)", async () => {
    const keys = await generateTelnyxKeyPair();
    const req = await signedTelnyxRequest({
      privateKey: keys.privateKey,
      url: "https://example.com/webhooks/telnyx",
      body: { data: { event_type: "message.finalized", id: "evt-1", payload: { id: "msg-1", to: [{ status: "delivered" }] } } },
    });
    const raw = await req.text();
    const run = await cli(
      [
        "webhooks",
        "verify",
        "--provider",
        "telnyx",
        "--header",
        `telnyx-signature-ed25519:${req.headers.get("telnyx-signature-ed25519") ?? ""}`,
        "--header",
        `telnyx-timestamp:${req.headers.get("telnyx-timestamp") ?? ""}`,
        "--body",
        "-",
        "--public-key",
        keys.publicKey,
        "--json",
      ],
      { stdin: [raw] },
    );
    expect(run.code).toBe(0);
    expect(JSON.parse(run.out)).toMatchObject({
      ok: true,
      count: 1,
      events: [{ type: "message.delivered", providerId: "msg-1" }],
    });
  });

  test("verifies a multi-event Bandwidth batch webhook", async () => {
    const batch = JSON.stringify([
      { type: "message-delivered", message: { id: "bw-1", to: ["+14155550101"], from: "+15005550006" } },
      { type: "message-failed", errorCode: 4720, message: { id: "bw-2", to: ["+14155550102"], from: "+15005550006" } },
    ]);
    const run = await cli([
      "webhooks",
      "verify",
      "--provider",
      "bandwidth",
      "--header",
      `authorization:Basic ${btoa("user:pass")}`,
      "--body",
      batch,
      "--username",
      "user",
      "--password",
      "pass",
      "--json",
    ]);
    expect(run.code).toBe(0);
    const parsed = JSON.parse(run.out) as { ok: boolean; count: number; events: Array<{ type: string }> };
    expect(parsed.count).toBe(2);
    expect(parsed.events.map((e) => e.type)).toEqual(["message.delivered", "message.undelivered"]);
  });
});

describe("sms-sdk mcp", () => {
  test("serves stdio MCP protocol for configured providers in dry-run mode by default", async () => {
    const run = await cli(["mcp"], {
      env: twilioEnv,
      stdin: [
        '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n',
        '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"sms_capabilities","arguments":{}}}\n',
      ],
    });
    expect(run.code).toBe(0);
    expect(run.calls).toBe(0);
    const messages = run.out
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(messages).toHaveLength(2);
    expect(messages.find((m) => m["id"] === 1)).toMatchObject({
      result: { serverInfo: { name: "sms-sdk" } },
    });
    expect(messages.find((m) => m["id"] === 2)).toMatchObject({
      result: { isError: false, structuredContent: { ok: true, adapters: [{ name: "twilio" }] } },
    });
  });

  test("exits 1 when no provider credentials are configured", async () => {
    const run = await cli(["mcp"], { env: {}, stdin: [] });
    expect(run.code).toBe(1);
    expect(run.err).toContain("no SMS provider credentials");
  });
});

describe("sms-sdk root dispatch", () => {
  test("prints usage on --help and exits 2 on unknown command", async () => {
    const help = await cli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.out).toContain("Usage: sms-sdk <command>");

    const unknown = await cli(["bogus"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain('unknown command "bogus"');
  });
});

describe("sms-sdk CLI hardening", () => {
  test.each(["doctor", "send"])("%s hides sender IDs even on missing confirmation", async (command) => {
    const run = await cli(
      [command, "--adapter", "vonage", "--to", "+14155550123", "--body", "Hi", "--live", "--confirm-to", "+14155550123"],
      { env: { VONAGE_API_KEY: "k", VONAGE_API_SECRET: "s", VONAGE_FROM: "Acme" } },
    );
    expect(run.code).toBe(2);
    expect(run.calls).toBe(0);
    expect(run.err).toContain("--confirm-from");
    expect(run.out + run.err).not.toContain("Acme");
  });

  test("rejects --body followed by another flag and supports --body=... for flag-like text", async () => {
    const flagAsBody = await cli(
      [
        "send",
        "--adapter",
        "twilio",
        "--to",
        "+14155550123",
        "--live",
        "--confirm-to",
        "+14155550123",
        "--confirm-from",
        "+15005550006",
        "--body",
        "--json",
      ],
      { env: twilioEnv },
    );
    expect(flagAsBody.code).toBe(2);
    expect(flagAsBody.calls).toBe(0);

    const inlineBody = await cli(
      ["send", "--adapter", "twilio", "--to", "+14155550123", "--body=--literal", "--json"],
      { env: twilioEnv },
    );
    expect(inlineBody.code).toBe(0);
    expect(inlineBody.calls).toBe(0);
  });

  test("redacts message body characters in dry-run JSON and masks sender in confirmation errors", async () => {
    const dryJson = await cli(
      ["send", "--adapter", "twilio", "--to", "+14155550123", "--body", "Secret 测试", "--json"],
      { env: twilioEnv },
    );
    expect(dryJson.code).toBe(0);
    expect(dryJson.out).not.toContain("测");
    expect(dryJson.out).not.toContain("试");
    const parsed = JSON.parse(dryJson.out) as { validation: { nonGsmCharacterCount: number; nonGsmCharacters?: unknown } };
    expect(parsed.validation.nonGsmCharacterCount).toBe(2);
    expect(parsed.validation.nonGsmCharacters).toBeUndefined();

    const missingConfirmFrom = await cli(
      ["send", "--adapter", "twilio", "--to", "+14155550123", "--body", "Hi", "--live", "--confirm-to", "+14155550123"],
      { env: twilioEnv },
    );
    expect(missingConfirmFrom.code).toBe(2);
    expect(missingConfirmFrom.err).not.toContain("+15005550006");
  });

  test("marks incomplete credentials unconfigured and aligns Vonage Basic catalog with Basic capabilities", async () => {
    const partial = await cli(["providers", "--json"], {
      env: {
        TWILIO_ACCOUNT_SID: TWILIO_SID,
        TWILIO_API_KEY_SID: "SK_test_incomplete_api_key",
        VONAGE_API_KEY: "only-key",
      },
    });
    const partialRows = JSON.parse(partial.out) as Array<{ name: string; configured: boolean }>;
    expect(partialRows.filter((r) => r.configured)).toEqual([]);

    const vonageBasic = await cli(["providers", "--json"], {
      env: { VONAGE_API_KEY: "key", VONAGE_API_SECRET: "secret" },
    });
    const vonageRow = (
      JSON.parse(vonageBasic.out) as Array<{ name: string; configured: boolean; capabilities: { webhookUrlOverride: boolean } }>
    ).find((r) => r.name === "vonage");
    expect(vonageRow?.configured).toBe(true);
    expect(vonageRow?.capabilities.webhookUrlOverride).toBe(false);
  });

  test("returns exit 2 for invalid webhook URL or header and stops reading oversized stdin early", async () => {
    const badUrl = await cli(["webhooks", "verify", "--provider", "twilio", "--url", "not-a-url", "--json"]);
    expect(badUrl.code).toBe(2);

    const badHeader = await cli(["webhooks", "verify", "--provider", "twilio", "--header", "Bad Header: val", "--json"]);
    expect(badHeader.code).toBe(2);

    let reads = 0;
    let closed = false;
    const chunk = new Uint8Array(600 * 1024).fill(0x61);
    const out: string[] = [];
    const err: string[] = [];
    const stream = (async function* () {
      try {
        for (let i = 0; i < 3; i += 1) {
          reads += 1;
          yield chunk;
        }
      } finally {
        closed = true;
      }
    })();
    const code = await runCli({
      argv: ["webhooks", "verify", "--provider", "twilio", "--body", "-", "--json"],
      env: {},
      stdin: stream,
      io: { stdout: (l) => out.push(l), stderr: (l) => err.push(l) },
    });
    expect(code).toBe(1);
    expect(reads).toBe(2);
    expect(closed).toBe(true);
    expect(JSON.parse(out.join("\n"))).toMatchObject({
      ok: false,
      error: { code: "webhook_payload", reason: "body_too_large" },
    });
  });

  test("rejects -h as a separate flag value, fails explicit --vonage-auth without fallback, rejects header control chars, and exposes complete requiredEnvSets", async () => {
    const shortHelpAsBody = await cli(
      [
        "send",
        "--adapter",
        "twilio",
        "--to",
        "+14155550123",
        "--live",
        "--confirm-to",
        "+14155550123",
        "--confirm-from",
        "+15005550006",
        "--body",
        "-h",
      ],
      { env: twilioEnv },
    );
    expect(shortHelpAsBody.code).toBe(2);
    expect(shortHelpAsBody.calls).toBe(0);

    const inlineShortHelp = await cli(
      ["send", "--adapter", "twilio", "--to", "+14155550123", "--body=-h", "--json"],
      { env: twilioEnv },
    );
    expect(inlineShortHelp.code).toBe(0);

    const explicitJwtMissing = await cli(
      [
        "send",
        "--adapter",
        "vonage",
        "--to",
        "+14155550123",
        "--body",
        "hi",
        "--vonage-auth=jwt",
        "--live",
        "--confirm-to",
        "+14155550123",
        "--confirm-from",
        "+15005550006",
      ],
      { env: { VONAGE_API_KEY: "k", VONAGE_API_SECRET: "s", VONAGE_FROM: "+15005550006" } },
    );
    expect(explicitJwtMissing.code).toBe(1);
    expect(explicitJwtMissing.calls).toBe(0);
    expect(explicitJwtMissing.err).toContain("VONAGE_APPLICATION_ID");

    const removedIdempotencyFlag = await cli(
      ["send", "--adapter", "twilio", "--to", "+14155550123", "--body", "hi", "--idempotency-key", "k1"],
      { env: twilioEnv },
    );
    expect(removedIdempotencyFlag.code).toBe(2);

    const badCtrlHeader = await cli([
      "webhooks",
      "verify",
      "--provider",
      "twilio",
      "--header",
      "X-Test: a\u0001b",
      "--json",
    ]);
    expect(badCtrlHeader.code).toBe(2);

    const catalogJson = await cli(["providers", "--json"]);
    const rows = JSON.parse(catalogJson.out) as Array<{
      name: string;
      requiredEnvSets: string[][];
      optionalEnv: string[];
    }>;
    for (const row of rows) {
      for (const tuple of row.requiredEnvSets) {
        const candidate = Object.fromEntries(tuple.map((name) => [name, "fixture"]));
        const check = JSON.parse((await cli(["providers", "--json"], { env: candidate })).out) as Array<{
          name: string;
          configured: boolean;
        }>;
        expect(check.find((entry) => entry.name === row.name)?.configured).toBe(true);
      }
      const authVars = new Set(row.requiredEnvSets.flat());
      expect(row.optionalEnv.filter((name) => authVars.has(name))).toEqual([]);
    }
  });

  test("catches sync and async stdin read errors in webhooks verify --body - with exit 1", async () => {
    for (const mode of ["sync", "async"] as const) {
      const out: string[] = [];
      const err: string[] = [];
      const readErr = new Error("stdin EIO");
      const brokenStdin: AsyncIterable<string> = {
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (mode === "sync") throw readErr;
              return Promise.reject(readErr);
            },
          };
        },
      };
      const code = await runCli({
        argv: ["webhooks", "verify", "--provider", "twilio", "--body", "-", "--json"],
        env: {},
        stdin: brokenStdin,
        io: { stdout: (line) => out.push(line), stderr: (line) => err.push(line) },
      });
      expect(code).toBe(1);
      expect(JSON.parse(out.join("\n"))).toMatchObject({
        ok: false,
        error: { code: "webhook_payload", reason: "body_unreadable" },
      });
    }
  });

  test("honors explicit Sinch Basic webhook flags over SINCH_WEBHOOK_SECRET env and rejects conflicting explicit auth modes", async () => {
    const body = JSON.stringify({
      type: "recipient_delivery_report_sms",
      batch_id: "batch-1",
      recipient: "14155550123",
      status: "Delivered",
      code: 0,
    });
    const ok = await cli(
      [
        "webhooks",
        "verify",
        "--provider",
        "sinch",
        "--username",
        "u1",
        "--password",
        "p1",
        "--header",
        "content-type:application/json",
        "--header",
        `authorization:Basic ${btoa("u1:p1")}`,
        "--body",
        body,
        "--json",
      ],
      { env: { SINCH_WEBHOOK_SECRET: "env-hmac-secret" } },
    );
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out)).toMatchObject({ ok: true, count: 1 });

    const conflict = await cli([
      "webhooks",
      "verify",
      "--provider",
      "sinch",
      "--username",
      "u1",
      "--password",
      "p1",
      "--webhook-secret",
      "sec",
      "--body",
      body,
    ]);
    expect(conflict.code).toBe(2);

    // Conflicting Sinch auth flags fail immediately with exit 2 without reading stdin.
    let stdinTouched = false;
    const conflictStdinCode = await runCli({
      argv: [
        "webhooks",
        "verify",
        "--provider",
        "sinch",
        "--username",
        "u1",
        "--webhook-secret",
        "sec",
        "--body",
        "-",
      ],
      env: {},
      stdin: {
        [Symbol.asyncIterator]() {
          stdinTouched = true;
          return { next: () => new Promise<IteratorResult<string>>(() => {}) };
        },
      },
      io: { stdout() {}, stderr() {} },
    });
    expect(conflictStdinCode).toBe(2);
    expect(stdinTouched).toBe(false);

    // --method GET rejects --body (inline or stdin "-") before reading stdin.
    let getStdinTouched = false;
    const getWithStdinBody = await runCli({
      argv: ["webhooks", "verify", "--provider", "twilio", "--method", "GET", "--body", "-"],
      env: {},
      stdin: {
        [Symbol.asyncIterator]() {
          getStdinTouched = true;
          return { next: () => new Promise<IteratorResult<string>>(() => {}) };
        },
      },
      io: { stdout() {}, stderr() {} },
    });
    expect(getWithStdinBody).toBe(2);
    expect(getStdinTouched).toBe(false);

    const getWithInlineBody = await cli([
      "webhooks",
      "verify",
      "--provider",
      "twilio",
      "--method",
      "GET",
      "--body",
      "MessageSid=SM1",
    ]);
    expect(getWithInlineBody.code).toBe(2);
  });

  test("sms-sdk mcp honors --vonage-auth jwt in dual-credential env and rejects invalid values", async () => {
    const bad = await cli(["mcp", "--adapter", "vonage", "--vonage-auth", "oauth"]);
    expect(bad.code).toBe(2);

    const out: string[] = [];
    const err: string[] = [];
    const dualEnv = {
      VONAGE_API_KEY: "key",
      VONAGE_API_SECRET: "secret",
      VONAGE_APPLICATION_ID: "app-1",
      VONAGE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----",
      VONAGE_FROM: "+15005550006",
    };
    const code = await runCli({
      argv: ["mcp", "--adapter", "vonage", "--vonage-auth", "jwt"],
      env: dualEnv,
      stdin: (async function* () {
        yield `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sms_capabilities", arguments: {} } })}\n`;
      })(),
      io: {
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      },
    });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    const frame = JSON.parse(out[0] ?? "{}") as {
      result?: { structuredContent?: { adapters?: Array<{ name: string; capabilities: { webhookUrlOverride: boolean } }> } };
    };
    const vonageEntry = frame.result?.structuredContent?.adapters?.[0];
    expect(vonageEntry?.name).toBe("vonage");
    expect(vonageEntry?.capabilities.webhookUrlOverride).toBe(true);

    // Passing a webhook secret via CLI flag warns on stderr even when usage validation fails.
    const secretFlagRes = await cli([
      "webhooks",
      "verify",
      "--auth-token",
      "inline-secret",
    ]);
    expect(secretFlagRes.code).toBe(2);
    expect(secretFlagRes.err).toContain("prefer environment variables");
    expect(secretFlagRes.err).not.toContain("inline-secret");

    // Embedded credentials in --url or --public-url exit 2 consistently across Node and Bun,
    // including empty userinfo after WHATWG URL whitespace/tab normalization.
    for (const badUrl of [
      "https://user:pass@example.com/webhooks/sms",
      "https://@example.com/webhooks/sms",
      " https://@example.com/webhooks/sms",
      "https\t://@example.com/webhooks/sms",
    ]) {
      const credUrlRes = await cli([
        "webhooks",
        "verify",
        "--provider",
        "twilio",
        "--url",
        badUrl,
        "--body",
        "MessageSid=SM1",
      ]);
      expect(credUrlRes.code).toBe(2);
      expect(credUrlRes.err).toContain("embedded credentials");
    }

    // --validity-period above Number.MAX_SAFE_INTEGER exits 2 as a CLI usage error.
    const hugeValidityRes = await cli([
      "send",
      "--adapter",
      "twilio",
      "--to",
      "+14155550123",
      "--body",
      "hi",
      "--validity-period",
      "9007199254740993",
    ]);
    expect(hugeValidityRes.code).toBe(2);
    expect(hugeValidityRes.err).toContain("positive safe integer");
  });
});

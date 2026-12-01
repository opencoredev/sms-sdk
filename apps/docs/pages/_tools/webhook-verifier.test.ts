import { describe, expect, test } from "bun:test";
import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { makeExample, supportsEd25519, verifyWebhook, type VerifierInput, type VerifierProvider } from "./webhook-verifier";

// Signatures here are made with node:crypto, independently of the SDK, so a
// pass proves the page's verifier agrees with how each provider signs.
const now = Date.UTC(2026, 11, 1, 12, 0, 0);
const nowSec = Math.floor(now / 1000);
const base = { url: "", body: "", signature: "", extra: "", secret: "", checkAge: true, now } satisfies Omit<VerifierInput, "provider">;

describe("Twilio", () => {
  const authToken = "test_auth_token_0001";
  const url = "https://example.com/webhooks/twilio?account=42";
  const body = "MessageSid=SM00000000000000000000000000000001&MessageStatus=delivered&To=%2B15005550006&From=%2B15005550001";
  const signed = (token: string, signedUrl: string, form: string) => {
    const params = [...new URLSearchParams(form)].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return createHmac("sha1", token).update(signedUrl + params.map(([k, v]) => k + v).join("")).digest("base64");
  };
  const input = { ...base, provider: "twilio", url, body, secret: authToken, signature: signed(authToken, url, body) } satisfies VerifierInput;

  test("passes a valid signature", async () => {
    expect((await verifyWebhook(input)).valid).toBe(true);
  });
  test("fails a changed body and names the expected signature", async () => {
    const result = await verifyWebhook({ ...input, body: body.replace("delivered", "failed") });
    expect(result.valid).toBe(false);
    const expected = signed(authToken, url, body.replace("delivered", "failed"));
    expect(result.checks.at(-1)?.detail).toContain(expected);
  });
  test("passes a GET request signed over the URL alone", async () => {
    const signature = createHmac("sha1", authToken).update(url).digest("base64");
    expect((await verifyWebhook({ ...input, body: "", signature })).valid).toBe(true);
  });
  test("fails the wrong URL", async () => {
    expect((await verifyWebhook({ ...input, url: "https://example.com/webhooks/twilio" })).valid).toBe(false);
  });
  test("checks bodySHA256 for JSON bodies", async () => {
    const json = '{"MessageSid":"SM1","MessageStatus":"delivered"}';
    const jsonUrl = `https://example.com/hook?bodySHA256=${createHash("sha256").update(json).digest("hex")}`;
    const signature = createHmac("sha1", authToken).update(jsonUrl).digest("base64");
    expect((await verifyWebhook({ ...input, url: jsonUrl, body: json, signature })).valid).toBe(true);
    const tampered = await verifyWebhook({ ...input, url: jsonUrl, body: json.replace("delivered", "failed"), signature });
    expect(tampered.valid).toBe(false);
    expect(tampered.checks.find((check) => check.label === "bodySHA256")?.ok).toBe(false);
    const blank = await verifyWebhook({ ...input, url: jsonUrl, body: "", signature });
    expect(blank.valid).toBe(false);
    expect(blank.checks.find((check) => check.label === "bodySHA256")?.ok).toBe(false);
  });
});

describe("Telnyx", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  const publicKeyBase64 = Buffer.from(String(jwk.x), "base64url").toString("base64");
  const body = '{"data":{"event_type":"message.finalized","payload":{"id":"40000000-0000-0000-0000-000000000001"}}}';
  const stamp = (seconds: number) => {
    const timestamp = String(seconds);
    return { extra: timestamp, signature: sign(null, Buffer.from(`${timestamp}|${body}`), privateKey).toString("base64") };
  };
  const input = { ...base, provider: "telnyx", body, secret: publicKeyBase64, ...stamp(nowSec - 30) } satisfies VerifierInput;

  test("passes a valid signature", async () => {
    expect((await verifyWebhook(input)).valid).toBe(true);
  });
  test("fails a changed body", async () => {
    expect((await verifyWebhook({ ...input, body: body.replace("finalized", "sent") })).valid).toBe(false);
  });
  test("uses the SDK's floor-then-compare boundary", async () => {
    const edge = { ...input, ...stamp(nowSec + 301) };
    const result = await verifyWebhook(edge);
    expect(result.valid).toBe(false);
    expect(result.checks.find((check) => check.label === "telnyx-timestamp")?.ok).toBe(false);
    expect((await verifyWebhook({ ...input, ...stamp(nowSec - 300) })).valid).toBe(true);
  });
  test("rejects an old timestamp unless the age check is off", async () => {
    const old = { ...input, ...stamp(nowSec - 3600) };
    const strict = await verifyWebhook(old);
    expect(strict.valid).toBe(false);
    expect(strict.checks.find((check) => check.label === "telnyx-timestamp")?.ok).toBe(false);
    expect((await verifyWebhook({ ...old, checkAge: false })).valid).toBe(true);
  });
  test("detects Ed25519 support", async () => {
    expect(await supportsEd25519()).toBe(true);
  });
  test("rejects a key that isn't 32 bytes", async () => {
    expect((await verifyWebhook({ ...input, secret: "c2hvcnQ=" })).valid).toBe(false);
  });
});

describe("Plivo", () => {
  const authToken = "plivo_test_token_0001";
  const url = "https://example.com/webhooks/plivo?ignored=1";
  const nonce = "12345678901234567890";
  const signature = createHmac("sha256", authToken).update("https://example.com/webhooks/plivo" + nonce).digest("base64");
  const input = { ...base, provider: "plivo", url, extra: nonce, secret: authToken, signature, body: "Status=delivered" } satisfies VerifierInput;

  test("passes a valid signature, ignoring the query string", async () => {
    expect((await verifyWebhook(input)).valid).toBe(true);
  });
  test("fails another nonce", async () => {
    expect((await verifyWebhook({ ...input, extra: "999" })).valid).toBe(false);
  });
});

describe("Vonage", () => {
  const secret = "vonage_signature_secret_0001";
  const body = '{"message_uuid":"aaaaaaaa-bbbb-cccc-dddd-000000000001","status":"delivered"}';
  const jwt = (claims: Record<string, unknown>) => {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}`;
    return `${unsigned}.${createHmac("sha256", secret).update(unsigned).digest("base64url")}`;
  };
  const hash = createHash("sha256").update(body).digest("hex");
  const input = { ...base, provider: "vonage", body, secret, signature: `Bearer ${jwt({ iat: nowSec - 10, payload_hash: hash })}` } satisfies VerifierInput;

  test("passes a valid token, with or without the Bearer prefix", async () => {
    expect((await verifyWebhook(input)).valid).toBe(true);
    expect((await verifyWebhook({ ...input, signature: input.signature.replace("Bearer ", "") })).valid).toBe(true);
  });
  test("flags a changed body through payload_hash", async () => {
    const result = await verifyWebhook({ ...input, body: body.replace("delivered", "rejected") });
    expect(result.valid).toBe(false);
    expect(result.checks.find((check) => check.label === "payload_hash")?.ok).toBe(false);
  });
  test("fails the wrong secret", async () => {
    expect((await verifyWebhook({ ...input, secret: "another_secret" })).valid).toBe(false);
  });
  test("says the body is not authenticated when payload_hash is empty", async () => {
    const result = await verifyWebhook({ ...input, signature: `Bearer ${jwt({ iat: nowSec, payload_hash: "" })}`, body: "anything" });
    expect(result.valid).toBe(true);
    expect(result.checks.find((check) => check.label === "payload_hash")?.detail).toContain("not authenticated");
  });
  test("rejects an old iat unless the age check is off", async () => {
    const old = { ...input, signature: `Bearer ${jwt({ iat: nowSec - 3600, payload_hash: hash })}` };
    expect((await verifyWebhook(old)).valid).toBe(false);
    expect((await verifyWebhook({ ...old, checkAge: false })).valid).toBe(true);
  });
});

describe("makeExample", () => {
  test.each(["twilio", "telnyx", "plivo", "vonage"] satisfies VerifierProvider[])("%p example verifies", async (provider) => {
    const example = await makeExample(provider, now);
    expect((await verifyWebhook({ ...example, checkAge: true, now })).valid).toBe(true);
    expect((await verifyWebhook({ ...example, secret: example.secret.slice(1), checkAge: true, now })).valid).toBe(false);
  });
});

describe("serverExample on the verifier page", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const webhooksSource = resolve(here, "../../../../packages/sms-sdk/src/webhooks/index.ts");
  const pagePath = resolve(here, "../tools/sms-webhook-verifier.astro");

  test("type-checks against the SDK source", async () => {
    const source = await readFile(pagePath, "utf8");
    const raw = source.match(/const serverExample = `([\s\S]*?)`;/)?.[1];
    if (raw === undefined) throw new Error("serverExample not found in sms-webhook-verifier.astro");
    const code = raw.replaceAll("\\`", "`").replaceAll("\\${", "${");
    const work = await mkdtemp(join(tmpdir(), "sms-webhook-sample-"));
    try {
    const file = join(work, "sample.ts");
    await writeFile(file, `${code}\n`);
    // The sample and the SDK source read process.env; declare it rather than pull in @types/node.
    const globals = join(work, "globals.d.ts");
    await writeFile(globals, "declare var process: { env: Record<string, string | undefined> };\n");
    const program = ts.createProgram([file, globals], {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      lib: ["lib.es2023.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
      types: [],
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      paths: { "@opencoredev/sms-sdk/webhooks": [webhooksSource] },
    });
    const messages = ts
      .getPreEmitDiagnostics(program)
      .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    expect(messages).toEqual([]);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});

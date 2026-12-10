import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { EXAMPLES, KNOWN_CODES, lookup, PROVIDERS, type LookupProvider } from "./error-codes";

const here = dirname(fileURLToPath(import.meta.url));
const sdkSource = resolve(here, "../../../../packages/sms-sdk/src");
const providers = Object.keys(PROVIDERS) as LookupProvider[];

// The codes each adapter's <provider>RejectionCategory() checks, read from
// the SDK source, so a code added there fails this test until the page lists it.
async function sourceCodes(provider: LookupProvider): Promise<string[]> {
  const source = await readFile(join(sdkSource, "providers", `${provider}.ts`), "utf8");
  const start = source.indexOf(`export function ${provider}RejectionCategory(`);
  if (start === -1) throw new Error(`${provider}RejectionCategory not found`);
  const body = source.slice(start, source.indexOf("\n}\n", start));
  const codes = [...body.matchAll(/case "([^"]+)":|code === "([^"]+)"/g)].map((match) => match[1] ?? match[2] ?? "");
  return [...new Set(codes)];
}

describe("KNOWN_CODES", () => {
  for (const provider of providers) {
    test(`${provider}: lists every code the adapter maps`, async () => {
      const listed = KNOWN_CODES.filter((row) => row.provider === provider).map((row) => row.code);
      expect([...listed].sort()).toEqual((await sourceCodes(provider)).sort());
    });
  }

  test("each code gets the listed category from the SDK", () => {
    for (const row of KNOWN_CODES) {
      // A rate-limit code is checked on a 429, the status a provider sends it with.
      const result = lookup({ provider: row.provider, status: row.category === "rate_limited" ? 429 : 400, code: row.code });
      expect({ ...row, result: result.kind === "rejected" ? result.category : result.kind }).toEqual({
        ...row,
        result: row.category,
      });
    }
  });
});

describe("lookup", () => {
  test("falls back on sender, account, auth and rate limits only", () => {
    expect(lookup({ provider: "twilio", status: 400, code: "21606" })).toMatchObject({ category: "sender", fallsBack: true });
    expect(lookup({ provider: "twilio", status: 400, code: "21408" })).toMatchObject({ category: "account", fallsBack: true });
    expect(lookup({ provider: "twilio", status: 401, code: "" })).toMatchObject({ category: "auth", fallsBack: true, thrown: "ProviderAuthError" });
    expect(lookup({ provider: "telnyx", status: 429, code: "40318" })).toMatchObject({
      category: "rate_limited",
      fallsBack: true,
      thrown: "ProviderRateLimitedError",
    });
    expect(lookup({ provider: "twilio", status: 400, code: "21610" })).toMatchObject({ category: "compliance", fallsBack: false });
    expect(lookup({ provider: "twilio", status: 400, code: "21211" })).toMatchObject({ category: "recipient", fallsBack: false });
  });

  test("an unlisted code is request and doesn't fall back", () => {
    expect(lookup({ provider: "twilio", status: 400, code: "21602" })).toMatchObject({ category: "request", fallsBack: false });
  });

  test("5xx and a 429 without the documented rate-limit error are unknown", () => {
    for (const provider of providers) {
      expect(lookup({ provider, status: 503, code: "" })).toEqual({ kind: "unknown", reason: "server_error" });
    }
    expect(lookup({ provider: "twilio", status: 429, code: "" })).toEqual({ kind: "unknown", reason: "unexpected_status" });
    expect(lookup({ provider: "telnyx", status: 429, code: "10009" })).toEqual({ kind: "unknown", reason: "unexpected_status" });
    expect(lookup({ provider: "vonage", status: 429, code: "1420" })).toEqual({ kind: "unknown", reason: "unexpected_status" });
    expect(lookup({ provider: "sinch", status: 429, code: "" })).toEqual({ kind: "unknown", reason: "unexpected_status" });
    // Plivo and Bandwidth: a 429 without the provider's own field proves nothing.
    expect(lookup({ provider: "plivo", status: 429, code: "", fromProvider: false })).toEqual({ kind: "unknown", reason: "unexpected_status" });
    expect(lookup({ provider: "bandwidth", status: 429, code: "", fromProvider: false })).toEqual({ kind: "unknown", reason: "unexpected_status" });
    expect(lookup({ provider: "plivo", status: 401, code: "", fromProvider: false })).toMatchObject({ category: "auth" });
  });

  test("status rules on the page match the SDK", () => {
    expect(lookup({ provider: "twilio", status: 401, code: "21610" })).toMatchObject({ category: "auth" });
    expect(lookup({ provider: "twilio", status: 403, code: "21610" })).toMatchObject({ category: "compliance" });
    expect(lookup({ provider: "twilio", status: 403, code: "" })).toMatchObject({ category: "auth" });
    expect(lookup({ provider: "telnyx", status: 401, code: "40300" })).toMatchObject({ category: "compliance" });
    expect(lookup({ provider: "plivo", status: 401, code: "" })).toMatchObject({ category: "auth" });
    expect(lookup({ provider: "plivo", status: 429, code: "", fromProvider: true })).toMatchObject({ category: "rate_limited" });
    expect(lookup({ provider: "plivo", status: 429, code: "" })).toEqual({ kind: "unknown", reason: "unexpected_status" });
    expect(lookup({ provider: "plivo", status: 404, code: "" })).toMatchObject({ category: "request" });
    expect(lookup({ provider: "vonage", status: 402, code: "" })).toMatchObject({ category: "account" });
    expect(lookup({ provider: "vonage", status: 403, code: "" })).toMatchObject({ category: "auth" });
    expect(lookup({ provider: "bandwidth", status: 403, code: "" })).toMatchObject({ category: "auth" });
    expect(lookup({ provider: "bandwidth", status: 404, code: "" })).toMatchObject({ category: "account" });
    expect(lookup({ provider: "bandwidth", status: 429, code: "", fromProvider: true })).toMatchObject({ category: "rate_limited" });
    expect(lookup({ provider: "bandwidth", status: 429, code: "" })).toEqual({ kind: "unknown", reason: "unexpected_status" });
    expect(lookup({ provider: "bandwidth", status: 400, code: "" })).toMatchObject({ category: "request" });
    expect(lookup({ provider: "sinch", status: 403, code: "40004" })).toMatchObject({ category: "auth" });
    expect(lookup({ provider: "sinch", status: 429, code: "TOO_MANY_REQUESTS" })).toMatchObject({ category: "rate_limited" });
  });

  test("rejects statuses outside 400 to 599", () => {
    for (const status of [200, 302, 399, 600, Number.NaN, 400.5]) {
      expect(lookup({ provider: "twilio", status, code: "" }).kind).toBe("invalid");
    }
  });

  test("every example gives an answer", () => {
    for (const example of EXAMPLES) expect(lookup(example).kind).not.toBe("invalid");
  });
});

describe("serverExample on the error code page", () => {
  const pagePath = resolve(here, "../tools/sms-error-codes.astro");

  test("type-checks against the SDK source", async () => {
    const source = await readFile(pagePath, "utf8");
    const raw = source.match(/const serverExample = `([\s\S]*?)`;/)?.[1];
    if (raw === undefined) throw new Error("serverExample not found in sms-error-codes.astro");
    const code = raw.replaceAll("\\`", "`").replaceAll("\\${", "${");
    const work = await mkdtemp(join(tmpdir(), "sms-error-codes-sample-"));
    try {
      const file = join(work, "sample.ts");
      await writeFile(file, `${code}\nexport {};\n`);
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
        paths: {
          "@opencoredev/sms-sdk": [join(sdkSource, "index.ts")],
          "@opencoredev/sms-sdk/telnyx": [join(sdkSource, "providers/telnyx.ts")],
          "@opencoredev/sms-sdk/twilio": [join(sdkSource, "providers/twilio.ts")],
        },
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

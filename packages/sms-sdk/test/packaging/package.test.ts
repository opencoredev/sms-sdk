import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const PACKAGE_DIR = resolve(import.meta.dir, "../..");
const SUBPATHS = ["", "/twilio", "/telnyx", "/plivo", "/vonage", "/bandwidth", "/sinch", "/webhooks", "/testing", "/encoding", "/mcp"];
const ADAPTERS = ["twilio", "telnyx", "plivo", "vonage", "bandwidth", "sinch"];

type PackFile = { path: string };
let packedFiles: string[] = [];
let consumerDir = "";

function run(command: string, args: string[], cwd: string): string {
  return execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
}

beforeAll(() => {
  run("bun", ["run", "build"], PACKAGE_DIR);
  const report: unknown = JSON.parse(run("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], PACKAGE_DIR));
  const first: unknown = Array.isArray(report) ? report[0] : undefined;
  const files: unknown = typeof first === "object" && first !== null && "files" in first ? first.files : undefined;
  packedFiles = Array.isArray(files) ? files.map((file: PackFile) => file.path) : [];

  // Install the real tarball into a throwaway consumer project so package.json
  // exports and the `bin` launcher (`node_modules/.bin/sms-sdk`) are both wired.
  consumerDir = mkdtempSync(join(tmpdir(), "sms-sdk-consumer-"));
  const tarball = run("npm", ["pack", "--ignore-scripts", "--pack-destination", consumerDir], PACKAGE_DIR).trim().split("\n").at(-1) ?? "";
  writeFileSync(join(consumerDir, "package.json"), JSON.stringify({ name: "consumer", type: "module", private: true }));
  run(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--offline", join(consumerDir, tarball)],
    consumerDir,
  );
}, 180_000);

afterAll(() => {
  if (consumerDir) {
    rmSync(consumerDir, { recursive: true, force: true });
  }
});

describe("published package", () => {
  test("ships only dist and documentation files", () => {
    expect(packedFiles.length).toBeGreaterThan(0);
    const allowed = /^(dist\/.+|README\.md|CHANGELOG\.md|LICENSE|PROVIDERS\.md|package\.json)$/;
    expect(packedFiles.filter((path) => !allowed.test(path))).toEqual([]);
    expect(packedFiles.some((path) => path.startsWith("dist/cli/bin.js"))).toBe(true);
    expect(packedFiles.some((path) => /(^|\/)test\/|\.test\.|\.env/.test(path))).toBe(false);
  });

  test("every export target is in the tarball", () => {
    const manifest: { exports: Record<string, string | { types: string; import: string; default: string }> } = JSON.parse(
      readFileSync(join(PACKAGE_DIR, "package.json"), "utf8"),
    );
    for (const target of Object.values(manifest.exports)) {
      const paths = typeof target === "string" ? [target] : [target.types, target.import, target.default];
      for (const path of paths) {
        expect(packedFiles).toContain(path.replace(/^\.\//, ""));
      }
    }
  });

  test("is ESM only: every subpath has a default condition equal to import and no require build", () => {
    const manifest: { exports: Record<string, string | Record<string, string>> } = JSON.parse(
      readFileSync(join(PACKAGE_DIR, "package.json"), "utf8"),
    );
    for (const [subpath, target] of Object.entries(manifest.exports)) {
      if (typeof target === "string") {
        continue;
      }
      expect({ subpath, keys: Object.keys(target) }).toEqual({ subpath, keys: ["types", "import", "default"] });
      expect(target["default"]).toBe(target["import"]);
    }
  });

  test("tools that resolve without the import condition still find every subpath", () => {
    // require.resolve uses the require/node/default conditions. Without a
    // default condition this failed with ERR_PACKAGE_PATH_NOT_EXPORTED.
    const script = `
      const subpaths = ${JSON.stringify(SUBPATHS)};
      const out = subpaths.map((subpath) => require.resolve("@opencoredev/sms-sdk" + subpath).includes("/dist/"));
      console.log(JSON.stringify(out));
    `;
    const resolved: boolean[] = JSON.parse(run("node", ["--input-type=commonjs", "-e", script], consumerDir));
    expect(resolved).toEqual(SUBPATHS.map(() => true));
  });

  test("has zero runtime and peer dependencies", () => {
    const manifest: Record<string, unknown> = JSON.parse(readFileSync(join(PACKAGE_DIR, "package.json"), "utf8"));
    expect(manifest["dependencies"]).toBeUndefined();
    expect(manifest["peerDependencies"]).toBeUndefined();
    expect(manifest["optionalDependencies"]).toBeUndefined();
    expect(manifest["sideEffects"]).toBe(false);
  });

  test("every subpath imports under Node", () => {
    const script = `
      const subpaths = ${JSON.stringify(SUBPATHS)};
      const out = {};
      for (const subpath of subpaths) {
        const mod = await import("@opencoredev/sms-sdk" + subpath);
        out[subpath || "."] = Object.keys(mod).length;
      }
      console.log(JSON.stringify(out));
    `;
    const counts: Record<string, number> = JSON.parse(run("node", ["--input-type=module", "-e", script], consumerDir));
    for (const subpath of SUBPATHS) {
      expect(counts[subpath || "."]).toBeGreaterThan(0);
    }
  });

  test("every subpath imports under Bun", () => {
    const file = join(consumerDir, "smoke.mjs");
    writeFileSync(
      file,
      `for (const subpath of ${JSON.stringify(SUBPATHS)}) { await import("@opencoredev/sms-sdk" + subpath); }\nconsole.log("ok");\n`,
    );
    expect(run("bun", [file], consumerDir).trim()).toBe("ok");
  });

  test("Node releases deleted and expired records before the next reservation", () => {
    const script = `
      import { memoryIdempotencyStore } from "@opencoredev/sms-sdk";
      import { text } from "node:stream/consumers";
      import { setImmediate } from "node:timers/promises";
      import { getHeapSnapshot } from "node:v8";

      async function drain(method, keep) {
        const store = memoryIdempotencyStore();
        const now = Date.now() - 120_000;
        for (let i = 0; i < 64; i++) {
          const key = "appt:" + i;
          const fingerprint = i.toString(16).padStart(64, method === "get" ? "e" : "d");
          const { reservationId } = await store.reserve({ key, fingerprint, now });
          const error = { name: "ProviderRejectedError", code: "provider_rejected", message: "Rejected", retrySafe: true, attempts: [] };
          const record = { state: "rejected", fingerprint, error };
          await store.finalize({ key, reservationId, record, ttlSec: 60, now });
        }
        for (let i = 0; i < 64 - keep; i++) await store[method]("appt:" + i);
        return store;
      }

      const deleted = await drain("delete", 0);
      const expired = await drain("get", 1);
      await setImmediate();
      // Keep both stores alive. Only the one untouched fingerprint should survive GC.
      const heap = await text(getHeapSnapshot());
      const fingerprints = new Set(heap.match(/(?:e{62}|d{62})[0-9a-f]{2}/g));
      console.log(deleted.size, expired.size, fingerprints.size);
    `;
    expect(run("node", ["--input-type=module", "-e", script], consumerDir).trim()).toBe("0 1 1");
  });

  test("a send works end to end from the installed package under Node", () => {
    const script = `
      import { createSmsClient } from "@opencoredev/sms-sdk";
      import { twilio } from "@opencoredev/sms-sdk/twilio";
      import { mockFetch } from "@opencoredev/sms-sdk/testing";
      const fake = mockFetch({ status: 201, body: { sid: "SM0123456789abcdef0123456789abcdef", status: "queued" } });
      const sms = createSmsClient({ adapters: [twilio({ accountSid: "AC0123456789abcdef0123456789abcdef", authToken: "t", from: "+15005550006", fetch: fake.fetch })] });
      const result = await sms.send({ to: "+14155550123", body: "hi" });
      console.log(result.providerId, fake.calls.length);
    `;
    expect(run("node", ["--input-type=module", "-e", script], consumerDir).trim()).toBe("SM0123456789abcdef0123456789abcdef 1");
  });

  test("providerOptions reach the request from the installed package under Node", () => {
    const script = `
      import { createSmsClient } from "@opencoredev/sms-sdk";
      import { twilio } from "@opencoredev/sms-sdk/twilio";
      import { mockFetch } from "@opencoredev/sms-sdk/testing";
      const fake = mockFetch({ status: 201, body: { sid: "SM0123456789abcdef0123456789abcdef", status: "queued" } });
      const sms = createSmsClient({ adapters: [twilio({ accountSid: "AC0123456789abcdef0123456789abcdef", authToken: "t", from: "+15005550006", fetch: fake.fetch })] });
      await sms.send({ to: "+14155550123", body: "hi", providerOptions: { twilio: { smartEncoded: true } } });
      console.log(new URLSearchParams(fake.calls[0].body).get("SmartEncoded"));
    `;
    expect(run("node", ["--input-type=module", "-e", script], consumerDir).trim()).toBe("true");
  });

  test("providerOptions are typed per imported adapter in the published declarations", () => {
    const tsc = join(dirname(Bun.resolveSync("typescript/package.json", PACKAGE_DIR)), "bin", "tsc");
    writeFileSync(
      join(consumerDir, "options.ts"),
      `import {
  createSmsClient,
  type SmsSendInput,
  type SmsSendManyItemResult,
  type SmsSendManyOptions,
} from "@opencoredev/sms-sdk";
import {
  createSmsMcpHttpHandler,
  createSmsMcpServer,
  createStdioLineWriter,
  serveSmsMcpStdio,
  type SmsMcpClient,
  type StdioLineWriter,
  type StdioLineWriterOptions,
  type StdioWritableStream,
} from "@opencoredev/sms-sdk/mcp";
import { twilio } from "@opencoredev/sms-sdk/twilio";
import { telnyx } from "@opencoredev/sms-sdk/telnyx";

const sms = createSmsClient({ adapters: [twilio({ accountSid: "AC0", authToken: "t" }), telnyx({ apiKey: "k" })] });
const input: SmsSendInput = {
  to: "+14155550123",
  body: "hi",
  providerOptions: { twilio: { shortenUrls: true, extra: { TrafficType: "free" } }, telnyx: { autoDetect: true } },
};
void sms.validate(input);
const batchOptions: SmsSendManyOptions = { concurrency: 4 };
const batchPromise: Promise<readonly SmsSendManyItemResult[]> = sms.sendMany([input], batchOptions);
void batchPromise;

const mcpClient: SmsMcpClient = sms;
const mcpServer = createSmsMcpServer(mcpClient, { allowLiveSend: false });
const httpHandler = createSmsMcpHttpHandler(mcpServer, {
  authorize: () => true,
  maxBatchConcurrency: 4,
});
void httpHandler;
const fakeStream: StdioWritableStream = {
  write: (_chunk, cb) => {
    cb?.(null);
    return true;
  },
  on: () => undefined,
  once: () => undefined,
  off: () => undefined,
};
const writerOptions: StdioLineWriterOptions = { onError: () => undefined };
const writer: StdioLineWriter = createStdioLineWriter(fakeStream, writerOptions);
const emptyInput: AsyncIterable<string> = {
  async *[Symbol.asyncIterator]() {},
};
void serveSmsMcpStdio(mcpServer, { input: emptyInput, write: writer });
writer.dispose();

// @ts-expect-error unknown Twilio option
const unknownOption: SmsSendInput = { to: "+14155550123", body: "hi", providerOptions: { twilio: { shortenUrl: true } } };
// @ts-expect-error vonage is not imported, so it has no key
const notImported: SmsSendInput = { to: "+14155550123", body: "hi", providerOptions: { vonage: {} } };
export { unknownOption, notImported };
`,
    );
    writeFileSync(
      join(consumerDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          exactOptionalPropertyTypes: true,
          noUncheckedIndexedAccess: true,
          module: "NodeNext",
          moduleResolution: "NodeNext",
          target: "ES2022",
          lib: ["ES2022", "DOM"],
          types: [],
          noEmit: true,
          skipLibCheck: false,
        },
        files: ["options.ts"],
      }),
    );
    expect(run("node", [tsc, "-p", consumerDir], consumerDir)).toBe("");
  }, 30_000);

  test("a custom adapter's providerOptions augmentation works in any file order", () => {
    const tsc = join(dirname(Bun.resolveSync("typescript/package.json", PACKAGE_DIR)), "bin", "tsc");
    writeFileSync(
      join(consumerDir, "acme-options.ts"),
      `declare module "@opencoredev/sms-sdk" {
  interface SmsProviderOptions {
    readonly acme?: { readonly priority?: "high" };
  }
}
export {};
`,
    );
    writeFileSync(
      join(consumerDir, "send.ts"),
      `import "@opencoredev/sms-sdk/vonage";
import type { SmsSendInput } from "@opencoredev/sms-sdk";

export const input: SmsSendInput = {
  to: "+14155550123",
  body: "hi",
  providerOptions: { acme: { priority: "high" }, vonage: { clientRef: "order-1" } },
};
`,
    );
    // Check both file orders. When SmsProviderOptions was only re-exported from
    // the root, this augmentation was lost if TypeScript read it first.
    for (const files of [["acme-options.ts", "send.ts"], ["send.ts", "acme-options.ts"]]) {
      writeFileSync(
        join(consumerDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            strict: true,
            module: "NodeNext",
            moduleResolution: "NodeNext",
            target: "ES2022",
            lib: ["ES2022", "DOM"],
            types: [],
            noEmit: true,
            skipLibCheck: false,
          },
          files,
        }),
      );
      expect(run("node", [tsc, "-p", consumerDir], consumerDir)).toBe("");
    }
  }, 30_000);

  test("Telnyx Ed25519 webhook verification works under Node", () => {
    const script = `
      import { parseSmsWebhook } from "@opencoredev/sms-sdk/webhooks";
      import { generateTelnyxKeyPair, signedTelnyxRequest } from "@opencoredev/sms-sdk/testing";
      const keys = await generateTelnyxKeyPair();
      const body = { data: { event_type: "message.finalized", id: "e1", payload: { id: "m1", to: [{ status: "delivered" }] } } };
      const request = await signedTelnyxRequest({ privateKey: keys.privateKey, url: "https://example.com/t", body });
      const event = await parseSmsWebhook({ provider: "telnyx", request, credentials: { publicKey: keys.publicKey } });
      console.log(event.type);
    `;
    expect(run("node", ["--input-type=module", "-e", script], consumerDir).trim()).toBe("message.delivered");
  });

  test("the installed CLI launcher runs under Node from the installed package", () => {
    const bin = join(consumerDir, "node_modules/.bin/sms-sdk");
    const help = run(bin, ["--help"], consumerDir);
    expect(help).toContain("Usage: sms-sdk <command>");
    expect(help).toContain("doctor");
    expect(help).toContain("providers");
    expect(help).toContain("send");
    expect(help).toContain("lookup");
    expect(help).toContain("webhooks verify");
    expect(help).toContain("mcp");
    const providers = JSON.parse(run(bin, ["providers", "--json"], consumerDir)) as Array<{ name: string }>;
    expect(providers.map((p) => p.name)).toEqual(["twilio", "telnyx", "plivo", "vonage", "bandwidth", "sinch"]);

    const mcpInput = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    ].join("\n") + "\n";
    const mcpResult = spawnSync(bin, ["mcp"], {
      cwd: consumerDir,
      encoding: "utf8",
      input: mcpInput,
      timeout: 30_000,
      env: {
        PATH: process.env.PATH,
        TWILIO_ACCOUNT_SID: "AC0123456789abcdef0123456789abcdef",
        TWILIO_AUTH_TOKEN: "fixture-token",
        TWILIO_FROM: "+15005550006",
      },
    });
    expect(mcpResult.status).toBe(0);
    expect(mcpResult.stderr).toBe("");
    const frames = mcpResult.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { jsonrpc: string; id: number; result?: Record<string, unknown> });
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: "2025-06-18" },
    });
    const tools = (frames[1]?.result?.tools as Array<{ name: string }> | undefined) ?? [];
    expect(tools.map((tool) => tool.name)).toEqual([
      "sms_capabilities",
      "sms_estimate_segments",
      "sms_validate",
      "sms_get_message",
      "sms_send",
    ]);
  });
});

describe("module isolation", () => {
  const dist = join(PACKAGE_DIR, "dist");

  function reachable(entry: string): Set<string> {
    const seen = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const file = queue.pop();
      if (file === undefined || seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/(?:import|export)[^"']*?from\s*["'](\.[^"']+)["']|import\(\s*["'](\.[^"']+)["']\s*\)/g)) {
        const specifier = match[1] ?? match[2];
        if (specifier !== undefined) {
          queue.push(resolve(dirname(file), specifier));
        }
      }
    }
    return seen;
  }

  test.each(ADAPTERS.map((adapter) => [adapter]))("dist/providers/%s.js never loads another adapter", (adapter) => {
    const files = [...reachable(join(dist, "providers", `${adapter}.js`))].map((file) => file.slice(dist.length + 1));
    const others = ADAPTERS.filter((other) => other !== adapter).map((other) => `providers/${other}.js`);
    expect(files.filter((file) => others.includes(file))).toEqual([]);
    expect(files.some((file) => file.startsWith("webhooks/") || file.startsWith("testing/") || file.startsWith("cli/") || file.startsWith("mcp/"))).toBe(false);
  });

  test("the root entry loads no adapter, webhook, CLI, or MCP code", () => {
    const files = [...reachable(join(dist, "index.js"))].map((file) => file.slice(dist.length + 1));
    expect(files.filter((file) => /^(providers|webhooks|testing|cli|mcp)\//.test(file))).toEqual([]);
  });

  test("the MCP entry loads no adapter, webhook, testing, or CLI code", () => {
    const files = [...reachable(join(dist, "mcp/index.js"))].map((file) => file.slice(dist.length + 1));
    expect(files.filter((file) => /^(providers|webhooks|testing|cli)\//.test(file))).toEqual([]);
  });

  test("built files never import a bare package", () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(path);
        } else if (entry.name.endsWith(".js")) {
          const source = readFileSync(path, "utf8");
          // Line-anchored so code samples inside JSDoc comments are ignored.
          for (const match of source.matchAll(/^\s*(?:import|export)\b[^\n]*?from\s*["']([^."'][^"']*)["']/gm)) {
            offenders.push(`${path.slice(dist.length + 1)}: ${match[1] ?? ""}`);
          }
        }
      }
    };
    walk(dist);
    expect(offenders).toEqual([]);
  });
});

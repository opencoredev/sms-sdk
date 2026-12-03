import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as root from "../../src/index.js";
import { SDK_VERSION } from "../../src/version.js";
import * as encoding from "../../src/core/encoding.js";
import * as twilio from "../../src/providers/twilio.js";
import * as telnyx from "../../src/providers/telnyx.js";
import * as plivo from "../../src/providers/plivo.js";
import * as vonage from "../../src/providers/vonage.js";
import * as bandwidth from "../../src/providers/bandwidth.js";
import * as sinch from "../../src/providers/sinch.js";
import * as webhooks from "../../src/webhooks/index.js";
import * as testing from "../../src/testing/index.js";
import * as mcp from "../../src/mcp/index.js";

describe("public exports", () => {
  test("root exports the client, errors, and helpers", () => {
    expect(typeof root.createSmsClient).toBe("function");
    expect(typeof root.memoryIdempotencyStore).toBe("function");
    expect(typeof root.HandoffUnknownError).toBe("function");
    expect(typeof root.estimateSegments).toBe("function");
    expect(typeof root.MessageLookupError).toBe("function");
  });

  test("each subpath exports its entry point", () => {
    expect(typeof encoding.estimateSegments).toBe("function");
    expect(typeof twilio.twilio).toBe("function");
    expect(typeof telnyx.telnyx).toBe("function");
    expect(typeof plivo.plivo).toBe("function");
    expect(typeof vonage.vonage).toBe("function");
    expect(typeof bandwidth.bandwidth).toBe("function");
    expect(typeof sinch.sinch).toBe("function");
    expect(typeof webhooks.parseSmsWebhook).toBe("function");
    expect(typeof webhooks.parseSmsWebhooks).toBe("function");
    expect(typeof testing.memory).toBe("function");
    expect(typeof testing.runSmsAdapterContract).toBe("function");
    expect(typeof mcp.createSmsMcpServer).toBe("function");
    expect(typeof mcp.createStdioLineWriter).toBe("function");
    expect(typeof mcp.serveSmsMcpStdio).toBe("function");
    expect(typeof mcp.createSmsMcpHttpHandler).toBe("function");
  });

  test("SDK_VERSION stays synced with package.json", () => {
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dir, "../../package.json"), "utf8")) as {
      version: string;
    };
    expect(SDK_VERSION).toBe(pkg.version);
  });
});

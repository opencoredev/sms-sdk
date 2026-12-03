import type { SmsAdapter } from "../core/adapters.js";
import { createSmsClient } from "../core/client.js";
import { createSmsMcpServer, serveSmsMcpStdio } from "../mcp/index.js";
import {
  adapterFromEnv,
  DOCTOR_PROVIDERS,
  isDoctorProvider,
  isProviderEnvConfigured,
  type DoctorProvider,
} from "./config.js";
import type { DoctorExitCode } from "./doctor.js";
import { splitFlagToken, type CliOptions } from "./shared.js";

const MCP_USAGE = `Usage: sms-sdk mcp [options]

Starts the zero-dependency MCP server over stdio (newline-delimited JSON-RPC).
The default CLI MCP client configures no persistent idempotency store (concurrent
calls coalesce in-process; cross-call deduplication requires createSmsMcpServer
with a store-backed SmsClient).

Options:
  --adapter <name>         Adapter to enable (repeatable; default: all configured in env)
  --vonage-auth <basic|jwt> Auth mode when using the vonage adapter
  --allow-live-send        Allow sms_send to send billable messages when confirmSend: true
                           (default: dry-run preview only)
  --help                   Show this help`;

export async function runMcp(argv: readonly string[], options: CliOptions): Promise<DoctorExitCode> {
  const requested: DoctorProvider[] = [];
  let allowLiveSend = false;
  let vonageAuth: "basic" | "jwt" | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      break;
    }
    if (token === "--help" || token === "-h") {
      options.io.stdout(MCP_USAGE);
      return 0;
    }
    if (token === "--allow-live-send") {
      allowLiveSend = true;
      continue;
    }
    const { flag, inlineValue } = splitFlagToken(token);
    if (flag === "--adapter") {
      const next = inlineValue ?? argv[i + 1];
      if (!isDoctorProvider(next)) {
        options.io.stderr(`error: --adapter must be one of ${DOCTOR_PROVIDERS.join(", ")}`);
        options.io.stderr(MCP_USAGE);
        return 2;
      }
      if (!requested.includes(next)) {
        requested.push(next);
      }
      if (inlineValue === undefined) {
        i += 1;
      }
      continue;
    }
    if (flag === "--vonage-auth") {
      const next = inlineValue ?? argv[i + 1];
      if (next !== "basic" && next !== "jwt") {
        options.io.stderr("error: --vonage-auth must be basic or jwt");
        options.io.stderr(MCP_USAGE);
        return 2;
      }
      vonageAuth = next;
      if (inlineValue === undefined) {
        i += 1;
      }
      continue;
    }
    options.io.stderr(`error: unknown option "${flag}"`);
    options.io.stderr(MCP_USAGE);
    return 2;
  }

  const names: DoctorProvider[] =
    requested.length > 0
      ? requested
      : DOCTOR_PROVIDERS.filter((provider) => isProviderEnvConfigured(provider, options.env));

  if (names.length === 0) {
    options.io.stderr(
      "error: no SMS provider credentials found in environment. Set provider env vars or pass --adapter <name>.",
    );
    return 1;
  }

  const adapters: SmsAdapter[] = [];
  try {
    for (const name of names) {
      adapters.push(
        adapterFromEnv(
          name,
          options.env,
          options.fetch,
          name === "vonage" && vonageAuth !== undefined ? { vonageAuth } : undefined,
        ),
      );
    }
  } catch (error) {
    options.io.stderr(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const first = adapters[0];
  if (first === undefined) {
    return 1;
  }
  if (options.stdin === undefined) {
    options.io.stderr("error: sms-sdk mcp requires a stdin stream.");
    return 1;
  }

  const sms = createSmsClient({ adapters: [first, ...adapters.slice(1)] });
  const server = createSmsMcpServer(sms, { allowLiveSend });
  const write =
    options.io.writeRaw ??
    ((chunk: string) => {
      options.io.stdout(chunk.replace(/\n$/, ""));
    });
  try {
    await serveSmsMcpStdio(server, { input: options.stdin, write });
    return 0;
  } catch (error) {
    options.io.stderr(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

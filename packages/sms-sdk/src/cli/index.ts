import { runDoctor, type DoctorExitCode } from "./doctor.js";
import { runLookup } from "./lookup.js";
import { runMcp } from "./mcp.js";
import { runProviders } from "./providers.js";
import { runSend } from "./send.js";
import { CLI_USAGE, type CliIo, type CliOptions } from "./shared.js";
import { runWebhooks } from "./webhooks.js";

export { CLI_USAGE, type CliIo, type CliOptions };

/** Dispatches `sms-sdk <command>`. */
export async function runCli(options: CliOptions): Promise<DoctorExitCode> {
  const [command, ...rest] = options.argv;
  if (command === undefined || command === "--help" || command === "-h") {
    options.io.stdout(CLI_USAGE);
    return 0;
  }

  switch (command) {
    case "doctor":
      return runDoctor(options);
    case "providers":
      return runProviders(rest, options);
    case "send":
      return runSend(rest, options);
    case "lookup":
      return runLookup(rest, options);
    case "webhooks":
      return runWebhooks(rest, options);
    case "mcp":
      return runMcp(rest, options);
    default:
      options.io.stderr(`error: unknown command "${command}"`);
      options.io.stderr(CLI_USAGE);
      return 2;
  }
}

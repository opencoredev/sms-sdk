import { isE164, maskPhoneNumber } from "../core/e164.js";
import type { DoctorIo, DoctorOptions } from "./doctor.js";

/** IO callbacks for {@link runCli}. */
export type CliIo = DoctorIo & {
  /** Raw stdout writer used by stdio transports like `sms-sdk mcp` (no trailing newline added). */
  readonly writeRaw?: (chunk: string) => void | Promise<void>;
};

/** Options for {@link runCli}. */
export type CliOptions = Omit<DoctorOptions, "io"> & {
  readonly io: CliIo;
  /** Optional stdin stream for `webhooks verify --body -` and `mcp`. */
  readonly stdin?: AsyncIterable<Uint8Array | string>;
};

/** Root usage text for `sms-sdk`. */
export const CLI_USAGE = `Usage: sms-sdk <command> [options]

Commands:
  doctor            Check provider configuration locally (or --live for one confirmed send)
  providers         List all built-in providers, capabilities, and env var requirements
  send              Validate a message locally (or --live with confirmation to send)
  lookup            Look up a sent message's delivery status by provider ID (read-only)
  webhooks verify   Verify and normalize a webhook request locally
  mcp               Start the zero-dependency stdio MCP server for configured providers

Run "sms-sdk <command> --help" for command-specific flags.`;

export const HTTP_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// RFC 9110 §5.5 field-value: reject C0 controls except interior HTAB (0x09), DEL (0x7F), and >0xFF.
// oxlint-disable-next-line no-control-regex -- intentional RFC 9110 header control-character rejection
export const INVALID_HTTP_HEADER_VALUE = /[\u0000-\u0008\u000a-\u001f\u007f]|[^\u0000-\u00ff]/;

export function trimHttpOws(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/g, "");
}

export function isMissingFlagValue(next: string | undefined): next is undefined {
  return next === undefined || next === "-h" || next.startsWith("--");
}

export function splitFlagToken(token: string): { readonly flag: string; readonly inlineValue: string | undefined } {
  const eq = token.indexOf("=");
  if (eq > 0 && token.startsWith("--")) {
    return { flag: token.slice(0, eq), inlineValue: token.slice(eq + 1) };
  }
  return { flag: token, inlineValue: undefined };
}

function normalizeWhatwgUrlInput(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) <= 0x20) {
    end -= 1;
  }
  return value.slice(start, end).replace(/[\t\n\r]/g, "");
}

export function parseHttpUrl(
  value: string,
  flagName: string,
): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly message: string } {
  try {
    const normalized = normalizeWhatwgUrlInput(value);
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, message: `${flagName} must be an absolute http or https URL` };
    }
    if (parsed.username.length > 0 || parsed.password.length > 0 || /^https?:[\\/]*[^\\/?#]*@/i.test(normalized)) {
      return { ok: false, message: `${flagName} must not include embedded credentials` };
    }
    return { ok: true, url: value };
  } catch {
    return { ok: false, message: `${flagName} must be an absolute http or https URL` };
  }
}

export function displaySender(value: string): string {
  return isE164(value) ? maskPhoneNumber(value) : "hidden";
}

export function senderConfirmationError(value: string): string {
  return `Live send needs --confirm-from with the full value of --from or the configured sender (${displaySender(value)}).`;
}

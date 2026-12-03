---
"@opencoredev/sms-sdk": minor
---

Add batch `sms.sendMany()`, Bandwidth MMS support, expanded CLI commands, and the zero-dependency `@opencoredev/sms-sdk/mcp` subpath.

- `sms.sendMany(inputs, { concurrency?, signal? })` sends batches with bounded concurrency (integer `1` to `100`, default `1`) and returns settled `{ ok, index, result | error }` items in exact input order so partial failures never discard accepted sends. Custom implementations of the `SmsClient` interface should add `sendMany`; `createSmsMcpServer` accepts the narrower `SmsMcpClient` (`Pick<SmsClient, "send" | "validate" | "getMessage" | "capabilities">`).
- `bandwidth()` now supports MMS via `mediaUrls` (mapped to Bandwidth's `media` array; `text` is omitted on media-only MMS).
- Expanded `sms-sdk` CLI with `providers`, `send` (dry-run by default; `--live` requires `--confirm-to` and `--confirm-from`), `lookup`, `webhooks verify` (supports `--body -` stdin), and `mcp` (dry-run by default unless `--allow-live-send`).
- New `@opencoredev/sms-sdk/mcp` subpath exporting `createSmsMcpServer`, `createStdioLineWriter`, `serveSmsMcpStdio`, and `createSmsMcpHttpHandler` (with `maxBatchConcurrency`) with zero runtime dependencies.
- `telnyx()` and `sinch()` now reject non-printable-ASCII or whitespace Bearer tokens with `ConfigurationError` at construction time, and Twilio webhook verification now handles `application/json; charset=...` parameters, signs body-free GET requests over the full URL without requiring `bodySHA256`, and fails non-GET JSON webhooks missing `bodySHA256` with `WebhookSignatureError` (`body_hash_mismatch`).

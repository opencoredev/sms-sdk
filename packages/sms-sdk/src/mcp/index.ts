/**
 * Zero-dependency Model Context Protocol (MCP) server and transports for
 * `@opencoredev/sms-sdk`.
 *
 * Exposes `sms_capabilities`, `sms_estimate_segments`, `sms_validate`,
 * `sms_get_message`, and dry-run-by-default `sms_send` over JSON-RPC 2.0,
 * stdio, or Streamable HTTP.
 *
 * @packageDocumentation
 */

export {
  createSmsMcpServer,
  isSupportedMcpProtocolVersion,
  JSON_RPC_ERROR_CODES,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  type JsonRpcId,
  type McpProtocolVersion,
  type SmsMcpClient,
  type SmsMcpRequestContext,
  type SmsMcpResponse,
  type SmsMcpServer,
  type SmsMcpServerOptions,
} from "./server.js";

export { serveSmsMcpStdio, type SmsMcpStdioOptions } from "./stdio.js";

export { createSmsMcpHttpHandler, type SmsMcpHttpOptions } from "./http.js";

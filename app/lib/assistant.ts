// The assistant integration (docs/assistant-integration.md): the MCP endpoint, its scopes, and the assistants that
// may connect. Claude, ChatGPT and Codex identify with a Client ID Metadata Document (CIMD) at a fixed URL.

export const MCP_PATH: string = "/mcp";

// `read` serves the read tools. `discussion:write` serves the tools that publish a reply or a suggestion.
// `polls:write` serves the tools that create and close a poll and put a poll or topic on stream. `overlay:write`
// serves the tools that show or hide a layer, select a layout, and restore the overlay. The consent page grants a
// write scope only when the streamer selects it. `offline_access` asks for a refresh token.
export const READ_SCOPE: string = "read";
export const DISCUSSION_WRITE_SCOPE: string = "discussion:write";
export const POLLS_WRITE_SCOPE: string = "polls:write";
export const OVERLAY_WRITE_SCOPE: string = "overlay:write";
export const WRITE_SCOPES: readonly string[] = [DISCUSSION_WRITE_SCOPE, POLLS_WRITE_SCOPE, OVERLAY_WRITE_SCOPE];
export const ASSISTANT_SCOPES: readonly string[] = [READ_SCOPE, ...WRITE_SCOPES, "offline_access"];

export type AssistantName = "Claude" | "ChatGPT" | "Codex";

const CLAUDE_CLIENT_IDS: ReadonlySet<string> = new Set([
  "https://claude.ai/oauth/mcp-oauth-client-metadata",
  "https://claude.ai/oauth/claude-code-client-metadata",
]);
// The stable document, or the one of a single connection when the server does not meet the RFC 9207 requirements.
// Codex has its documents under `codex/`, so that segment is not a connection of ChatGPT.
const CHATGPT_CLIENT_ID: RegExp =
  /^https:\/\/chatgpt\.com\/oauth\/(?:(?!codex\/)[A-Za-z0-9_-]{1,128}\/)?client\.json$/u;
// The stable document of the Codex CLI, with a loopback redirect. Codex uses it because the server returns `iss`
// (RFC 9207). Its document for one callback, `codex/<callback>/client.json`, is not accepted.
const CODEX_CLIENT_ID: string = "https://chatgpt.com/oauth/codex/client.json";

export function assistantName(clientId: string): AssistantName | null {
  if (CLAUDE_CLIENT_IDS.has(clientId)) return "Claude";
  if (clientId === CODEX_CLIENT_ID) return "Codex";
  if (CHATGPT_CLIENT_ID.test(clientId)) return "ChatGPT";
  return null;
}

export function isAssistantClientId(clientId: string): boolean {
  return assistantName(clientId) !== null;
}

// Discovery documents at the root (RFC 9728 and RFC 8414 with path insertion). The issuer is `${origin}/api/auth`.
export const RESOURCE_METADATA_PATHS: readonly string[] = [
  "/.well-known/oauth-protected-resource",
  `/.well-known/oauth-protected-resource${MCP_PATH}`,
];
export const SERVER_METADATA_PATHS: readonly string[] = [
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-authorization-server/api/auth",
];
// OAuth endpoints that the servers of the assistants call without a browser: no Origin, no cookies.
export const MACHINE_OAUTH_PATHS: readonly string[] = ["/api/auth/oauth2/token", "/api/auth/oauth2/revoke"];
// The test deployment admits these paths without its access cookie, so that the assistants can reach it. Each one
// needs a bearer token, an authorization code or nothing secret. Authorization and consent stay behind the cookie.
export const ASSISTANT_MACHINE_PATHS: ReadonlySet<string> = new Set([
  MCP_PATH,
  ...RESOURCE_METADATA_PATHS,
  ...SERVER_METADATA_PATHS,
  "/api/auth/.well-known/oauth-authorization-server",
  ...MACHINE_OAUTH_PATHS,
]);

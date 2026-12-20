import { z } from "zod";
import { assistantName, type AssistantName } from "../lib/assistant";
import type { AppEnv } from "../env";

// Grants of a streamer to Claude, ChatGPT and Codex (docs/assistant-integration.md). The OAuth provider stores the
// grant in `oauth_consent` and its tokens in `oauth_refresh_token` and `oauth_access_token`.

export interface AssistantGrant {
  clientId: string;
  assistant: AssistantName;
  scopes: string[];
  connectedAt: number;
}

const scopesSchema = z.array(z.string());

export async function listAssistantGrants(env: AppEnv, userId: string): Promise<AssistantGrant[]> {
  const { results } = await env.DB.prepare(
    "SELECT client_id, scopes, created_at FROM oauth_consent WHERE user_id=? ORDER BY created_at DESC, client_id",
  )
    .bind(userId)
    .all<{ client_id: string; scopes: string; created_at: number | null }>();
  return results.flatMap((row): AssistantGrant[] => {
    const assistant: AssistantName | null = assistantName(row.client_id);
    if (!assistant) return [];
    return [
      {
        clientId: row.client_id,
        assistant,
        scopes: scopesSchema.parse(JSON.parse(row.scopes)),
        connectedAt: row.created_at ?? 0,
      },
    ];
  });
}

/** What an assistant did for the account: the tool, and the topic, poll or comment that the call made or changed. */
export interface AssistantAction {
  clientId: string;
  tool: string;
  /** Null for a change of the overlay. */
  entryId: string | null;
  commentId: string | null;
  createdAt: string;
}

// Every write of the assistants of the account in rowid order, for the data export. One bounded page per query.
export async function listAssistantActions(env: AppEnv, userId: string, pageSize: number): Promise<AssistantAction[]> {
  const actions: AssistantAction[] = [];
  let cursor = 0;
  for (;;) {
    const { results } = await env.DB.prepare(
      `SELECT rowid AS row_cursor, client_id, tool, entry_id, comment_id, created_at FROM assistant_actions
        WHERE user_id=? AND rowid>? ORDER BY rowid LIMIT ?`,
    )
      .bind(userId, cursor, pageSize)
      .all<{
        row_cursor: number;
        client_id: string;
        tool: string;
        entry_id: string | null;
        comment_id: string | null;
        created_at: number;
      }>();
    for (const row of results)
      actions.push({
        clientId: row.client_id,
        tool: row.tool,
        entryId: row.entry_id,
        commentId: row.comment_id,
        createdAt: new Date(row.created_at).toISOString(),
      });
    const last = results.at(-1);
    if (!last || results.length < pageSize) return actions;
    cursor = last.row_cursor;
  }
}

// The grant, every token of the pair and the overlay restore of the pair go in one batch. The MCP endpoint checks the
// grant on each call, so access tokens that were issued before stop working at once. Returns false when the grant
// did not exist.
export async function revokeAssistant(env: AppEnv, userId: string, clientId: string): Promise<boolean> {
  const [consent] = await env.DB.batch([
    env.DB.prepare("DELETE FROM oauth_consent WHERE user_id=? AND client_id=? RETURNING id").bind(userId, clientId),
    env.DB.prepare("DELETE FROM oauth_access_token WHERE user_id=? AND client_id=?").bind(userId, clientId),
    env.DB.prepare("DELETE FROM oauth_refresh_token WHERE user_id=? AND client_id=?").bind(userId, clientId),
    env.DB.prepare("DELETE FROM assistant_overlay_restores WHERE user_id=? AND client_id=?").bind(userId, clientId),
  ]);
  return (consent?.results.length ?? 0) > 0;
}

import { waitUntil } from "cloudflare:workers";
import type { AppEnv } from "../env";
import type { ActivityPlatform } from "../lib/activity";
import {
  DEFAULT_CHAT_BOT,
  chatBotPatchSchema,
  chatBotSettingsSchema,
  patchedSettings,
  postGranted,
  type ChatBotSettings,
  type PostingState,
} from "../lib/chat-bot";
import { assertStreamerWritable } from "./access.server";
import { activityAvailable } from "./channel-tokens.server";
import { consumeMutationQuota, getOwnStreamer } from "./data.server";
import { HttpError } from "./http.server";
import { callIngest } from "./ingest-call.server";

/** The chatbot settings of a page (docs/chat-bot.md). The ChannelIngest object of the page acts on them. */

/** The saved settings, or the defaults without a row. A stored value that no longer parses reads as the defaults. */
export async function readChatBotSettings(db: D1Database, streamerId: string | undefined): Promise<ChatBotSettings> {
  if (streamerId === undefined) return DEFAULT_CHAT_BOT;
  const row = await db
    .prepare("SELECT settings FROM chat_bot_settings WHERE streamer_id=?")
    .bind(streamerId)
    .first<{ settings: string }>();
  if (!row) return DEFAULT_CHAT_BOT;
  let value: unknown;
  try {
    value = JSON.parse(row.settings);
  } catch {
    value = null;
  }
  const parsed = chatBotSettingsSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  // Only a fixed code: the stored text stays out of the log. Posting is off until the owner saves again.
  console.warn("chat_bot_settings_invalid");
  return DEFAULT_CHAT_BOT;
}

/**
 * `PATCH /api/chat-bot`: changes only the fields in the body, and tells the ingest object of the page. One statement
 * merges the change with the stored settings (SQLite `json_patch`, RFC 7396), so two tabs that change different
 * fields both keep their change. A stored value that no longer parses is replaced by the defaults with the change.
 */
export async function patchChatBotSettings(env: AppEnv, viewerId: string, value: unknown): Promise<ChatBotSettings> {
  const parsed = chatBotPatchSchema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid chatbot settings.");
  const patch: string = JSON.stringify(parsed.data);
  const streamer = await getOwnStreamer(env, viewerId);
  if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
  await assertStreamerWritable(env, streamer.id, viewerId);
  await consumeMutationQuota(env, viewerId);
  const now: number = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO chat_bot_settings (streamer_id, settings, updated_at) VALUES (?1, json_patch(?2, ?3), ?4)
      ON CONFLICT(streamer_id) DO UPDATE SET settings=json_patch(chat_bot_settings.settings, ?3),
        updated_at=excluded.updated_at
      RETURNING settings`,
  )
    .bind(streamer.id, JSON.stringify(DEFAULT_CHAT_BOT), patch, now)
    .first<{ settings: string }>();
  const merged = chatBotSettingsSchema.safeParse(row ? JSON.parse(row.settings) : null);
  let saved: ChatBotSettings;
  if (merged.success) saved = merged.data;
  else {
    // Only a fixed code: the stored text stays out of the log.
    console.warn("chat_bot_settings_invalid");
    saved = patchedSettings(DEFAULT_CHAT_BOT, parsed.data);
    await env.DB.prepare("UPDATE chat_bot_settings SET settings=?2, updated_at=?3 WHERE streamer_id=?1")
      .bind(streamer.id, JSON.stringify(saved), now)
      .run();
  }
  if (activityAvailable(env)) waitUntil(notifyChatBot(env, streamer.id));
  return saved;
}

/** Asks the ingest object of the page to read the settings again. A failure leaves its copy for at most a minute. */
async function notifyChatBot(env: AppEnv, streamerId: string): Promise<void> {
  try {
    const result = await callIngest(env, streamerId, "chat-bot-config");
    if (!result.ok) console.error("activity_notify_failed", { path: "chat-bot-config", status: result.status });
  } catch (error: unknown) {
    console.error("activity_notify_failed", {
      path: "chat-bot-config",
      cause: error instanceof TypeError ? "transport_error" : "unexpected_error",
    });
  }
}

/**
 * The posting state of one platform. `scopes` are the stored scopes of its connection, or null without one.
 * `paused` is true when YouTube posting stopped for the quota day.
 */
export function postingState(
  settings: ChatBotSettings,
  platform: ActivityPlatform,
  scopes: readonly string[] | null,
  paused: boolean,
): PostingState {
  if (!settings.platforms[platform]) return "off";
  if (scopes === null || !postGranted(platform, scopes)) return "reconnect";
  return paused ? "paused" : "ready";
}

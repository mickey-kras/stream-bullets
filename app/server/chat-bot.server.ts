import { waitUntil } from "cloudflare:workers";
import type { AppEnv } from "../env";
import type { ActivityPlatform } from "../lib/activity";
import {
  DEFAULT_CHAT_BOT,
  SETTINGS_TEXT_MAX,
  botPlatform,
  chatBotPatchSchema,
  chatBotSettingsSchema,
  mergePatch,
  moderationGranted,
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

/** The settings in a stored text, or null when the text no longer parses. */
function storedSettings(text: string): ChatBotSettings | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = chatBotSettingsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The saved settings, or the defaults without a row. A stored value that no longer parses reads as the defaults. */
export async function readChatBotSettings(db: D1Database, streamerId: string | undefined): Promise<ChatBotSettings> {
  if (streamerId === undefined) return DEFAULT_CHAT_BOT;
  const row = await db
    .prepare("SELECT settings FROM chat_bot_settings WHERE streamer_id=?")
    .bind(streamerId)
    .first<{ settings: string }>();
  if (!row) return DEFAULT_CHAT_BOT;
  const settings: ChatBotSettings | null = storedSettings(row.settings);
  if (settings) return settings;
  // Only a fixed code: the stored text stays out of the log. Posting is off until the owner saves again.
  console.warn("chat_bot_settings_invalid");
  return DEFAULT_CHAT_BOT;
}

/** Writes that another save overtook are tried again this many times. Then the owner gets a 409. */
const SAVE_TRIES = 3;

/**
 * `PATCH /api/chat-bot`: merges the change (a JSON merge patch) with the stored settings, checks the result, and
 * tells the ingest object of the page. Each try reads the stored text, merges, and writes only when the text is
 * still the one that it read. Thus two tabs that change different fields or items both keep their change, and a
 * merge that breaks a rule (too many commands, a name twice) changes nothing and gives 400. A stored value that no
 * longer parses counts as the defaults.
 */
export async function patchChatBotSettings(env: AppEnv, viewerId: string, value: unknown): Promise<ChatBotSettings> {
  const parsed = chatBotPatchSchema.safeParse(value);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues[0]?.message ?? "Invalid chatbot settings.");
  const streamer = await getOwnStreamer(env, viewerId);
  if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
  await assertStreamerWritable(env, streamer.id, viewerId);
  await consumeMutationQuota(env, viewerId);
  for (let attempt = 0; attempt < SAVE_TRIES; attempt += 1) {
    const row = await env.DB.prepare("SELECT settings FROM chat_bot_settings WHERE streamer_id=?")
      .bind(streamer.id)
      .first<{ settings: string }>();
    const current: ChatBotSettings = (row && storedSettings(row.settings)) ?? DEFAULT_CHAT_BOT;
    const merged = chatBotSettingsSchema.safeParse(mergePatch(current, parsed.data));
    if (!merged.success) throw new HttpError(400, merged.error.issues[0]?.message ?? "Invalid chatbot settings.");
    const now: number = Date.now();
    stampTimerStarts(current, merged.data, now);
    const text: string = JSON.stringify(merged.data);
    if (text.length > SETTINGS_TEXT_MAX) throw new HttpError(400, "The chatbot settings are too long.");
    const write = row
      ? env.DB.prepare(
          "UPDATE chat_bot_settings SET settings=?2, updated_at=?3 WHERE streamer_id=?1 AND settings=?4",
        ).bind(streamer.id, text, now, row.settings)
      : env.DB.prepare(
          "INSERT INTO chat_bot_settings (streamer_id, settings, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(streamer_id) DO NOTHING",
        ).bind(streamer.id, text, now);
    if ((await write.run()).meta.changes > 0) {
      if (activityAvailable(env)) waitUntil(notifyChatBot(env, streamer.id));
      return merged.data;
    }
  }
  throw new HttpError(409, "The chatbot settings changed at the same time. Try again.");
}

/**
 * Sets when each timer started: now for a new timer and for a timer that the owner turned on, else the time before.
 * The ingest object counts no post from before it, so a timer that starts waits one full interval.
 */
function stampTimerStarts(before: ChatBotSettings, after: ChatBotSettings, now: number): void {
  for (const [id, timer] of Object.entries(after.timers)) {
    const old: ChatBotSettings["timers"][string] | undefined = before.timers[id];
    timer.startedAt = !old || (!old.enabled && timer.enabled) ? now : old.startedAt;
  }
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
  if (!botPlatform(platform) || !settings.platforms[platform]) return "off";
  if (scopes === null || !postGranted(platform, scopes)) return "reconnect";
  return paused ? "paused" : "ready";
}

/** The moderation state of one platform, as `postingState`. `paused`: YouTube writes stopped for the quota day. */
export function moderationState(
  settings: ChatBotSettings,
  platform: ActivityPlatform,
  scopes: readonly string[] | null,
  paused: boolean,
): PostingState {
  if (!botPlatform(platform) || !settings.moderation[platform]) return "off";
  if (scopes === null || !moderationGranted(platform, scopes)) return "reconnect";
  return paused ? "paused" : "ready";
}

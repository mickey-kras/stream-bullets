import { z } from "zod";
import type { AppEnv } from "../env";
import {
  MODERATION_RESULTS,
  type ChatModeration,
  type ChatRelease,
  type ModerationResult,
} from "../lib/chat-moderation";
import type { Streamer } from "../types";
import { assertStreamerWritable } from "./access.server";
import type { AiCategory } from "../lib/chat-ai-check";
import type { ChatFilter } from "../lib/chat-filters";
import { banMarkStatement, releaseViolation } from "./chat-ai-check.server";
import { recordAudit, type AuditEntry } from "./audit.server";
import { activityAvailable } from "./channel-tokens.server";
import { consumeMutationQuota } from "./data.server";
import { HttpError } from "./http.server";
import { callIngest } from "./ingest-call.server";

/**
 * Moderation in Live chat (docs/chat-bot.md#moderation). The owner's session in Streamer tools or the dock key sends
 * it; the ingest object of the page makes the call to the platform. The audit row names the platform, the action,
 * the length of a timeout and where it came from. It never has the message text, the viewer, or a token.
 */

/**
 * Where a moderation came from: Streamer tools (the owner's session), the OBS dock (the dock key), an automatic
 * filter of the chatbot (docs/chat-bot.md#automatic-filters), or the AI check (docs/chat-bot.md#ai-check).
 */
export type ModerationSource = "tools" | "dock" | "filter" | "ai";

/** What the audit row of an automatic timeout of the AI check also has: the category and the step on the ladder. */
export interface AiAuditDetail {
  category: AiCategory;
  /** The violations of the viewer in the current stream before this one. */
  prior: number;
}

/** The audit action of each moderation. */
const AUDIT_ACTIONS: Readonly<Record<ChatModeration["action"], string>> = {
  delete: "chat_delete",
  timeout: "chat_timeout",
  ban: "chat_ban",
};
export const CHAT_AUDIT_ACTIONS: readonly string[] = Object.values(AUDIT_ACTIONS);

/** The answer for each result that did nothing. The code tells the browser which text to show. */
const REFUSALS: Readonly<Record<Exclude<ModerationResult, "done">, { status: number; message: string }>> = {
  off: { status: 409, message: "Moderation is off for this platform. Turn it on in the Channels section." },
  reconnect: { status: 409, message: "Reconnect the channel to allow moderation." },
  paused: { status: 409, message: "YouTube moderation stopped for today. It starts again after the daily reset." },
  rate: { status: 429, message: "The platform asked to wait. Try again in a minute." },
  own: { status: 400, message: "You cannot moderate your own messages." },
  no_chat: { status: 409, message: "The YouTube stream has no live chat now." },
  refused: { status: 409, message: "The platform refused this action, for example for a message of a moderator." },
  gone: { status: 404, message: "The platform no longer has this message." },
  unavailable: { status: 503, message: "Moderation is not available now." },
  failed: { status: 502, message: "The platform did not answer. Try again." },
};

const answerSchema = z.object({ result: z.enum(MODERATION_RESULTS) });

/** Sends one moderation to the ingest object of the page. Throws an HttpError for each result that did nothing. */
export async function moderateLiveChat(
  env: AppEnv,
  streamer: Streamer,
  moderation: ChatModeration,
  source: ModerationSource,
): Promise<void> {
  if (!activityAvailable(env)) throw new HttpError(503, REFUSALS.unavailable.message, "moderation_unavailable");
  await assertStreamerWritable(env, streamer.id, streamer.ownerId);
  // Each moderation is a write of the owner, from either source.
  await consumeMutationQuota(env, streamer.ownerId);
  const response: Response = await callIngest(env, streamer.id, "chat-moderate", {
    init: { method: "POST", body: JSON.stringify(moderation) },
  });
  const answer = answerSchema.safeParse(response.ok ? await response.json().catch((): null => null) : null);
  if (!answer.success) {
    console.error("chat_moderation_ingest_failed", { status: response.status });
    throw new HttpError(502, REFUSALS.failed.message, "moderation_failed");
  }
  const { result } = answer.data;
  if (result !== "done") {
    const refusal = REFUSALS[result];
    throw new HttpError(refusal.status, refusal.message, `moderation_${result}`);
  }
  await recordAudit(env, chatAuditEntry(streamer.id, streamer.ownerId, moderation, source, null));
  // A ban of the owner takes the viewer off the naughty list (docs/chat-bot.md#naughty-list).
  if (moderation.action === "ban")
    await banMarkStatement(env.DB, streamer.id, moderation.platform, moderation.userId, Date.now()).run();
}

const releaseAnswerSchema = z.object({ result: z.enum(["done", "gone"]) });

/**
 * The owner releases a message that the AI check flagged ("Not a problem", docs/chat-bot.md#ai-check). The ingest object
 * takes the flag off, so the overlays can show the message, and the violation record no longer counts. A message that
 * the object no longer keeps (older than the snapshot, or deleted) stays off the overlay; its record is released too.
 */
export async function releaseLiveChat(env: AppEnv, streamer: Streamer, release: ChatRelease): Promise<void> {
  if (!activityAvailable(env)) throw new HttpError(503, REFUSALS.unavailable.message, "moderation_unavailable");
  await assertStreamerWritable(env, streamer.id, streamer.ownerId);
  await consumeMutationQuota(env, streamer.ownerId);
  const response: Response = await callIngest(env, streamer.id, "chat-release", {
    init: { method: "POST", body: JSON.stringify(release) },
  });
  const answer = releaseAnswerSchema.safeParse(response.ok ? await response.json().catch((): null => null) : null);
  if (!answer.success) {
    console.error("chat_release_ingest_failed", { status: response.status });
    throw new HttpError(502, REFUSALS.failed.message, "moderation_failed");
  }
  await releaseViolation(env.DB, streamer.id, release.platform, release.messageId);
}

/**
 * The audit row of a moderation that the platform took: the owner acts on the page, as the streamer's account. The
 * metadata has the platform, the source, the filter of an automatic action, the category and the step of an AI
 * timeout, and the length of a timeout. It never has the viewer.
 */
export function chatAuditEntry(
  streamerId: string,
  ownerId: string,
  moderation: ChatModeration,
  source: ModerationSource,
  filter: ChatFilter | null,
  ai: AiAuditDetail | null = null,
): AuditEntry {
  return {
    targetKind: "streamer",
    targetId: streamerId,
    streamerId,
    action: AUDIT_ACTIONS[moderation.action],
    actorId: ownerId,
    metadata: {
      platform: moderation.platform,
      source,
      ...(filter === null ? {} : { filter }),
      ...(ai === null ? {} : { category: ai.category, level: ai.prior + 1 }),
      ...(moderation.action === "timeout" ? { durationSec: moderation.durationSec } : {}),
    },
  };
}

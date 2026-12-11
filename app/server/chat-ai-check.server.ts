import { z } from "zod";
import { CHANNEL_PLATFORMS } from "../../db/enums";
import type { AppEnv } from "../env";
import type { ActivityPlatform } from "../lib/activity";
import {
  AI_CATEGORIES,
  AI_CHECK_MODEL,
  AI_DECISIONS,
  AI_TEXT_MAX,
  NAUGHTY_ROWS_MAX,
  flaggedCategory,
  naughtyList,
  windowStart,
  type AiCategory,
  type AiFlag,
  type AiCheckSettings,
  type AiDecision,
  type NaughtyChatter,
  type ReportViolation,
  type ViolationRecord,
} from "../lib/chat-ai-check";

/**
 * The AI check of live chat on the server (docs/chat-bot.md#ai-check): the call of the model, and the violation records
 * in D1. A record has the platform user ID, the display name, the category, the decision and the time. It never has
 * the message text. The logs have a fixed code and the name of an error, never a message or a user ID.
 */

/** What the model said about one message: a flag, nothing (null), or no usable answer (fail open). */
export type AiVerdict = AiFlag | null | "failed";

/**
 * Asks the model about one message. It waits at most `timeoutMs`. A failure, a timeout or an answer that does not
 * parse is "failed": the caller shows the message (fail open) and logs it.
 */
export async function classifyChat(
  ai: Ai | undefined,
  text: string,
  settings: AiCheckSettings,
  timeoutMs: number,
): Promise<AiVerdict> {
  if (!ai) return "failed";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve): void => {
    timer = setTimeout((): void => resolve("timeout"), timeoutMs);
  });
  try {
    const run: Promise<unknown> = ai.run(AI_CHECK_MODEL, {
      messages: [{ role: "user", content: text.slice(0, AI_TEXT_MAX) }],
      max_tokens: 16,
      temperature: 0,
    } as never);
    const answer: unknown = await Promise.race([run, timeout]);
    if (answer === "timeout") {
      console.warn("chat_ai_check_failed", { cause: "timeout" });
      return "failed";
    }
    const response: unknown =
      typeof answer === "object" && answer !== null ? (answer as { response?: unknown }).response : null;
    const verdict: AiVerdict = flaggedCategory(response, settings);
    if (verdict === "failed") console.warn("chat_ai_check_failed", { cause: "answer" });
    return verdict;
  } catch (error: unknown) {
    console.warn("chat_ai_check_failed", { cause: error instanceof Error ? error.name : "unknown" });
    return "failed";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The violations of a viewer on the page from `since` (the start of the current stream, `ladderStart`) that came
 * before the record `current`, without the ones that the owner released. The order is the time of the message, then
 * the order of the insert: a later message that the model answered first never counts for an earlier one. Only these
 * set the length of the next automatic timeout: the 90 days of the naughty list never do.
 */
export async function priorViolations(
  db: D1Database,
  streamerId: string,
  platform: ActivityPlatform,
  userId: string,
  since: number,
  current: { id: string; createdAt: number },
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT count(*) AS n FROM chat_violations
        WHERE streamer_id=?1 AND platform=?2 AND platform_user_id=?3 AND decision IN ('hidden', 'timeout')
          AND created_at >= ?4 AND id <> ?5
          AND (created_at < ?6 OR (created_at = ?6 AND rowid < (SELECT rowid FROM chat_violations WHERE id = ?5)))`,
    )
    .bind(streamerId, platform, userId, since, current.id, current.createdAt)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** One new violation record. */
export interface NewViolation {
  streamerId: string;
  platform: ActivityPlatform;
  userId: string;
  displayName: string;
  messageId: string;
  category: AiCategory;
  decision: "hidden" | "timeout";
  durationSec: number | null;
  /** The time of the message, not the time of the answer: a ban after the message comes after its record. */
  createdAt: number;
}

export async function recordViolation(db: D1Database, violation: NewViolation): Promise<string> {
  const id: string = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO chat_violations
        (id, streamer_id, platform, platform_user_id, display_name, message_id, category, decision, duration_sec, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      violation.streamerId,
      violation.platform,
      violation.userId,
      violation.displayName.slice(0, 100),
      violation.messageId,
      violation.category,
      violation.decision,
      violation.durationSec,
      violation.createdAt,
    )
    .run();
  return id;
}

/** True while the record is still `hidden`: the owner did not release it, and no action changed it. */
export async function stillHidden(db: D1Database, id: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT decision FROM chat_violations WHERE id=?")
    .bind(id)
    .first<{ decision: string }>();
  return row?.decision === "hidden";
}

/**
 * The automatic timeout of a hidden record went out. A record that the owner released in the meantime stays
 * `released`: the release wins.
 */
export async function markTimedOut(db: D1Database, id: string, durationSec: number): Promise<void> {
  await db
    .prepare("UPDATE chat_violations SET decision='timeout', duration_sec=? WHERE id=? AND decision='hidden'")
    .bind(durationSec, id)
    .run();
}

/**
 * The mark of a permanent ban of a viewer: the viewer leaves the naughty list. It is written only for a viewer with a
 * violation after the last mark, so a ban of another viewer, or the platform's copy of a ban, writes nothing.
 */
export function banMarkStatement(
  db: D1Database,
  streamerId: string,
  platform: ActivityPlatform,
  userId: string,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO chat_violations (id, streamer_id, platform, platform_user_id, display_name, decision, created_at)
        SELECT ?1, ?2, ?3, ?4, v.display_name, 'banned', ?5 FROM chat_violations v
         WHERE v.streamer_id=?2 AND v.platform=?3 AND v.platform_user_id=?4 AND v.decision IN ('hidden', 'timeout')
           AND v.created_at > coalesce((SELECT max(created_at) FROM chat_violations
             WHERE streamer_id=?2 AND platform=?3 AND platform_user_id=?4 AND decision='banned'), -1)
         ORDER BY v.created_at DESC LIMIT 1`,
    )
    .bind(crypto.randomUUID(), streamerId, platform, userId, now);
}

/**
 * The owner released a flagged message ("Not a problem"): its record no longer counts, for the naughty list and for
 * the next automatic timeout. A timeout that the platform took stays on the platform.
 */
export async function releaseViolation(
  db: D1Database,
  streamerId: string,
  platform: ActivityPlatform,
  messageId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE chat_violations SET decision='released'
        WHERE streamer_id=? AND platform=? AND message_id=? AND decision IN ('hidden', 'timeout')`,
    )
    .bind(streamerId, platform, messageId)
    .run();
}

const recordRow = z.object({
  platform: z.enum(CHANNEL_PLATFORMS),
  platform_user_id: z.string(),
  display_name: z.string(),
  category: z.enum(AI_CATEGORIES).nullable(),
  decision: z.enum(AI_DECISIONS),
  duration_sec: z.number().int().nullable(),
  created_at: z.number().int(),
});

function record(row: z.infer<typeof recordRow>): ViolationRecord {
  return {
    platform: row.platform,
    userId: row.platform_user_id,
    displayName: row.display_name,
    category: row.category,
    decision: row.decision,
    createdAt: row.created_at,
  };
}

/** The naughty list of a page (Streamer tools → Reports). */
export async function readNaughtyList(env: AppEnv, streamerId: string, now: number): Promise<NaughtyChatter[]> {
  const { results } = await env.DB.prepare(
    `SELECT platform, platform_user_id, display_name, category, decision, duration_sec, created_at FROM chat_violations
      WHERE streamer_id=? AND created_at >= ? ORDER BY created_at DESC LIMIT ?`,
  )
    .bind(streamerId, windowStart(now), NAUGHTY_ROWS_MAX)
    .all();
  return naughtyList(z.array(recordRow).parse(results).map(record), now);
}

/** The most violations that one stream report lists. */
export const REPORT_VIOLATIONS_MAX = 500;

/** The violations of a page from `from` to before `to`, the oldest first: the part "Violations this stream". */
export function reportViolationsStatement(
  db: D1Database,
  streamerId: string,
  from: number,
  to: number,
): D1PreparedStatement {
  return db
    .prepare(
      `SELECT platform, platform_user_id, display_name, category, decision, duration_sec, created_at FROM chat_violations
        WHERE streamer_id=? AND created_at >= ? AND created_at < ? AND decision <> 'banned'
        ORDER BY created_at LIMIT ?`,
    )
    .bind(streamerId, from, to, REPORT_VIOLATIONS_MAX);
}

export function reportViolations(results: readonly unknown[]): ReportViolation[] {
  return z
    .array(recordRow)
    .parse(results)
    .flatMap((row): ReportViolation[] => {
      const decision: AiDecision = row.decision;
      if (row.category === null || decision === "banned") return [];
      return [
        {
          platform: row.platform,
          userId: row.platform_user_id,
          name: row.display_name,
          category: row.category,
          decision,
          durationSec: row.duration_sec,
          createdAt: row.created_at,
        },
      ];
    });
}

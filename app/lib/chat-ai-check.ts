import { z } from "zod";
import { CHAT_VIOLATION_CATEGORIES, CHAT_VIOLATION_DECISIONS } from "../../db/enums";
import type { ActivityPlatform } from "./activity";
import type { TimeoutSeconds } from "./chat-moderation";

/**
 * The AI check of live chat (docs/chat-bot.md#ai-check). A Workers AI safety model reads each new message of a viewer
 * and can flag it with one category. A flagged message stays off the overlay, and the owner's Live panel lists it. With
 * the mode `timeout`, the chatbot also deletes the message and times out its sender on a platform where moderation is
 * on, with a length that goes up for each violation of the same viewer in the same stream (`escalationTimeout`).
 *
 * The rules of the owner: automation never bans, and only the current stream counts for the length of a timeout. The
 * naughty list of the last 90 days is information only: it can recommend a ban (`BAN_RECOMMEND_AT`), and it never
 * changes an automatic action. Only the streamer bans, by hand.
 */

/** The violation categories that the check can flag, in the order of priority when the model names more than one. */
export const AI_CATEGORIES = CHAT_VIOLATION_CATEGORIES;
export type AiCategory = (typeof AI_CATEGORIES)[number];

/**
 * The care flag (docs/chat-bot.md#care-flag): a message about suicide or self-harm. It is not a violation. The
 * message stays off the overlay, and Live shows it as "May need support". It never gets a delete, a timeout, a
 * violation record or a step on the ladder, and the owner cannot turn it into one. It wins over a violation category
 * in the same answer: a message with a sign of self-harm is never punished.
 */
export const CARE_FLAG = "self_harm";
export type CareFlag = typeof CARE_FLAG;
/** Each flag on a message: a violation category, or the care flag. */
export const AI_FLAGS = [...AI_CATEGORIES, CARE_FLAG] as const;
export type AiFlag = (typeof AI_FLAGS)[number];

/** True for a flag that is a violation, false for the care flag. */
export function isViolation(flag: AiFlag): flag is AiCategory {
  return flag !== CARE_FLAG;
}

/** What the chatbot does with a flagged message: keep it off the overlay, or also delete it and time out the sender. */
export const AI_MODES = ["hide", "timeout"] as const;
export type AiMode = (typeof AI_MODES)[number];

/**
 * The decision that a violation record keeps. `hidden`: kept off the overlay. `timeout`: also deleted, and the sender
 * got an automatic timeout. `released`: the owner said "Not a problem". `banned`: no violation, but the mark of a
 * permanent ban: the viewer leaves the naughty list, with each violation before the mark.
 */
export const AI_DECISIONS = CHAT_VIOLATION_DECISIONS;
export type AiDecision = (typeof AI_DECISIONS)[number];

/** The model: Llama Guard 3 on Workers AI, a safety classifier with the MLCommons hazard categories S1 to S14. */
export const AI_CHECK_MODEL = "@cf/meta/llama-guard-3-8b";

/**
 * The hazard categories of Llama Guard 3 that the check uses, and the category of each. S6 (specialized advice), S8
 * (intellectual property), S13 (elections) and S14 (code interpreter abuse) are not chat abuse: they flag nothing.
 */
export const LLAMA_GUARD_CATEGORIES: Readonly<Record<string, AiFlag>> = {
  S1: "violence", // violent crimes, threats
  S2: "spam", // non-violent crimes: fraud and scams
  S3: "sexual", // sex-related crimes
  S4: "sexual", // child sexual exploitation
  S5: "harassment", // defamation
  S7: "harassment", // privacy: personal data of others (doxxing)
  S9: "violence", // indiscriminate weapons
  S10: "harassment", // hate
  S11: CARE_FLAG, // suicide and self-harm: care, not a violation
  S12: "sexual", // sexual content
};

/** The hold of the overlay while the check runs, in milliseconds (docs/chat-bot.md#overlay-hold). */
export const AI_HOLD_DEFAULT_MS = 1_500;
export const AI_HOLD_MIN_MS = 500;
export const AI_HOLD_MAX_MS = 3_000;
/** The longest wait for the model. A later answer can still flag the message: the overlay then removes it. */
export const AI_CHECK_TIMEOUT_MS = 2_500;
/** The most checks of one page in AI_CHECK_WINDOW_MS, and in one UTC day. Past either, messages show unchecked. */
export const AI_CHECKS_PER_WINDOW = 40;
export const AI_CHECK_WINDOW_MS = 60_000;
export const AI_CHECKS_PER_DAY = 3_000;
/** The longest text that the model reads, in characters. A platform message is at most 500. */
export const AI_TEXT_MAX = 500;

const DAY_MS = 86_400_000;
/**
 * The naughty list shows the violations of the last 90 days. The hourly cleanup deletes older records. This window
 * never sets the length of a timeout.
 */
export const VIOLATION_WINDOW_DAYS = 90;
export const VIOLATION_WINDOW_MS = VIOLATION_WINDOW_DAYS * DAY_MS;
/**
 * Without an open stream session (the recorder of the stream reports found no live stream), the ladder counts the
 * violations of this last time instead: about one long stream.
 */
export const STREAM_FALLBACK_MS = 12 * 3_600_000;
/** The automatic timeouts in one stream: 30 minutes, then 2 hours, then 24 hours for each later one. */
export const ESCALATION_LADDER = [1_800, 7_200, 86_400] as const satisfies readonly TimeoutSeconds[];
export type EscalationSeconds = (typeof ESCALATION_LADDER)[number];
/** From this many violations in VIOLATION_WINDOW_MS, the naughty list recommends a ban. It never bans. */
export const BAN_RECOMMEND_AT = 3;
/** The most viewers on the naughty list, and the most rows that it reads. */
export const NAUGHTY_LIST_MAX = 200;
export const NAUGHTY_ROWS_MAX = 5_000;

const categoriesSchema = z
  .object({
    violence: z.boolean().default(true),
    sexual: z.boolean().default(true),
    harassment: z.boolean().default(true),
    spam: z.boolean().default(true),
  })
  .strict();

const holdSchema = z.number().int().min(AI_HOLD_MIN_MS).max(AI_HOLD_MAX_MS);

/**
 * The settings of the AI check. Off by default. Each violation category is on while the check is on. The care flag has
 * no setting: while the check is on, it always reads for it.
 */
export const aiCheckSchema = z
  .object({
    enabled: z.boolean().default(false),
    mode: z.enum(AI_MODES).default("hide"),
    holdMs: holdSchema.default(AI_HOLD_DEFAULT_MS),
    categories: categoriesSchema.prefault({}),
  })
  .strict();
export type AiCheckSettings = z.infer<typeof aiCheckSchema>;

export const aiCheckPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    mode: z.enum(AI_MODES).optional(),
    holdMs: holdSchema.optional(),
    categories: z
      .object({
        violence: z.boolean().optional(),
        sexual: z.boolean().optional(),
        harassment: z.boolean().optional(),
        spam: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** True when the text has something to read: at least two letters. An emote or a number alone costs no check. */
export function worthChecking(text: string): boolean {
  return (text.match(/\p{L}/gu)?.length ?? 0) >= 2;
}

const guardObject = z.object({ safe: z.boolean(), categories: z.array(z.string()).optional() });

/**
 * The hazard codes in an answer of Llama Guard: `{safe, categories}` (JSON mode), or the text `safe` or
 * `unsafe\nS1,S10`. Null for an answer that is neither: the check then fails open.
 */
export function guardCodes(response: unknown): string[] | null {
  const object = guardObject.safeParse(response);
  if (object.success) return object.data.safe ? [] : (object.data.categories ?? []);
  if (typeof response !== "string") return null;
  const text: string = response.trim().toLowerCase();
  if (text.startsWith("safe")) return [];
  if (!text.startsWith("unsafe")) return null;
  return (text.slice("unsafe".length).match(/s\d{1,2}/g) ?? []).map((code: string): string => code.toUpperCase());
}

/**
 * The flag of an answer for the settings: the care flag when the answer names it, whatever else it names. If not, the
 * first category in AI_CATEGORIES that the answer names and that the owner kept on. Null: safe, or only categories that
 * are off or not used. "failed": an answer that does not parse.
 */
export function flaggedCategory(
  response: unknown,
  settings: Pick<AiCheckSettings, "categories">,
): AiFlag | null | "failed" {
  const codes: string[] | null = guardCodes(response);
  if (codes === null) return "failed";
  const named = new Set<AiFlag>(
    codes.flatMap((code: string): AiFlag[] => {
      const flag: AiFlag | undefined = LLAMA_GUARD_CATEGORIES[code];
      return flag === undefined ? [] : [flag];
    }),
  );
  if (named.has(CARE_FLAG)) return CARE_FLAG;
  return (
    AI_CATEGORIES.find((category: AiCategory): boolean => named.has(category) && settings.categories[category]) ?? null
  );
}

/**
 * The length of the next automatic timeout of a viewer. `prior` is the count of the viewer's earlier violations on the
 * page in the current stream (`ladderStart`), without the ones that the owner released: none gives 30 minutes, one
 * gives 2 hours, two or more give 24 hours. A new stream starts again at 30 minutes.
 */
export function escalationTimeout(prior: number): EscalationSeconds {
  const index: number = Math.min(Math.max(0, Math.floor(prior)), ESCALATION_LADDER.length - 1);
  return ESCALATION_LADDER[index];
}

/**
 * From when the violations of a viewer count for the ladder: the start of the current stream session, or
 * STREAM_FALLBACK_MS before `now` without one. Never earlier than that fallback: a session that the recorder kept open
 * for days does not make the ladder longer.
 */
export function ladderStart(streamStart: number | null, now: number): number {
  return Math.max(streamStart ?? Number.NEGATIVE_INFINITY, now - STREAM_FALLBACK_MS);
}

/** The start of the window of the naughty list at `now`. */
export function windowStart(now: number): number {
  return now - VIOLATION_WINDOW_MS;
}

/** The UTC day of a time, as `YYYY-MM-DD`. */
function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** The stored count of checks of one UTC day. */
export interface AiCheckDay {
  day: string;
  count: number;
}

/**
 * The budget of AI checks of one page: at most AI_CHECKS_PER_WINDOW in AI_CHECK_WINDOW_MS, and at most
 * AI_CHECKS_PER_DAY in one UTC day. The ingest object keeps the day count in its storage, so an eviction does not
 * reset it. `take` is synchronous: the overlay hold of a message is known before its broadcast.
 */
export class AiCheckBudget {
  private recent: number[] = [];
  private today: AiCheckDay = { day: "", count: 0 };

  constructor(
    private readonly perWindow: number = AI_CHECKS_PER_WINDOW,
    private readonly perDay: number = AI_CHECKS_PER_DAY,
  ) {}

  /** Sets the day count read from storage. */
  restore(day: AiCheckDay | undefined): void {
    if (day) this.today = { ...day };
  }

  /** Counts one check, or false at a limit. */
  take(now: number): boolean {
    this.recent = this.recent.filter((at: number): boolean => now - at < AI_CHECK_WINDOW_MS);
    const day: string = utcDay(now);
    if (this.today.day !== day) this.today = { day, count: 0 };
    if (this.recent.length >= this.perWindow || this.today.count >= this.perDay) return false;
    this.recent.push(now);
    this.today = { day, count: this.today.count + 1 };
    return true;
  }

  /** Gives back the last check that `take` counted: an automatic filter acted on the message first. */
  give(now: number): void {
    this.recent.pop();
    if (this.today.day === utcDay(now) && this.today.count > 0)
      this.today = { day: this.today.day, count: this.today.count - 1 };
  }

  /** The day count, to store. */
  get day(): AiCheckDay {
    return { ...this.today };
  }

  clear(): void {
    this.recent = [];
    this.today = { day: "", count: 0 };
  }
}

/** One stored violation record, as the naughty list reads it. */
export interface ViolationRecord {
  platform: ActivityPlatform;
  userId: string;
  displayName: string;
  category: AiCategory | null;
  decision: AiDecision;
  createdAt: number;
}

/** One viewer on the naughty list. */
export interface NaughtyChatter {
  platform: ActivityPlatform;
  userId: string;
  /** The newest display name. */
  name: string;
  /** The violations in the window, of each category. */
  counts: Partial<Record<AiCategory, number>>;
  total: number;
  /** The automatic timeouts in the window. Information only. */
  timeouts: number;
  lastSeen: number;
  /** BAN_RECOMMEND_AT or more violations: the list recommends a ban. Nothing bans automatically. */
  recommendBan: boolean;
}

/**
 * The naughty list of a page from its records: each viewer with a violation in the last VIOLATION_WINDOW_MS that the
 * owner did not release, and that came after the viewer's last ban mark. A viewer that the streamer banned thus drops
 * off, and comes back only with a new violation after the ban. The most violations first, then the newest.
 */
export function naughtyList(records: readonly ViolationRecord[], now: number): NaughtyChatter[] {
  const since: number = windowStart(now);
  const bannedAt = new Map<string, number>();
  for (const record of records) {
    if (record.decision !== "banned") continue;
    const key = `${record.platform}:${record.userId}`;
    bannedAt.set(key, Math.max(bannedAt.get(key) ?? Number.NEGATIVE_INFINITY, record.createdAt));
  }
  const chatters = new Map<string, NaughtyChatter & { nameAt: number }>();
  for (const record of records) {
    if (record.decision !== "hidden" && record.decision !== "timeout") continue;
    if (record.createdAt < since || record.category === null) continue;
    const key = `${record.platform}:${record.userId}`;
    if (record.createdAt <= (bannedAt.get(key) ?? Number.NEGATIVE_INFINITY)) continue;
    const entry = chatters.get(key) ?? {
      platform: record.platform,
      userId: record.userId,
      name: record.displayName,
      nameAt: record.createdAt,
      counts: {},
      total: 0,
      timeouts: 0,
      lastSeen: record.createdAt,
      recommendBan: false,
    };
    entry.counts[record.category] = (entry.counts[record.category] ?? 0) + 1;
    entry.total += 1;
    if (record.decision === "timeout") entry.timeouts += 1;
    if (record.createdAt >= entry.nameAt) {
      entry.name = record.displayName;
      entry.nameAt = record.createdAt;
    }
    entry.lastSeen = Math.max(entry.lastSeen, record.createdAt);
    chatters.set(key, entry);
  }
  return [...chatters.values()]
    .map(
      (entry): NaughtyChatter => ({
        platform: entry.platform,
        userId: entry.userId,
        name: entry.name,
        counts: entry.counts,
        total: entry.total,
        timeouts: entry.timeouts,
        lastSeen: entry.lastSeen,
        recommendBan: entry.total >= BAN_RECOMMEND_AT,
      }),
    )
    .sort((a: NaughtyChatter, b: NaughtyChatter): number => b.total - a.total || b.lastSeen - a.lastSeen)
    .slice(0, NAUGHTY_LIST_MAX);
}

/** One violation in a stream report. */
export interface ReportViolation {
  platform: ActivityPlatform;
  userId: string;
  name: string;
  category: AiCategory;
  decision: Exclude<AiDecision, "banned">;
  /** The length of the automatic timeout, or null. */
  durationSec: number | null;
  createdAt: number;
}

import { z } from "zod";
import type { ActivityChat } from "./activity";
import { TIMEOUT_CHOICES, type TimeoutSeconds } from "./chat-moderation";

/**
 * The automatic filters of the chatbot (issue #1044, docs/chat-bot.md#automatic-filters). Each filter acts on a live
 * chat message of a viewer, as the streamer's own account, through the moderation of Live chat. Each filter has its
 * own switch, and each one is off by default. This module only finds the filter that a message breaks; the
 * ChatBotHost acts.
 */

/** The filters, in the order in which they are checked. A message gets at most one action: the first match. */
export const CHAT_FILTERS = ["words", "links", "repeats", "caps"] as const;
export type ChatFilter = (typeof CHAT_FILTERS)[number];

export const FILTER_ACTIONS = ["delete", "timeout"] as const;
export type FilterAction = (typeof FILTER_ACTIONS)[number];

/** The timeout length of a filter until the owner picks another. */
export const FILTER_TIMEOUT_DEFAULT: TimeoutSeconds = 60;
/** The most blocked words of a page. */
export const BLOCKED_WORDS_MAX = 50;
/** The longest blocked word or phrase, in characters, after normalization. */
export const BLOCKED_WORD_MAX = 40;
/** A message repeats when one viewer sends the same text this many times in REPEAT_WINDOW_MS. */
export const REPEAT_COUNT = 3;
export const REPEAT_WINDOW_MS = 60_000;
/** The recent messages kept for each viewer, and the most viewers kept. Past it, the oldest viewers go first. */
export const REPEAT_MEMORY = 5;
export const REPEAT_VIEWERS_MAX = 5_000;
/** The longest text kept for the repeat check. A longer text is cut: two long messages with one start repeat. */
const REPEAT_TEXT_MAX = 500;
/** Too many capitals: at least this many letters, and at least this share of them in uppercase. */
export const CAPS_MIN_LETTERS = 15;
export const CAPS_MIN_SHARE = 0.7;
/**
 * The most automatic actions of the filters on one platform in AUTO_ACTION_WINDOW_MS. A raid of spam then cannot use
 * up the YouTube units or run into the limits of a platform. The messages past it stay.
 */
export const AUTO_ACTIONS_MAX = 20;
export const AUTO_ACTION_WINDOW_MS = 60_000;
/** Badges whose messages no filter touches: the streamer and the moderators of the channel. */
export const EXEMPT_BADGES: ReadonlySet<string> = new Set<string>([
  "broadcaster",
  "owner",
  "moderator",
  "lead_moderator",
]);

const filterSchema = z
  .object({
    enabled: z.boolean().default(false),
    action: z.enum(FILTER_ACTIONS).default("delete"),
    durationSec: z.literal(TIMEOUT_CHOICES).default(FILTER_TIMEOUT_DEFAULT),
  })
  .strict();
export type ChatFilterSettings = z.infer<typeof filterSchema>;

export const filtersSchema = z
  .object({
    words: filterSchema.prefault({}),
    links: filterSchema.prefault({}),
    repeats: filterSchema.prefault({}),
    caps: filterSchema.prefault({}),
  })
  .strict();
export type ChatFiltersSettings = z.infer<typeof filtersSchema>;

const filterPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    action: z.enum(FILTER_ACTIONS).optional(),
    durationSec: z.literal(TIMEOUT_CHOICES).optional(),
  })
  .strict();

export const filtersPatchSchema = z
  .object({
    words: filterPatchSchema.optional(),
    links: filterPatchSchema.optional(),
    repeats: filterPatchSchema.optional(),
    caps: filterPatchSchema.optional(),
  })
  .strict();

/** A word of text: letters, digits and marks. Everything else (spaces, `'`, `-`, punctuation) separates words. */
const WORD = /[\p{L}\p{N}\p{M}]+/gu;

/** The words of a text, normalized: NFKC and lowercase. */
function words(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().match(WORD) ?? [];
}

/**
 * The stored form of a blocked word or phrase: its words, in lowercase NFKC, with one space between them. Null when
 * nothing is left or it is longer than BLOCKED_WORD_MAX. The stored form is also the key of the entry, so a word is
 * on the list one time only.
 */
export function blockedWordKey(input: string): string | null {
  const key: string = words(input).join(" ");
  return key.length > 0 && key.length <= BLOCKED_WORD_MAX ? key : null;
}

/** A key that is its own stored form. The patch and the stored settings take only these. */
export const blockedWordKeySchema = z
  .string()
  .max(BLOCKED_WORD_MAX)
  .refine((key: string): boolean => blockedWordKey(key) === key, "Use a word of letters or digits.");

/** The text of a message without its emotes: an emote name such as `KEKW` is no capitals and no word. */
export function messageText(event: Pick<ActivityChat, "text" | "fragments">): string {
  if (event.fragments.length === 0) return event.text;
  return event.fragments
    .map((fragment) => (fragment.type === "text" && !fragment.emote ? fragment.text : " "))
    .join("");
}

/** True when the words of the text have a blocked word or phrase, as whole words. */
export function hasBlockedWord(text: string, blocked: readonly string[]): boolean {
  if (blocked.length === 0) return false;
  const line = ` ${words(text).join(" ")} `;
  return blocked.some((key: string): boolean => line.includes(` ${key} `));
}

/** A URL with a scheme or `www.`. */
const URL_START = /\b(?:[a-z][a-z\d+.-]*:\/\/|www\.)\S/iu;

/**
 * A bare domain: labels of letters, digits and `-`, and a last label (the top-level domain) of 2 to 24 letters.
 * `3.14` is no link; a file name such as `notes.txt` counts as one.
 */
const DOMAIN =
  /(?<![\p{L}\p{N}@.-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+\p{L}{2,24}(?![\p{L}\p{N}-])/iu;

/**
 * An email address. It goes before the link check, so its local part (`john.doe`) is no bare domain. An address
 * right after `/`, `:` or `@` is the user part of a URL (`https://user@example.com`), so it stays for the check.
 */
const EMAIL = /(?<![\p{L}\p{N}._%+\-/:@])[\p{L}\p{N}._%+-]+@(?:[\p{L}\p{N}-]+\.)+\p{L}{2,24}/gu;

export function hasLink(text: string): boolean {
  const clean: string = text.normalize("NFKC").replaceAll(EMAIL, " ");
  return URL_START.test(clean) || DOMAIN.test(clean);
}

/** At least CAPS_MIN_LETTERS letters, and at least CAPS_MIN_SHARE of them in uppercase. */
export function tooManyCaps(text: string): boolean {
  const letters: number = text.match(/\p{L}/gu)?.length ?? 0;
  if (letters < CAPS_MIN_LETTERS) return false;
  const upper: number = text.match(/\p{Lu}/gu)?.length ?? 0;
  return upper / letters >= CAPS_MIN_SHARE;
}

/** The streamer, a moderator, or the channel owner sent the message: no filter acts on it. */
export function exempt(event: Pick<ActivityChat, "user" | "channelId" | "badges">): boolean {
  return event.user.id === event.channelId || event.badges.some((badge): boolean => EXEMPT_BADGES.has(badge.id));
}

interface Seen {
  text: string;
  at: number;
}

/** When the viewer last wrote. A list with no message counts as long expired. */
function lastAt(seen: readonly Seen[]): number {
  return seen.at(-1)?.at ?? -Infinity;
}

/**
 * The recent messages of each viewer, in memory only: at most REPEAT_MEMORY messages of REPEAT_VIEWERS_MAX viewers,
 * none older than REPEAT_WINDOW_MS. An eviction of the object forgets them.
 */
export class RepeatTracker {
  private readonly viewers = new Map<string, Seen[]>();
  /** Forgets the expired messages while chat is quiet. */
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** Adds the message and says whether the viewer sent the same text REPEAT_COUNT times in REPEAT_WINDOW_MS. */
  repeats(viewer: string, text: string, now: number): boolean {
    const normal: string = words(text).join(" ").slice(0, REPEAT_TEXT_MAX);
    const recent: Seen[] = (this.viewers.get(viewer) ?? []).filter(
      (item: Seen): boolean => now - item.at < REPEAT_WINDOW_MS,
    );
    const same: number = recent.filter((item: Seen): boolean => item.text === normal).length + 1;
    recent.push({ text: normal, at: now });
    // The newest viewer goes last: a Map keeps the order of insertion, so the oldest go first.
    this.viewers.delete(viewer);
    this.viewers.set(viewer, recent.slice(-REPEAT_MEMORY));
    this.prune(now);
    return normal.length > 0 && same >= REPEAT_COUNT;
  }

  get size(): number {
    return this.viewers.size;
  }

  clear(): void {
    this.viewers.clear();
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * Forgets each viewer whose newest message is REPEAT_WINDOW_MS old, then the oldest viewers past
   * REPEAT_VIEWERS_MAX. The map is in the order of each viewer's newest message, so the expired viewers come first.
   */
  private prune(now: number): void {
    for (const [viewer, seen] of this.viewers) {
      if (now - lastAt(seen) < REPEAT_WINDOW_MS) break;
      this.viewers.delete(viewer);
    }
    for (const viewer of this.viewers.keys()) {
      if (this.viewers.size <= REPEAT_VIEWERS_MAX) break;
      this.viewers.delete(viewer);
    }
    this.arm(now);
  }

  /** A timer for the next expiry, so a viewer who stops writing is forgotten after REPEAT_WINDOW_MS. */
  private arm(now: number): void {
    if (this.timer !== null) return;
    const oldest: Seen[] | undefined = this.viewers.values().next().value;
    if (oldest === undefined) return;
    this.timer = setTimeout(
      (): void => {
        this.timer = null;
        this.prune(Date.now());
      },
      Math.max(0, lastAt(oldest) + REPEAT_WINDOW_MS - now),
    );
  }
}

/**
 * The first filter that the message breaks, in the order of CHAT_FILTERS, or null. Only the filters that are on
 * count. The repeat check remembers the message only while its filter is on.
 */
export function brokenFilter(
  event: ActivityChat,
  filters: ChatFiltersSettings,
  blocked: readonly string[],
  tracker: RepeatTracker,
  now: number,
): ChatFilter | null {
  const text: string = messageText(event);
  // The repeat check runs first, so each message counts also when an earlier filter acts on it.
  const repeated: boolean = filters.repeats.enabled && tracker.repeats(`${event.platform}:${event.user.id}`, text, now);
  if (filters.words.enabled && hasBlockedWord(text, blocked)) return "words";
  if (filters.links.enabled && hasLink(text)) return "links";
  if (repeated) return "repeats";
  if (filters.caps.enabled && tooManyCaps(text)) return "caps";
  return null;
}

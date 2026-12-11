import { z } from "zod";
import type { ActivityPlatform } from "./activity";
import { aiCheckPatchSchema, aiCheckSchema } from "./chat-ai-check";
import { BLOCKED_WORDS_MAX, blockedWordKeySchema, filtersPatchSchema, filtersSchema } from "./chat-filters";
import { COMMAND_ALIASES, COMMANDS } from "./playground/crowd";

/**
 * The chatbot of a page (issue #1044, docs/chat-bot.md). It posts in chat as the streamer's own account, and only
 * on a platform where the owner turns posting on. Each part has its own switch. A later part adds fields with
 * defaults, so a stored value of an earlier version stays valid. Moderation in Live chat (`moderation`) is such a
 * part: it acts as the streamer's account too, and only on a platform where the owner turns it on. The automatic
 * filters (`filters`, `blockedWords`) use the same moderation, so they act only where moderation is on. The AI check
 * (`aiCheck`) keeps flagged messages off the overlay; its automatic timeout also acts only where moderation is on.
 */

/** The commands that the chatbot answers without setup. */
export const CHAT_BOT_COMMANDS = ["topic", "poll", "schedule"] as const;
export type ChatBotCommand = (typeof CHAT_BOT_COMMANDS)[number];

/** The wait before a command answers again on the same platform, in seconds. */
export const COMMAND_COOLDOWN_DEFAULT_SEC = 30;
export const COMMAND_COOLDOWN_MIN_SEC = 5;
export const COMMAND_COOLDOWN_MAX_SEC = 600;
/** One viewer gets one answer to one command in this time. */
export const VIEWER_COOLDOWN_MS = 60_000;
/** The longest reply, in graphemes. All three platforms take it: Twitch and Kick take 500, YouTube does not say. */
export const REPLY_MAX = 200;
/** The most custom commands and timers of a page. */
export const CUSTOM_MAX = 20;
export const TIMER_MAX = 5;
/** The interval of a timer, in minutes. */
export const TIMER_INTERVAL_MIN = 5;
export const TIMER_INTERVAL_MAX = 240;
export const TIMER_INTERVAL_DEFAULT = 15;
/** A timer posts on a platform only after this many chat messages of viewers there since its last post. */
export const TIMER_MESSAGES_MIN = 10;
/**
 * The longest stored settings text. 20 commands and 5 timers at their longest, with each `"` or `\` of a text
 * escaped, the filters, 50 blocked words of 40 characters and the AI check take about 15,750 characters (docs/chat-bot.md#storage).
 * A blocked word has only letters, digits, marks and spaces, so JSON escapes none of it. The table checks the same
 * limit.
 */
export const SETTINGS_TEXT_MAX = 16_000;

/**
 * The scopes that posting needs. The server asks for them only when the owner turns posting on for the platform.
 * YouTube has no scope for posting only: `youtube.force-ssl` also lets the app manage the channel, so the server
 * uses it only to post.
 */
export const POST_SCOPES: Readonly<Record<ActivityPlatform, readonly string[]>> = {
  twitch: ["user:write:chat"],
  youtube: ["https://www.googleapis.com/auth/youtube.force-ssl"],
  kick: ["chat:write"],
  instagram: [],
};

/**
 * The scopes that moderation in Live chat needs: delete a message, and time out or ban its sender. The server asks for
 * them only when the owner turns moderation on for the platform. On YouTube it is the same scope as for posting.
 */
export const MODERATION_SCOPES: Readonly<Record<ActivityPlatform, readonly string[]>> = {
  twitch: ["moderator:manage:chat_messages", "moderator:manage:banned_users"],
  youtube: ["https://www.googleapis.com/auth/youtube.force-ssl"],
  kick: ["moderation:chat_message:manage", "moderation:ban"],
  instagram: [],
};

/** The platforms of the chatbot. Instagram has no API to post in or moderate a live chat: the chatbot is off there. */
export type ChatBotPlatform = Exclude<ActivityPlatform, "instagram">;

export function botPlatform(platform: ActivityPlatform): platform is ChatBotPlatform {
  return platform !== "instagram";
}

/**
 * The posting state of a platform, as GET /api/channels gives it. `off`: posting is off. `ready`: on, and the
 * authorization allows it. `reconnect`: on, but the authorization does not allow it (no connection, an old
 * authorization, or the platform refused a post). `paused`: YouTube posting stopped for the quota day, so chat
 * reading keeps the rest of the quota. The moderation state of a platform has the same values: `paused` is YouTube
 * at the same daily limit.
 */
export const POSTING_STATES = ["off", "ready", "reconnect", "paused"] as const;
export type PostingState = (typeof POSTING_STATES)[number];

const cooldownSchema = z.number().int().min(COMMAND_COOLDOWN_MIN_SEC).max(COMMAND_COOLDOWN_MAX_SEC);

const builtinSchema = z
  .object({ enabled: z.boolean().default(true), cooldownSec: cooldownSchema.default(COMMAND_COOLDOWN_DEFAULT_SEC) })
  .strict();

const platformsSchema = z
  .object({ twitch: z.boolean().default(false), youtube: z.boolean().default(false), kick: z.boolean().default(false) })
  .strict();

const builtinsSchema = z
  .object({
    topic: builtinSchema.prefault({}),
    poll: builtinSchema.prefault({}),
    schedule: builtinSchema.prefault({}),
  })
  .strict();

/** The id of a custom command or a timer: the browser makes it. A letter first, so the order of the items stays. */
export const ITEM_ID = /^[a-z][a-z0-9]{0,15}$/;
const itemIdSchema = z.string().regex(ITEM_ID);

/** The name of a custom command: what follows `!`, in lowercase. */
export const COMMAND_NAME = /^[\p{L}\p{N}_-]{1,32}$/u;
const nameSchema = z
  .string()
  .regex(COMMAND_NAME, "A command name has 1 to 32 letters, digits, `_` or `-`.")
  .refine((name: string): boolean => name === name.toLowerCase(), "A command name is in lowercase.");

/** What is wrong with a text for chat (the reply of a command or the message of a timer), or null. */
export type ChatTextProblem = "empty" | "line" | "command" | "long";

/**
 * A text that the owner writes for chat: one line, no control characters, and no start with `!`, `！` or `/`, so
 * the bot runs neither its own commands nor a platform command.
 */
export function chatTextProblem(text: string): ChatTextProblem | null {
  if (text.trim().length === 0) return "empty";
  if (/\p{Cc}/u.test(text)) return "line";
  if (/^[\s\p{Cf}]*[!！/]/u.test(text)) return "command";
  return text.length > REPLY_MAX ? "long" : null;
}

const CHAT_TEXT_MESSAGES: Readonly<Record<ChatTextProblem, string>> = {
  empty: "Write a text.",
  line: "Use one line of text.",
  command: "A text cannot start with !, ！ or /.",
  long: `Use at most ${REPLY_MAX} characters.`,
};

const chatTextSchema = z.string().superRefine((text: string, context): void => {
  const problem: ChatTextProblem | null = chatTextProblem(text);
  if (problem !== null) context.addIssue({ code: "custom", message: CHAT_TEXT_MESSAGES[problem] });
});

const customSchema = z
  .object({
    name: nameSchema,
    reply: chatTextSchema,
    enabled: z.boolean().default(true),
    cooldownSec: cooldownSchema.default(COMMAND_COOLDOWN_DEFAULT_SEC),
  })
  .strict();
export type ChatBotCustom = z.infer<typeof customSchema>;

const timerSchema = z
  .object({
    message: chatTextSchema,
    intervalMin: z.number().int().min(TIMER_INTERVAL_MIN).max(TIMER_INTERVAL_MAX).default(TIMER_INTERVAL_DEFAULT),
    enabled: z.boolean().default(true),
    /**
     * When the timer was made or last turned on, in server time. Only the server sets it: a patch cannot. A mark of a
     * post from before it does not count, so a timer that the owner turns off and on waits one full interval.
     */
    startedAt: z.number().int().nonnegative().default(0),
  })
  .strict();
export type ChatBotTimer = z.infer<typeof timerSchema>;

/** The names that a custom command cannot have: the built-in commands and the commands of the playground. */
export const RESERVED_NAMES: ReadonlySet<string> = new Set<string>([
  ...CHAT_BOT_COMMANDS,
  ...COMMANDS,
  ...Object.keys(COMMAND_ALIASES),
]);

/** What is wrong with a name for a custom command, or null. `id` is the command that gets the name. */
export function commandNameProblem(
  name: string,
  settings: ChatBotSettings,
  id: string | null,
): "invalid" | "reserved" | "twice" | null {
  if (!COMMAND_NAME.test(name) || name !== name.toLowerCase()) return "invalid";
  if (RESERVED_NAMES.has(name)) return "reserved";
  const other = Object.entries(settings.custom).some(([key, item]): boolean => key !== id && item.name === name);
  return other ? "twice" : null;
}

/** The settings of the chatbot. A missing field takes its default: posting off, each command on, 30 seconds. */
export const chatBotSettingsSchema = z
  .object({
    v: z.literal(1).default(1),
    /** Posting on for each platform. Off by default. */
    platforms: platformsSchema.prefault({}),
    builtins: builtinsSchema.prefault({}),
    /** The custom commands, under their ids. An object, not a list: a change of one item leaves the others. */
    custom: z.record(itemIdSchema, customSchema).prefault({}),
    timers: z.record(itemIdSchema, timerSchema).prefault({}),
    /** Timers also post on YouTube. Off by default: each post uses part of the daily YouTube limit. */
    timersOnYoutube: z.boolean().default(false),
    /** Moderation in Live chat on for each platform: delete, time out and ban. Off by default. */
    moderation: platformsSchema.prefault({}),
    /** The automatic filters (chat-filters.ts). Each one is off by default. */
    filters: filtersSchema.prefault({}),
    /** The blocked words and phrases, each under its own stored form, so a merge patch adds or removes one. */
    blockedWords: z.record(blockedWordKeySchema, z.literal(true)).prefault({}),
    /** The AI check of live chat (chat-ai-check.ts). Off by default. */
    aiCheck: aiCheckSchema.prefault({}),
  })
  .strict()
  .superRefine((settings, context): void => {
    const custom: ChatBotCustom[] = Object.values(settings.custom);
    if (custom.length > CUSTOM_MAX)
      context.addIssue({ code: "custom", message: `Use at most ${CUSTOM_MAX} commands.`, path: ["custom"] });
    if (Object.keys(settings.timers).length > TIMER_MAX)
      context.addIssue({ code: "custom", message: `Use at most ${TIMER_MAX} timers.`, path: ["timers"] });
    if (Object.keys(settings.blockedWords).length > BLOCKED_WORDS_MAX)
      context.addIssue({
        code: "custom",
        message: `Use at most ${BLOCKED_WORDS_MAX} blocked words.`,
        path: ["blockedWords"],
      });
    const names = new Set<string>();
    for (const item of custom) {
      if (RESERVED_NAMES.has(item.name))
        context.addIssue({ code: "custom", message: `!${item.name} is a command already.`, path: ["custom"] });
      else if (names.has(item.name))
        context.addIssue({ code: "custom", message: `Two commands are named !${item.name}.`, path: ["custom"] });
      names.add(item.name);
    }
  });
export type ChatBotSettings = z.infer<typeof chatBotSettingsSchema>;

export const DEFAULT_CHAT_BOT: ChatBotSettings = chatBotSettingsSchema.parse({});

const builtinPatchSchema = z
  .object({ enabled: z.boolean().optional(), cooldownSec: cooldownSchema.optional() })
  .strict();

const customPatchSchema = z
  .object({
    name: nameSchema.optional(),
    reply: chatTextSchema.optional(),
    enabled: z.boolean().optional(),
    cooldownSec: cooldownSchema.optional(),
  })
  .strict();

const timerPatchSchema = z
  .object({
    message: chatTextSchema.optional(),
    intervalMin: z.number().int().min(TIMER_INTERVAL_MIN).max(TIMER_INTERVAL_MAX).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

/**
 * A change of the settings, as `PATCH /api/chat-bot` takes it (a JSON merge patch, RFC 7396): only the fields that
 * change. An item under a new id is a new command or timer, and `null` removes an item. The server merges the
 * change with the stored settings that it reads at that time, so a second tab with older settings cannot turn back
 * a field or an item that it did not change.
 */
export const chatBotPatchSchema = z
  .object({
    platforms: z
      .object({ twitch: z.boolean().optional(), youtube: z.boolean().optional(), kick: z.boolean().optional() })
      .strict()
      .optional(),
    builtins: z
      .object({
        topic: builtinPatchSchema.optional(),
        poll: builtinPatchSchema.optional(),
        schedule: builtinPatchSchema.optional(),
      })
      .strict()
      .optional(),
    custom: z.record(itemIdSchema, customPatchSchema.nullable()).optional(),
    timers: z.record(itemIdSchema, timerPatchSchema.nullable()).optional(),
    timersOnYoutube: z.boolean().optional(),
    moderation: z
      .object({ twitch: z.boolean().optional(), youtube: z.boolean().optional(), kick: z.boolean().optional() })
      .strict()
      .optional(),
    filters: filtersPatchSchema.optional(),
    /** `true` adds a blocked word under its stored form (`blockedWordKey`), and `null` removes it. */
    blockedWords: z.record(blockedWordKeySchema, z.literal(true).nullable()).optional(),
    aiCheck: aiCheckPatchSchema.optional(),
  })
  .strict();
export type ChatBotPatch = z.infer<typeof chatBotPatchSchema>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A JSON merge patch (RFC 7396): each member of `patch` replaces the member of `target`, objects merge, and `null`
 * removes the member. The keys come from a patch that `chatBotPatchSchema` checked. A key `__proto__` would set the
 * prototype of the result, so the merge leaves it out also here.
 */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isRecord(patch)) return patch;
  const result: Record<string, unknown> = isRecord(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (key === "__proto__") continue;
    if (value === null) delete result[key];
    else result[key] = mergePatch(result[key], value);
  }
  return result;
}

/** The settings with a change merged in, or null when the result breaks a rule (the server then answers 400). */
export function patchedSettings(settings: ChatBotSettings, patch: ChatBotPatch): ChatBotSettings | null {
  const merged = chatBotSettingsSchema.safeParse(mergePatch(settings, patch));
  return merged.success ? merged.data : null;
}

/** Whether the scopes of an authorization allow posting on the platform. */
export function postGranted(platform: ActivityPlatform, scopes: readonly string[]): boolean {
  return POST_SCOPES[platform].every((scope: string): boolean => scopes.includes(scope));
}

/** Whether the scopes of an authorization allow moderation in Live chat on the platform. */
export function moderationGranted(platform: ActivityPlatform, scopes: readonly string[]): boolean {
  return MODERATION_SCOPES[platform].every((scope: string): boolean => scopes.includes(scope));
}

/** The command name of a chat message (lowercase, without `!`), or null when the message is no command. */
export function commandName(text: string): string | null {
  const match = /^[\s\p{Cf}]*[!！]([\p{L}\p{N}_-]{1,32})(?:\s|$)/u.exec(text);
  return match ? match[1].toLowerCase() : null;
}

/** The built-in command of a name, or null. */
export function builtinCommand(name: string | null): ChatBotCommand | null {
  return CHAT_BOT_COMMANDS.find((command: ChatBotCommand): boolean => command === name) ?? null;
}

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

/**
 * A reply that the platforms take and that runs no command: at most REPLY_MAX graphemes, one line, and never a
 * start with `!`, `！` or `/`. Thus the bot cannot run its own commands or a command of the platform.
 */
export function safeReply(text: string): string {
  const trimmed: string = text.replaceAll(/[\r\n\t]+/g, " ").trim();
  const line: string = /^\p{Cf}*[!！/]/u.test(trimmed) ? `» ${trimmed}` : trimmed;
  const parts: string[] = graphemes(line);
  return parts.length > REPLY_MAX ? `${parts.slice(0, REPLY_MAX - 1).join("")}…` : line;
}

function graphemes(text: string): string[] {
  return [...segmenter.segment(text)].map((part) => part.segment);
}

/**
 * A safe reply with a title in it. When the reply is too long, the title gets shorter, so the rest of the reply
 * (the link) stays whole.
 */
export function fitReply(build: (title: string) => string, title: string): string {
  const line: string[] = graphemes(title.replaceAll(/[\r\n\t]+/g, " ").trim());
  const room: number = REPLY_MAX - graphemes(safeReply(build(""))).length;
  let short: string = line.join("");
  if (line.length > room) short = room > 1 ? `${line.slice(0, room - 1).join("")}…` : "";
  return safeReply(build(short));
}

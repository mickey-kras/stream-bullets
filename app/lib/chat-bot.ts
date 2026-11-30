import { z } from "zod";
import type { ActivityPlatform } from "./activity";

/**
 * The chatbot of a page (issue #1044, docs/chat-bot.md). It posts in chat as the streamer's own account, and only
 * on a platform where the owner turns posting on. Each part has its own switch. Later parts (custom commands,
 * timers, moderation) add fields with defaults, so a stored value of this version stays valid.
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

/**
 * The scopes that posting needs. The server asks for them only when the owner turns posting on for the platform.
 * YouTube has no scope for posting only: `youtube.force-ssl` also lets the app manage the channel, so the server
 * uses it only to post.
 */
export const POST_SCOPES: Readonly<Record<ActivityPlatform, readonly string[]>> = {
  twitch: ["user:write:chat"],
  youtube: ["https://www.googleapis.com/auth/youtube.force-ssl"],
  kick: ["chat:write"],
};

/**
 * The posting state of a platform, as GET /api/channels gives it. `off`: posting is off. `ready`: on, and the
 * authorization allows it. `reconnect`: on, but the authorization does not allow it (no connection, an old
 * authorization, or the platform refused a post). `paused`: YouTube posting stopped for the quota day, so chat
 * reading keeps the rest of the quota.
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

/** The settings of the chatbot. A missing field takes its default: posting off, each command on, 30 seconds. */
export const chatBotSettingsSchema = z
  .object({
    v: z.literal(1).default(1),
    /** Posting on for each platform. Off by default. */
    platforms: platformsSchema.prefault({}),
    builtins: builtinsSchema.prefault({}),
  })
  .strict();
export type ChatBotSettings = z.infer<typeof chatBotSettingsSchema>;

export const DEFAULT_CHAT_BOT: ChatBotSettings = chatBotSettingsSchema.parse({});

const builtinPatchSchema = z
  .object({ enabled: z.boolean().optional(), cooldownSec: cooldownSchema.optional() })
  .strict();

/**
 * A change of the settings, as `PATCH /api/chat-bot` takes it: only the fields that change. The server merges it
 * with the stored settings in one statement, so a second tab with older settings cannot turn back a field that it
 * did not change.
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
  })
  .strict();
export type ChatBotPatch = z.infer<typeof chatBotPatchSchema>;

/** The settings with a change applied, as the server merges them. */
export function patchedSettings(settings: ChatBotSettings, patch: ChatBotPatch): ChatBotSettings {
  return {
    ...settings,
    platforms: { ...settings.platforms, ...patch.platforms },
    builtins: {
      topic: { ...settings.builtins.topic, ...patch.builtins?.topic },
      poll: { ...settings.builtins.poll, ...patch.builtins?.poll },
      schedule: { ...settings.builtins.schedule, ...patch.builtins?.schedule },
    },
  };
}

/** Whether the scopes of an authorization allow posting on the platform. */
export function postGranted(platform: ActivityPlatform, scopes: readonly string[]): boolean {
  return POST_SCOPES[platform].every((scope: string): boolean => scopes.includes(scope));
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

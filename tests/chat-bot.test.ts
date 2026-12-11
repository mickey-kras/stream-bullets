import { BLOCKED_WORDS_MAX, BLOCKED_WORD_MAX, CHAT_FILTERS } from "../app/lib/chat-filters";
import { describe, expect, it } from "vitest";
import {
  CUSTOM_MAX,
  DEFAULT_CHAT_BOT,
  POST_SCOPES,
  REPLY_MAX,
  SETTINGS_TEXT_MAX,
  TIMER_INTERVAL_MAX,
  TIMER_MAX,
  builtinCommand,
  chatBotPatchSchema,
  chatBotSettingsSchema,
  chatTextProblem,
  commandName,
  commandNameProblem,
  fitReply,
  mergePatch,
  patchedSettings,
  postGranted,
  safeReply,
} from "../app/lib/chat-bot";
import { startsIn } from "../app/server/chat-bot-answers.server";

/** The settings, the scopes, and the replies of the chatbot (docs/chat-bot.md). */

const graphemes = (text: string): number =>
  [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)].length;

describe("chatBotSettingsSchema", (): void => {
  it("reads nothing as posting off on each platform and each command on with a 30-second wait", (): void => {
    expect(DEFAULT_CHAT_BOT).toEqual({
      v: 1,
      platforms: { twitch: false, youtube: false, kick: false },
      builtins: {
        topic: { enabled: true, cooldownSec: 30 },
        poll: { enabled: true, cooldownSec: 30 },
        schedule: { enabled: true, cooldownSec: 30 },
      },
      custom: {},
      timers: {},
      timersOnYoutube: false,
      moderation: { twitch: false, youtube: false, kick: false },
      filters: {
        words: { enabled: false, action: "delete", durationSec: 60 },
        links: { enabled: false, action: "delete", durationSec: 60 },
        repeats: { enabled: false, action: "delete", durationSec: 60 },
        caps: { enabled: false, action: "delete", durationSec: 60 },
      },
      blockedWords: {},
      aiCheck: {
        enabled: false,
        mode: "hide",
        holdMs: 1_500,
        categories: { violence: true, sexual: true, harassment: true, self_harm: true, spam: true },
      },
    });
    expect(chatBotSettingsSchema.parse({ platforms: { kick: true } }).platforms).toEqual({
      twitch: false,
      youtube: false,
      kick: true,
    });
  });

  it("refuses a wait outside 5 to 600 seconds, a fraction, an unknown field, and another version", (): void => {
    for (const cooldownSec of [4, 601, 10.5])
      expect(chatBotSettingsSchema.safeParse({ builtins: { poll: { cooldownSec } } }).success).toBe(false);
    for (const cooldownSec of [5, 600])
      expect(chatBotSettingsSchema.safeParse({ builtins: { poll: { cooldownSec } } }).success).toBe(true);
    expect(chatBotSettingsSchema.safeParse({ extra: true }).success).toBe(false);
    expect(chatBotSettingsSchema.safeParse({ platforms: { tiktok: true } }).success).toBe(false);
    expect(chatBotSettingsSchema.safeParse({ v: 2 }).success).toBe(false);
  });
});

describe("postGranted", (): void => {
  it("needs the posting scope of the platform, and no other platform's scope counts", (): void => {
    expect(postGranted("twitch", ["user:read:chat", "user:write:chat"])).toBe(true);
    expect(postGranted("twitch", ["user:read:chat", "user:bot", "channel:bot"])).toBe(false);
    expect(postGranted("youtube", ["https://www.googleapis.com/auth/youtube.readonly"])).toBe(false);
    expect(postGranted("youtube", [...POST_SCOPES.youtube])).toBe(true);
    expect(postGranted("kick", ["chat:write"])).toBe(true);
    expect(postGranted("kick", ["user:write:chat"])).toBe(false);
  });
});

describe("commands", (): void => {
  it("reads the name of a command at the start of a message, in any case, and nothing else", (): void => {
    expect(commandName("!topic")).toBe("topic");
    expect(commandName("  !POLL please")).toBe("poll");
    expect(commandName("！schedule")).toBe("schedule");
    expect(commandName("​!topic")).toBe("topic");
    expect(commandName("what is the !topic")).toBeNull();
    expect(commandName("!topic!")).toBeNull();
    expect(commandName("!")).toBeNull();
    expect(builtinCommand(commandName("!Topic"))).toBe("topic");
    expect(builtinCommand(commandName("!build"))).toBeNull();
    expect(builtinCommand(null)).toBeNull();
  });
});

describe("safeReply", (): void => {
  it("never starts with a command, so the bot runs no command of its own or of the platform", (): void => {
    for (const text of ["!topic", "/ban someone", "！poll", "​!topic", "  !schedule"]) {
      const reply: string = safeReply(text);
      expect(commandName(reply)).toBeNull();
      expect(reply).not.toMatch(/^[\s\p{Cf}]*[!！/]/u);
    }
  });

  it("makes one line and clips at the limit in graphemes, with an ellipsis", (): void => {
    expect(safeReply("a\nb\r\nc\td")).toBe("a b c d");
    const long: string = safeReply("👍🏽".repeat(REPLY_MAX + 10));
    expect(graphemes(long)).toBe(REPLY_MAX);
    expect(long.endsWith("…")).toBe(true);
    expect(safeReply("x".repeat(REPLY_MAX))).toBe("x".repeat(REPLY_MAX));
  });
});

describe("fitReply", (): void => {
  it("shortens the title and keeps the link whole", (): void => {
    const link = "https://stream.example.test/@host?view=polls&entry=p1";
    const reply: string = fitReply((title: string): string => `Poll: ${title} Vote here: ${link}`, "t".repeat(500));
    expect(graphemes(reply)).toBe(REPLY_MAX);
    expect(reply.endsWith(link)).toBe(true);
    expect(reply).toContain("…");
    expect(fitReply((title: string): string => `Topic: ${title}`, "Short\nname")).toBe("Topic: Short name");
  });

  it("keeps a title that starts with a command out of the start of the reply", (): void => {
    expect(fitReply((title: string): string => title, "!ban everyone")).toBe("» !ban everyone");
  });
});

describe("startsIn", (): void => {
  it("says when a stream starts in minutes, hours, or days", (): void => {
    const now = 1_800_000_000_000;
    expect(startsIn(now + 25 * 60_000, now)).toBe("in 25 minutes");
    expect(startsIn(now + 3 * 3_600_000, now)).toBe("in 3 hours");
    expect(startsIn(now + 3 * 86_400_000, now)).toBe("in 3 days");
    expect(startsIn(now + 10_000, now)).toBe("this minute");
  });
});

/** Custom commands as the settings keep them: `count` items under the ids c0, c1, .... */
function customs(count: number, reply = "Hi there"): Record<string, { name: string; reply: string }> {
  return Object.fromEntries(
    Array.from({ length: count }, (_, index: number) => [`c${index}`, { name: `cmd${index}`, reply }]),
  );
}

describe("custom commands and timers in the settings", (): void => {
  it("takes up to 20 commands and 5 timers, and refuses more", (): void => {
    const timers = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index: number) => [`t${index}`, { message: "Follow us" }]));
    expect(chatBotSettingsSchema.safeParse({ custom: customs(CUSTOM_MAX), timers: timers(TIMER_MAX) }).success).toBe(
      true,
    );
    expect(chatBotSettingsSchema.safeParse({ custom: customs(CUSTOM_MAX + 1) }).success).toBe(false);
    expect(chatBotSettingsSchema.safeParse({ timers: timers(TIMER_MAX + 1) }).success).toBe(false);
    const parsed = chatBotSettingsSchema.parse({ custom: customs(1), timers: timers(1) });
    expect(parsed.custom.c0).toEqual({ name: "cmd0", reply: "Hi there", enabled: true, cooldownSec: 30 });
    expect(parsed.timers.t0).toEqual({ message: "Follow us", intervalMin: 15, enabled: true, startedAt: 0 });
    expect(parsed.timersOnYoutube).toBe(false);
  });

  it("refuses a name that is no command, a name of another command, and a name twice", (): void => {
    for (const name of ["", "Hello", "two words", "x".repeat(33), "!hello", "a.b"])
      expect(chatBotSettingsSchema.safeParse({ custom: { c0: { name, reply: "Hi" } } }).success, name).toBe(false);
    // The built-in commands and the commands and other words of the playground.
    for (const name of ["topic", "poll", "schedule", "left", "build", "l", "hi"])
      expect(chatBotSettingsSchema.safeParse({ custom: { c0: { name, reply: "Hi" } } }).success, name).toBe(false);
    const twice = { c0: { name: "hello", reply: "Hi" }, c1: { name: "hello", reply: "Yo" } };
    expect(chatBotSettingsSchema.safeParse({ custom: twice }).success).toBe(false);
    for (const name of ["hello", "вопрос", "c_2-x", "x".repeat(32)])
      expect(chatBotSettingsSchema.safeParse({ custom: { c0: { name, reply: "Hi" } } }).success, name).toBe(true);
    expect(
      commandNameProblem("hello", chatBotSettingsSchema.parse({ custom: twice.c0 ? { c0: twice.c0 } : {} }), "c0"),
    ).toBe(null);
    expect(commandNameProblem("hello", chatBotSettingsSchema.parse({ custom: { c0: twice.c0 } }), "c9")).toBe("twice");
    expect(commandNameProblem("build", DEFAULT_CHAT_BOT, null)).toBe("reserved");
    expect(commandNameProblem("Hello", DEFAULT_CHAT_BOT, null)).toBe("invalid");
  });

  it("refuses a text that could run a command, has a line break, or is too long", (): void => {
    for (const text of [
      "!so",
      "！so",
      "/ban x",
      "  !so",
      "\u200b!so",
      "a\nb",
      "a\u0007b",
      "   ",
      "",
      "x".repeat(REPLY_MAX + 1),
    ]) {
      expect(chatBotSettingsSchema.safeParse({ custom: { c0: { name: "hello", reply: text } } }).success, text).toBe(
        false,
      );
      expect(chatBotSettingsSchema.safeParse({ timers: { t0: { message: text } } }).success, text).toBe(false);
    }
    expect(chatTextProblem("!so")).toBe("command");
    expect(chatTextProblem("a\nb")).toBe("line");
    expect(chatTextProblem("  ")).toBe("empty");
    expect(chatTextProblem("x".repeat(REPLY_MAX + 1))).toBe("long");
    expect(chatTextProblem("Thanks for the follow! /discord")).toBe(null);
    for (const intervalMin of [4, TIMER_INTERVAL_MAX + 1, 7.5])
      expect(chatBotSettingsSchema.safeParse({ timers: { t0: { message: "Hi", intervalMin } } }).success).toBe(false);
  });

  it("takes an id that starts with a letter, so the order of the items stays, and never __proto__", (): void => {
    for (const id of ["1abc", "A", "a".repeat(17), "a-b", ""])
      expect(chatBotPatchSchema.safeParse({ custom: { [id]: { name: "hello" } } }).success, id).toBe(false);
    expect(chatBotPatchSchema.safeParse({ custom: { a1b2: { name: "hello" } } }).success).toBe(true);
    // A body from JSON can hold an own key `__proto__`: the patch drops it, so the merge never sets a prototype.
    const parsed = chatBotPatchSchema.parse(JSON.parse('{"custom":{"__proto__":{"name":"hello","reply":"Hi"}}}'));
    expect(Object.hasOwn(parsed.custom ?? {}, "__proto__")).toBe(false);
    const merged = mergePatch(DEFAULT_CHAT_BOT, parsed) as { custom: object };
    expect(Object.getPrototypeOf(merged.custom)).toBe(Object.prototype);
    expect(({} as { name?: string }).name).toBeUndefined();
    // The merge leaves the key out also by itself.
    const direct = mergePatch({}, JSON.parse('{"__proto__":{"polluted":true}}')) as { polluted?: boolean };
    expect(direct.polluted).toBeUndefined();
    expect(Object.getPrototypeOf(direct)).toBe(Object.prototype);
  });

  it("merges a change as a JSON merge patch: null removes an item, and the other items stay", (): void => {
    const settings = chatBotSettingsSchema.parse({ custom: customs(2) });
    expect(mergePatch({ a: { b: 1, c: 2 }, d: 3 }, { a: { c: null }, e: 4 })).toEqual({ a: { b: 1 }, d: 3, e: 4 });
    const changed = patchedSettings(settings, { custom: { c0: { reply: "New" }, c1: null } });
    expect(changed?.custom).toEqual({ c0: { name: "cmd0", reply: "New", enabled: true, cooldownSec: 30 } });
    // A new item without its name breaks a rule.
    expect(patchedSettings(settings, { custom: { c9: { reply: "Hi" } } })).toBe(null);
  });

  it("keeps the longest settings inside the stored limit, also when each character of a text is escaped", (): void => {
    const quotes: string = '"'.repeat(REPLY_MAX);
    const longest = chatBotSettingsSchema.parse({
      platforms: { twitch: true, youtube: true, kick: true },
      builtins: { topic: { cooldownSec: 600 }, poll: { cooldownSec: 600 }, schedule: { cooldownSec: 600 } },
      custom: Object.fromEntries(
        Array.from({ length: CUSTOM_MAX }, (_, index: number) => [
          `a${String(index).padStart(15, "0")}`,
          {
            name: `${"x".repeat(30)}${String(index).padStart(2, "0")}`,
            reply: quotes,
            enabled: false,
            cooldownSec: 600,
          },
        ]),
      ),
      timers: Object.fromEntries(
        Array.from({ length: TIMER_MAX }, (_, index: number) => [
          `t${String(index).padStart(15, "0")}`,
          { message: quotes, intervalMin: TIMER_INTERVAL_MAX, enabled: false, startedAt: Number.MAX_SAFE_INTEGER },
        ]),
      ),
      timersOnYoutube: true,
      moderation: { twitch: true, youtube: true, kick: true },
      filters: Object.fromEntries(
        CHAT_FILTERS.map((filter) => [filter, { enabled: true, action: "timeout", durationSec: 86_400 }]),
      ),
      blockedWords: Object.fromEntries(
        Array.from({ length: BLOCKED_WORDS_MAX }, (_, index: number) => [
          `${"x".repeat(BLOCKED_WORD_MAX - 2)}${String(index).padStart(2, "0")}`,
          true,
        ]),
      ),
    });
    const size: number = JSON.stringify(longest).length;
    expect(size).toBeLessThanOrEqual(SETTINGS_TEXT_MAX);
    expect(Object.keys(longest.blockedWords)).toHaveLength(BLOCKED_WORDS_MAX);
    expect(size).toBeGreaterThan(15_000);
  });
});

import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHAT_BOT,
  POST_SCOPES,
  REPLY_MAX,
  builtinCommand,
  chatBotSettingsSchema,
  commandName,
  fitReply,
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

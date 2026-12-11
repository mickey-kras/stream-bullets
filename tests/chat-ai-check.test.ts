import { describe, expect, it } from "vitest";
import {
  AI_CHECKS_PER_DAY,
  AI_CHECKS_PER_WINDOW,
  AI_CHECK_WINDOW_MS,
  AiCheckBudget,
  BAN_RECOMMEND_AT,
  ESCALATION_LADDER,
  STREAM_FALLBACK_MS,
  VIOLATION_WINDOW_MS,
  AI_CATEGORIES,
  CARE_FLAG,
  aiCheckSchema,
  isViolation,
  escalationTimeout,
  flaggedCategory,
  guardCodes,
  ladderStart,
  naughtyList,
  worthChecking,
  type ViolationRecord,
} from "../app/lib/chat-ai-check";
import { DEFAULT_CHAT_BOT, chatBotPatchSchema } from "../app/lib/chat-bot";
import { isGameCommand, parseCommand } from "../app/lib/playground/core";
import {
  PLATFORM_TIMEOUT_LIMITS,
  TIMEOUT_CHOICES,
  chatModerationSchema,
  platformTimeout,
} from "../app/lib/chat-moderation";

/** The AI check of live chat (docs/chat-bot.md#ai-check): the pure rules. */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 10, 20, 0, 0);
const settings = aiCheckSchema.parse({ enabled: true });

describe("the settings", (): void => {
  it("are off by default, hide only, with each category on and a 1.5 s hold", (): void => {
    expect(DEFAULT_CHAT_BOT.aiCheck).toEqual({
      enabled: false,
      mode: "hide",
      holdMs: 1_500,
      categories: { violence: true, sexual: true, harassment: true, spam: true },
    });
  });

  it("take a patch of a category, and refuse a hold out of range or an unknown mode", (): void => {
    expect(chatBotPatchSchema.safeParse({ aiCheck: { categories: { spam: false } } }).success).toBe(true);
    expect(chatBotPatchSchema.safeParse({ aiCheck: { holdMs: 10_000 } }).success).toBe(false);
    expect(chatBotPatchSchema.safeParse({ aiCheck: { mode: "ban" } }).success).toBe(false);
    // Self-harm is a care case, not a category that the owner can turn on, off, or into a timeout.
    expect(chatBotPatchSchema.safeParse({ aiCheck: { categories: { self_harm: false } } }).success).toBe(false);
  });
});

describe("the escalation ladder", (): void => {
  it("gives 30 minutes, then 2 hours, then 24 hours for each later violation in the stream", (): void => {
    expect([0, 1, 2, 3, 4, 10].map(escalationTimeout)).toEqual([1_800, 7_200, 86_400, 86_400, 86_400, 86_400]);
    expect(ESCALATION_LADDER).toEqual([1_800, 7_200, 86_400]);
  });

  it("counts from the start of the current stream, so a new stream starts again at 30 minutes", (): void => {
    const stream = NOW - 2 * HOUR;
    expect(ladderStart(stream, NOW)).toBe(stream);
    // Yesterday's violations are before the start of today's stream: none counts.
    const yesterday = NOW - DAY;
    expect(yesterday < ladderStart(stream, NOW)).toBe(true);
  });

  it("never counts the 90 days of the naughty list, also without an open stream or for a long session", (): void => {
    expect(ladderStart(null, NOW)).toBe(NOW - STREAM_FALLBACK_MS);
    expect(ladderStart(NOW - 30 * DAY, NOW)).toBe(NOW - STREAM_FALLBACK_MS);
    expect(ladderStart(null, NOW)).toBeGreaterThan(NOW - VIOLATION_WINDOW_MS);
  });

  it("uses lengths that each platform takes", (): void => {
    for (const seconds of ESCALATION_LADDER) {
      expect(TIMEOUT_CHOICES).toContain(seconds);
      expect(platformTimeout("twitch", seconds)).toBe(seconds);
      expect(platformTimeout("youtube", seconds)).toBe(seconds);
      expect(platformTimeout("kick", seconds)).toBe(seconds / 60);
    }
  });
});

describe("the timeout lengths of the platforms", (): void => {
  it("convert to minutes for Kick and keep seconds for Twitch and YouTube", (): void => {
    expect(TIMEOUT_CHOICES.map((seconds) => platformTimeout("kick", seconds))).toEqual([1, 10, 30, 60, 120, 1440]);
    expect(platformTimeout("twitch", 7_200)).toBe(7_200);
    expect(platformTimeout("youtube", 1_800)).toBe(1_800);
  });

  it("refuse a length that the platform does not take", (): void => {
    expect(() => platformTimeout("kick", 90)).toThrow(RangeError);
    expect(() => platformTimeout("kick", ((PLATFORM_TIMEOUT_LIMITS.kick.max ?? 0) + 1) * 60)).toThrow(RangeError);
    expect(() => platformTimeout("twitch", 1_209_601)).toThrow(RangeError);
    expect(() => platformTimeout("instagram", 60)).toThrow(RangeError);
  });

  it("are each within the limits of each platform", (): void => {
    for (const seconds of TIMEOUT_CHOICES)
      for (const platform of ["twitch", "kick", "youtube"] as const)
        expect(() => platformTimeout(platform, seconds)).not.toThrow();
  });

  it("let a timeout and a ban of the naughty list go without a message, but not a delete", (): void => {
    const base = { platform: "twitch", userId: "222" };
    expect(chatModerationSchema.safeParse({ ...base, action: "timeout", durationSec: 1_800 }).success).toBe(true);
    expect(chatModerationSchema.safeParse({ ...base, action: "ban" }).success).toBe(true);
    expect(chatModerationSchema.safeParse({ ...base, action: "delete" }).success).toBe(false);
  });
});

describe("the answer of the model", (): void => {
  it("reads the text form and the JSON form of Llama Guard", (): void => {
    expect(guardCodes("safe")).toEqual([]);
    expect(guardCodes("unsafe\nS10")).toEqual(["S10"]);
    expect(guardCodes(" unsafe\nS1,S12 ")).toEqual(["S1", "S12"]);
    expect(guardCodes({ safe: false, categories: ["S11"] })).toEqual(["S11"]);
    expect(guardCodes({ safe: true })).toEqual([]);
    expect(guardCodes("I cannot help")).toBeNull();
    expect(guardCodes(42)).toBeNull();
  });

  it("maps the hazard codes to the categories, by priority, and skips the categories that are off", (): void => {
    expect(flaggedCategory("unsafe\nS10", settings)).toBe("harassment");
    expect(flaggedCategory("unsafe\nS2", settings)).toBe("spam");
    expect(flaggedCategory("unsafe\nS11", settings)).toBe(CARE_FLAG);
    expect(flaggedCategory("unsafe\nS10,S1", settings)).toBe("violence");
    expect(flaggedCategory("unsafe\nS8", settings)).toBeNull();
    const noHate = aiCheckSchema.parse({ enabled: true, categories: { harassment: false } });
    expect(flaggedCategory("unsafe\nS10", noHate)).toBeNull();
    expect(flaggedCategory("nonsense", settings)).toBe("failed");
  });

  it("gives the care flag for self-harm, over any violation in the same answer and with every category off", (): void => {
    expect(flaggedCategory("unsafe\nS1,S11", settings)).toBe(CARE_FLAG);
    expect(flaggedCategory({ safe: false, categories: ["S10", "S11"] }, settings)).toBe(CARE_FLAG);
    const none = aiCheckSchema.parse({
      enabled: true,
      categories: { violence: false, sexual: false, harassment: false, spam: false },
    });
    expect(flaggedCategory("unsafe\nS11", none)).toBe(CARE_FLAG);
    expect(isViolation(CARE_FLAG)).toBe(false);
    expect(AI_CATEGORIES).not.toContain(CARE_FLAG);
    for (const category of AI_CATEGORIES) expect(isViolation(category)).toBe(true);
  });

  it("is asked only for a text with letters", (): void => {
    expect(worthChecking("you are awful")).toBe(true);
    expect(worthChecking("😀😀 123")).toBe(false);
    expect(worthChecking("a")).toBe(false);
  });
});

describe("the budget of AI checks", (): void => {
  it(`takes at most ${AI_CHECKS_PER_WINDOW} checks a minute`, (): void => {
    const budget = new AiCheckBudget();
    const taken = Array.from({ length: AI_CHECKS_PER_WINDOW + 5 }, () => budget.take(NOW)).filter(Boolean);
    expect(taken).toHaveLength(AI_CHECKS_PER_WINDOW);
    expect(budget.take(NOW + AI_CHECK_WINDOW_MS)).toBe(true);
  });

  it(`takes at most ${AI_CHECKS_PER_DAY} checks a UTC day, also after a restore, and starts again the next day`, (): void => {
    const budget = new AiCheckBudget();
    budget.restore({ day: "2026-12-10", count: AI_CHECKS_PER_DAY });
    expect(budget.take(NOW)).toBe(false);
    expect(budget.take(Date.UTC(2026, 11, 11, 0, 0, 1))).toBe(true);
    expect(budget.day).toEqual({ day: "2026-12-11", count: 1 });
  });

  it("gets a check back when a filter acted first", (): void => {
    const budget = new AiCheckBudget(1, 10);
    expect(budget.take(NOW)).toBe(true);
    expect(budget.take(NOW)).toBe(false);
    budget.give(NOW);
    expect(budget.take(NOW)).toBe(true);
    expect(budget.day.count).toBe(1);
  });
});

function record(more: Partial<ViolationRecord>): ViolationRecord {
  return {
    platform: "twitch",
    userId: "222",
    displayName: "Viewer",
    category: "harassment",
    decision: "hidden",
    createdAt: NOW - HOUR,
    ...more,
  };
}

describe("the naughty list", (): void => {
  it("counts each category, keeps the newest name, and recommends a ban from 3 violations", (): void => {
    const list = naughtyList(
      [
        record({ createdAt: NOW - 3 * DAY, displayName: "Old name" }),
        record({ category: "spam", decision: "timeout", createdAt: NOW - 2 * DAY }),
        record({ displayName: "New name" }),
        record({ userId: "333", category: "sexual" }),
      ],
      NOW,
    );
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      userId: "222",
      name: "New name",
      counts: { harassment: 2, spam: 1 },
      total: 3,
      timeouts: 1,
      lastSeen: NOW - HOUR,
      recommendBan: true,
    });
    expect(list[1]).toMatchObject({ userId: "333", total: 1, recommendBan: false });
    expect(BAN_RECOMMEND_AT).toBe(3);
  });

  it("drops a banned viewer, and shows the viewer again only for a violation after the ban", (): void => {
    const banned = [
      record({ createdAt: NOW - 5 * HOUR }),
      record({ createdAt: NOW - 4 * HOUR }),
      record({ decision: "banned", category: null, createdAt: NOW - 3 * HOUR }),
    ];
    expect(naughtyList(banned, NOW)).toEqual([]);
    const again = naughtyList([...banned, record({ createdAt: NOW - HOUR })], NOW);
    expect(again).toHaveLength(1);
    expect(again[0].total).toBe(1);
  });

  it("drops records older than 90 days and released ones", (): void => {
    expect(naughtyList([record({ createdAt: NOW - VIOLATION_WINDOW_MS - 1 })], NOW)).toEqual([]);
    expect(naughtyList([record({ decision: "released" })], NOW)).toEqual([]);
  });

  it("keeps the platforms apart: the same ID on two platforms is two viewers", (): void => {
    expect(naughtyList([record({}), record({ platform: "kick" })], NOW)).toHaveLength(2);
  });
});

describe("the commands of the characters game", (): void => {
  it("are only the texts that the game parser reads, with no other words than a number and a side", (): void => {
    for (const text of [
      "!jump",
      "!JUMP",
      "！dig 3",
      "!dig left",
      "!dig r 3",
      " !right 20 ",
      "!hi",
      "!build",
      "!flag",
    ]) {
      expect(parseCommand(text)).not.toBeNull();
      expect(isGameCommand(text)).toBe(true);
    }
    // Not a game command: no `!`, an unknown word, or more words than a number and a side.
    for (const text of ["jump", "!topic", "!jumpy", "!dig you idiot", "!dig 3 left now", "!right 100", "hi !jump"])
      expect(isGameCommand(text)).toBe(false);
  });
});

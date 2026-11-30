import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_FRAGMENTS, activityEventSchema, type ActivityChat, type ActivityPlatform } from "../app/lib/activity";
import {
  CAPS_MIN_LETTERS,
  REPEAT_MEMORY,
  REPEAT_VIEWERS_MAX,
  REPEAT_WINDOW_MS,
  RepeatTracker,
  blockedWordKey,
  brokenFilter,
  exempt,
  filtersSchema,
  hasBlockedWord,
  hasLink,
  messageText,
  tooManyCaps,
  type ChatFiltersSettings,
} from "../app/lib/chat-filters";
import { kickEvents } from "../app/server/channel-normalize";

afterEach((): void => {
  vi.useRealTimers();
});

/** The automatic filters (issue #1044, docs/chat-bot.md#automatic-filters): what each filter finds. */

function chat(text: string, more: Partial<ActivityChat> = {}): ActivityChat {
  const platform: ActivityPlatform = more.platform ?? "twitch";
  return {
    kind: "chat",
    id: `${platform}:m1`,
    platform,
    channelId: "111",
    messageId: "m1",
    user: { id: "222", displayName: "Viewer" },
    text,
    fragments: [{ type: "text", text }],
    badges: [],
    sentAt: null,
    receivedAt: 0,
    live: true,
    ...more,
  };
}

function on(...names: (keyof ChatFiltersSettings)[]): ChatFiltersSettings {
  return filtersSchema.parse(Object.fromEntries(names.map((name) => [name, { enabled: true }])));
}

describe("the link filter", (): void => {
  it("finds a URL, www. and a bare domain, also in full-width letters", (): void => {
    for (const text of [
      "see https://example.com now",
      "HTTP://EXAMPLE.ORG",
      "go to www.example",
      "example.com",
      "join discord.gg/abc",
      "sub.domain.co.uk/path?x=1",
      "пример.рф",
      "ｅｘａｍｐｌｅ．ｃｏｍ",
      // An email address next to a link leaves the link.
      "mail john.doe@gmail.com or see example.com",
      "https://user:pass@example.com",
      // The user part of a URL is no email address.
      "https://user@example.com",
      "see https://example.com@evil.org now",
    ])
      expect(hasLink(text), text).toBe(true);
  });

  it("leaves numbers, short abbreviations, an email address and plain text", (): void => {
    for (const text of [
      "3.14 is pi",
      "e.g. this",
      "U.S. news",
      "write me at a@example.com",
      "hello there",
      "a. b",
      "mail john.doe@gmail.com",
      "first.last+tag@mail.example.org",
    ])
      expect(hasLink(text), text).toBe(false);
  });
});

describe("the blocked words filter", (): void => {
  it("stores a word or phrase as its lowercase NFKC words with one space", (): void => {
    expect(blockedWordKey("  Bad  WORD ")).toBe("bad word");
    expect(blockedWordKey("half-wit")).toBe("half wit");
    expect(blockedWordKey("ＢＡＤ")).toBe("bad");
    expect(blockedWordKey("!!!")).toBe(null);
    expect(blockedWordKey("x".repeat(41))).toBe(null);
    expect(blockedWordKey("x".repeat(40))).toBe("x".repeat(40));
  });

  it("matches whole words only, in any case and with punctuation around them", (): void => {
    expect(hasBlockedWord("That is BAD!", ["bad"])).toBe(true);
    expect(hasBlockedWord("so-bad, really", ["bad"])).toBe(true);
    expect(hasBlockedWord("badge and abad", ["bad"])).toBe(false);
    expect(hasBlockedWord("a bad   word here", ["bad word"])).toBe(true);
    expect(hasBlockedWord("a bad wordy here", ["bad word"])).toBe(false);
    expect(hasBlockedWord("Straße", ["straße"])).toBe(true);
    expect(hasBlockedWord("anything", [])).toBe(false);
  });

  it("treats the characters of a regular expression as text", (): void => {
    expect(blockedWordKey("a.*b")).toBe("a b");
    expect(hasBlockedWord("axxb", ["a b"])).toBe(false);
  });
});

describe("the caps filter", (): void => {
  it(`needs ${CAPS_MIN_LETTERS} letters and 70% of them in uppercase`, (): void => {
    expect(tooManyCaps("ABCDEFGHIJKLMN")).toBe(false);
    expect(tooManyCaps("ABCDEFGHIJKLMNO")).toBe(true);
    // 11 of 15 letters (73%) in uppercase, then 10 of 15 (67%).
    expect(tooManyCaps("ABCDEFGHIJKlmno")).toBe(true);
    expect(tooManyCaps("ABCDEFGHIJklmno")).toBe(false);
    expect(tooManyCaps("ПРИВЕТ ВСЕМ ДРУЗЬЯ!!!")).toBe(true);
    expect(tooManyCaps("1234567890 !!!!! ????? AB")).toBe(false);
  });

  it("does not count emote names", (): void => {
    const event = chat("KEKW KEKW KEKW KEKW lol", {
      fragments: [
        { type: "emote", id: "1", name: "KEKW", url: "https://static-cdn.jtvnw.net/1" },
        { type: "text", text: " lol" },
      ],
    });
    expect(messageText(event)).toBe("  lol");
    expect(brokenFilter(event, on("caps"), [], new RepeatTracker(), 0)).toBe(null);
  });

  it("keeps the text of a Kick message after many emotes, so the filters still read it", (): void => {
    const [event] = kickEvents(
      "chat.message.sent",
      {
        message_id: "k-2",
        broadcaster: { user_id: 111 },
        sender: { user_id: 222, username: "fan" },
        content: `${"[emote:1:Hi] ".repeat(40)}see example.com`,
      },
      0,
    );
    expect(event?.kind).toBe("chat");
    if (event?.kind !== "chat") return;
    expect(event.fragments.length).toBeLessThanOrEqual(MAX_FRAGMENTS);
    expect(event.text.endsWith("see example.com")).toBe(true);
    expect(activityEventSchema.parse(event)).toEqual(event);
    expect(brokenFilter({ ...event, live: true }, on("links"), [], new RepeatTracker(), 0)).toBe("links");
  });

  it("does not count Kick emote names, which the feed shows as text", (): void => {
    const [event] = kickEvents(
      "chat.message.sent",
      {
        message_id: "k-1",
        broadcaster: { user_id: 111 },
        sender: { user_id: 222, username: "fan" },
        content: "[emote:4148074:HYPERCLAP] [emote:4148074:HYPERCLAP] ok",
      },
      0,
    );
    expect(event?.kind).toBe("chat");
    if (event?.kind !== "chat") return;
    expect(event.text).toBe("HYPERCLAP HYPERCLAP ok");
    // The ingest object takes the marked fragment from the Worker.
    expect(activityEventSchema.parse(event)).toEqual(event);
    expect(messageText(event).trim()).toBe("ok");
    expect(brokenFilter({ ...event, live: true }, on("caps", "words"), ["hyperclap"], new RepeatTracker(), 0)).toBe(
      null,
    );
  });
});

describe("the repeat filter", (): void => {
  it("acts on the third same text of one viewer in one minute", (): void => {
    const tracker = new RepeatTracker();
    expect(tracker.repeats("twitch:1", "Hello", 0)).toBe(false);
    expect(tracker.repeats("twitch:1", "hello!", 1_000)).toBe(false);
    expect(tracker.repeats("twitch:2", "hello", 2_000)).toBe(false);
    expect(tracker.repeats("twitch:1", "HELLO", 3_000)).toBe(true);
    expect(tracker.repeats("twitch:1", "hello", 4_000)).toBe(true);
  });

  it("counts the same text with other messages between, and forgets after a minute", (): void => {
    const tracker = new RepeatTracker();
    tracker.repeats("v", "spam", 0);
    tracker.repeats("v", "other", 1);
    tracker.repeats("v", "spam", 2);
    expect(tracker.repeats("v", "spam", 3)).toBe(true);
    const late = new RepeatTracker();
    late.repeats("v", "spam", 0);
    late.repeats("v", "spam", 1);
    expect(late.repeats("v", "spam", REPEAT_WINDOW_MS)).toBe(false);
  });

  it("keeps a bounded memory", (): void => {
    const tracker = new RepeatTracker();
    for (let index = 0; index < REPEAT_VIEWERS_MAX + 10; index += 1) tracker.repeats(`v${index}`, "hi", 0);
    expect(tracker.size).toBe(REPEAT_VIEWERS_MAX);
    // The oldest viewer went first.
    tracker.repeats("v0", "hi", 1);
    expect(tracker.repeats("v0", "hi", 2)).toBe(false);
    // Only the last REPEAT_MEMORY messages of a viewer count.
    const one = new RepeatTracker();
    one.repeats("v", "spam", 0);
    one.repeats("v", "spam", 1);
    for (let index = 0; index < REPEAT_MEMORY; index += 1) one.repeats("v", `other ${index}`, 2);
    expect(one.repeats("v", "spam", 3)).toBe(false);
  });

  it("forgets a viewer one minute after the last message, also while chat is quiet", (): void => {
    vi.useFakeTimers({ now: 0 });
    const tracker = new RepeatTracker();
    tracker.repeats("left", "hi", Date.now());
    vi.advanceTimersByTime(REPEAT_WINDOW_MS / 2);
    tracker.repeats("stays", "hi", Date.now());
    vi.advanceTimersByTime(REPEAT_WINDOW_MS / 2);
    expect(tracker.size).toBe(1);
    vi.advanceTimersByTime(REPEAT_WINDOW_MS / 2);
    expect(tracker.size).toBe(0);
    // Another viewer's message also forgets the expired viewers.
    tracker.repeats("a", "hi", Date.now());
    tracker.repeats("b", "hi", Date.now() + REPEAT_WINDOW_MS);
    expect(tracker.size).toBe(1);
    tracker.clear();
  });

  it("does not count a message without words", (): void => {
    const tracker = new RepeatTracker();
    tracker.repeats("v", "!!!", 0);
    tracker.repeats("v", "???", 1);
    expect(tracker.repeats("v", "...", 2)).toBe(false);
  });
});

describe("the filters of a message", (): void => {
  it("are all off by default", (): void => {
    const filters: ChatFiltersSettings = filtersSchema.parse({});
    expect(Object.values(filters).every((filter) => !filter.enabled && filter.action === "delete")).toBe(true);
    const tracker = new RepeatTracker();
    for (let index = 0; index < 3; index += 1)
      expect(brokenFilter(chat("BAD LINK example.com SPAM SPAM"), filters, ["bad"], tracker, index)).toBe(null);
  });

  it("give one filter in the order words, links, repeats, caps", (): void => {
    const all: ChatFiltersSettings = on("words", "links", "repeats", "caps");
    const tracker = new RepeatTracker();
    expect(brokenFilter(chat("BAD EXAMPLE.COM YELLING"), all, ["bad"], tracker, 0)).toBe("words");
    expect(brokenFilter(chat("EXAMPLE.COM YELLING LOUDLY"), all, ["bad"], tracker, 1)).toBe("links");
    expect(brokenFilter(chat("EXAMPLE.COM YELLING LOUDLY"), all, [], tracker, 2)).toBe("links");
    // The third one: the repeat filter counted the two before, also when the link filter acted on them.
    expect(brokenFilter(chat("EXAMPLE.COM YELLING LOUDLY"), on("repeats", "caps"), [], tracker, 3)).toBe("repeats");
    expect(brokenFilter(chat("ALL OF THIS IS YELLING"), all, [], new RepeatTracker(), 4)).toBe("caps");
  });

  it("exempt the streamer, the owner and the moderators of the channel", (): void => {
    expect(exempt(chat("hi", { user: { id: "111", displayName: "Me" } }))).toBe(true);
    for (const id of ["broadcaster", "owner", "moderator", "lead_moderator"])
      expect(exempt(chat("hi", { badges: [{ id, label: id }] })), id).toBe(true);
    expect(exempt(chat("hi", { badges: [{ id: "vip", label: "VIP" }] }))).toBe(false);
  });
});

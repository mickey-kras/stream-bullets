import { describe, expect, it } from "vitest";
import type { ActivityChat, ActivityEvent } from "../app/lib/activity";
import { keepHistory, emptyHistory } from "../app/lib/activity-history";
import { CHAT_LIMITS, chatReducer, initialChatState, nextWakeAt, type ChatState } from "../app/lib/chat-feed";
import { flaggedRows, initialLiveChat, liveChatReducer, careRows } from "../app/lib/live-chat";

/** The overlay hold of the AI check (docs/chat-bot.md#overlay-hold): hold, flag and release. */

const options = { hideCommands: false };
const T = 1_000_000;

function chat(id: string, more: Partial<ActivityChat> = {}): ActivityChat {
  return {
    kind: "chat",
    id: `twitch:${id}`,
    platform: "twitch",
    channelId: "111",
    messageId: id,
    user: { id: "222", displayName: "Viewer" },
    text: `text ${id}`,
    fragments: [],
    badges: [],
    sentAt: null,
    receivedAt: T,
    live: true,
    ...more,
  };
}

function event(state: ChatState, value: ActivityEvent, now: number): ChatState {
  return chatReducer(state, { type: "message", message: { type: "event", event: value }, now }, options);
}

const tick = (state: ChatState, now: number): ChatState => chatReducer(state, { type: "tick", now }, options);
const shown = (state: ChatState): string[] =>
  state.rows.filter((row) => row.phase === "entering" || row.phase === "shown").map((row) => row.id);
const flag = (id: string): ActivityEvent => ({
  kind: "flag",
  platform: "twitch",
  messageId: id,
  category: "harassment",
  receivedAt: T,
});
const release = (id: string): ActivityEvent => ({ kind: "release", platform: "twitch", messageId: id, receivedAt: T });

describe("the overlay hold", (): void => {
  it("shows a message without a hold at once", (): void => {
    expect(shown(event(initialChatState(), chat("a"), T))).toEqual(["twitch:a"]);
  });

  it("holds a checked message for its hold, then shows it", (): void => {
    let state = event(initialChatState(), chat("a", { hold: 1_500 }), T);
    expect(shown(state)).toEqual([]);
    expect(nextWakeAt(state, options)).toBe(T + 1_500);
    state = tick(state, T + 1_499);
    expect(shown(state)).toEqual([]);
    state = tick(state, T + 1_500);
    expect(shown(state)).toEqual(["twitch:a"]);
  });

  it("never shows a message that a flag names during its hold", (): void => {
    let state = event(initialChatState(), chat("a", { hold: 1_500 }), T);
    state = event(state, flag("a"), T + 400);
    state = tick(state, T + 5_000);
    expect(shown(state)).toEqual([]);
    expect(state.flagged.map((item) => item.row.id)).toEqual(["twitch:a"]);
  });

  it("takes a shown message off the screen at a late flag", (): void => {
    let state = event(initialChatState(), chat("a", { hold: 1_000 }), T);
    state = tick(state, T + 1_000);
    expect(shown(state)).toEqual(["twitch:a"]);
    state = event(state, flag("a"), T + 2_000);
    expect(shown(state)).toEqual([]);
    expect(state.rows.find((row) => row.id === "twitch:a")?.phase).toBe("leaving");
  });

  it("shows a released message, and only once", (): void => {
    let state = event(initialChatState(), chat("a", { hold: 1_000 }), T);
    state = event(state, flag("a"), T + 500);
    state = event(state, release("a"), T + 3_000);
    expect(shown(state)).toEqual(["twitch:a"]);
    expect(state.flagged).toEqual([]);
    state = event(state, release("a"), T + 3_100);
    state = event(state, chat("a"), T + 3_200);
    expect(shown(state)).toEqual(["twitch:a"]);
  });

  it("keeps a message off after a release that comes later than the lifetime of a row", (): void => {
    let state = event(initialChatState(), chat("a", { hold: 1_000 }), T);
    state = event(state, flag("a"), T + 500);
    state = event(state, release("a"), T + 500 + CHAT_LIMITS.lifetimeMs);
    expect(shown(state)).toEqual([]);
  });

  it("does not hold a message of a snapshot, and keeps a flagged one of a snapshot off", (): void => {
    const state = chatReducer(
      initialChatState(),
      {
        type: "message",
        message: {
          type: "snapshot",
          replay: true,
          events: [chat("a", { hold: 1_500, live: false }), chat("b", { flag: "spam", live: false })],
        },
        now: T,
      },
      options,
    );
    expect(shown(state)).toEqual(["twitch:a"]);
    expect(state.flagged.map((item) => item.row.id)).toEqual(["twitch:b"]);
  });

  it("removes a held message at a delete", (): void => {
    let state = event(initialChatState(), chat("a", { hold: 1_500 }), T);
    state = event(state, { kind: "delete", platform: "twitch", messageId: "a", receivedAt: T }, T + 100);
    state = tick(state, T + 2_000);
    expect(shown(state)).toEqual([]);
    expect(state.held).toEqual([]);
  });
});

describe("the Live panel and the history", (): void => {
  it("lists a flagged message with its category, and takes it off the list at a release", (): void => {
    let state = liveChatReducer(initialLiveChat(), { type: "message", message: { type: "event", event: chat("a") } });
    state = liveChatReducer(state, { type: "message", message: { type: "event", event: flag("a") } });
    expect(flaggedRows(state.rows).map((row) => [row.id, row.flag])).toEqual([["twitch:a", "harassment"]]);
    state = liveChatReducer(state, { type: "message", message: { type: "event", event: release("a") } });
    expect(flaggedRows(state.rows)).toEqual([]);
  });

  it("lists a message that may need support apart from the violations, and keeps it off the overlay", (): void => {
    const care: ActivityEvent = { ...flag("b"), category: "self_harm" } as ActivityEvent;
    let state = liveChatReducer(initialLiveChat(), { type: "message", message: { type: "event", event: chat("a") } });
    state = liveChatReducer(state, { type: "message", message: { type: "event", event: chat("b") } });
    state = liveChatReducer(state, { type: "message", message: { type: "event", event: flag("a") } });
    state = liveChatReducer(state, { type: "message", message: { type: "event", event: care } });
    expect(flaggedRows(state.rows).map((row) => row.id)).toEqual(["twitch:a"]);
    expect(careRows(state.rows).map((row) => [row.id, row.flag])).toEqual([["twitch:b", "self_harm"]]);
    // On the overlay, the care flag takes the message off like each other flag; "Show on overlay" brings it back.
    let feed: ChatState = event(initialChatState(), chat("b", { hold: 1_500 }), T);
    feed = event(feed, care, T + 400);
    feed = tick(feed, T + 5_000);
    expect(shown(feed)).toEqual([]);
    expect(feed.flagged.map((item) => item.row.id)).toEqual(["twitch:b"]);
  });

  it("keeps the flag for a late reader of the feed", (): void => {
    let history = keepHistory(emptyHistory(), { type: "snapshot", replay: true, events: [] });
    history = keepHistory(history, { type: "event", event: chat("a", { hold: 1_500 }) });
    history = keepHistory(history, { type: "event", event: flag("a") });
    expect(history.chats[0]).toMatchObject({ flag: "harassment" });
    expect(history.chats[0].hold).toBeUndefined();
    history = keepHistory(history, { type: "event", event: release("a") });
    expect(history.chats[0].flag).toBeUndefined();
  });
});

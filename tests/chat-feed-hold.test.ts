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

  it("bounds the release of a flag that came in a snapshot by the age of the message", (): void => {
    const snapshot = (now: number): ChatState =>
      chatReducer(
        initialChatState(),
        {
          type: "message",
          message: {
            type: "snapshot",
            replay: true,
            events: [chat("old", { flag: "spam", live: false }), chat("new", { flag: "spam", live: false, receivedAt: now })],
          },
          now,
        },
        options,
      );
    // Five minutes later, the old message is past the lifetime of a row: a release keeps it off.
    let state = snapshot(T + 5 * 60_000);
    state = event(state, release("old"), T + 5 * 60_000);
    state = event(state, release("new"), T + 5 * 60_000);
    state = tick(state, T + 5 * 60_000 + 100);
    expect(shown(state)).toEqual(["twitch:new"]);
    expect(state.flagged).toEqual([]);
  });

  it("keeps a released command off while the layer hides commands", (): void => {
    const hide = { hideCommands: true };
    let state = chatReducer(
      initialChatState(),
      { type: "message", message: { type: "event", event: chat("a", { text: "!jump you", hold: 1_000 }) }, now: T },
      { hideCommands: false },
    );
    state = chatReducer(state, { type: "message", message: { type: "event", event: flag("a") }, now: T + 100 }, hide);
    expect(state.flagged).toHaveLength(1);
    state = chatReducer(state, { type: "message", message: { type: "event", event: release("a") }, now: T + 200 }, hide);
    state = chatReducer(state, { type: "tick", now: T + 2_000 }, hide);
    expect(shown(state)).toEqual([]);
    // A snapshot does not keep a hidden command for a release either.
    const snapped = chatReducer(
      initialChatState(),
      {
        type: "message",
        message: { type: "snapshot", replay: true, events: [chat("b", { text: "!jump", flag: "spam", live: false })] },
        now: T,
      },
      hide,
    );
    expect(snapped.flagged).toEqual([]);
  });

  it("shows a message that the owner released while the overlay was away, also before a newer row", (): void => {
    let state = event(initialChatState(), chat("a", { hold: 1_000 }), T);
    state = event(state, flag("a"), T + 100);
    state = event(state, chat("b", { receivedAt: T + 500 }), T + 500);
    state = tick(state, T + 1_000);
    expect(shown(state)).toEqual(["twitch:b"]);
    // Reconnect: the snapshot has a without its flag (released) and the newer b.
    state = chatReducer(
      state,
      {
        type: "message",
        message: { type: "snapshot", replay: true, events: [chat("a", { live: false }), chat("b", { live: false, receivedAt: T + 500 })] },
        now: T + 30_000,
      },
      options,
    );
    expect(shown(state).sort()).toEqual(["twitch:a", "twitch:b"]);
    expect(state.flagged).toEqual([]);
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

  it("keeps an automatically deleted message on the flagged list for review, until a release", (): void => {
    let state = liveChatReducer(initialLiveChat(), { type: "message", message: { type: "event", event: chat("a") } });
    state = liveChatReducer(state, { type: "message", message: { type: "event", event: flag("a") } });
    const deleted: ActivityEvent = { kind: "delete", platform: "twitch", messageId: "a", receivedAt: T };
    state = liveChatReducer(state, { type: "message", message: { type: "event", event: deleted } });
    const [row] = flaggedRows(state.rows);
    expect(row).toMatchObject({ id: "twitch:a", removed: true, flag: "harassment" });
    expect(row.fragments).not.toEqual([]);
    state = liveChatReducer(state, { type: "message", message: { type: "event", event: release("a") } });
    expect(flaggedRows(state.rows)).toEqual([]);
    // A delete of a message without a flag still drops its text.
    state = liveChatReducer(state, { type: "message", message: { type: "event", event: chat("b") } });
    state = liveChatReducer(state, {
      type: "message",
      message: { type: "event", event: { ...deleted, messageId: "b" } },
    });
    expect(state.rows.find((item) => item.id === "twitch:b")).toMatchObject({ removed: true, fragments: [] });
  });

  it("takes the flags of known rows from a reconnect snapshot", (): void => {
    let state = liveChatReducer(initialLiveChat(), { type: "message", message: { type: "event", event: chat("a") } });
    state = liveChatReducer(state, { type: "message", message: { type: "event", event: chat("b") } });
    state = liveChatReducer(state, { type: "message", message: { type: "event", event: flag("b") } });
    // While the page was away, the AI check flagged a, and the owner released b.
    state = liveChatReducer(state, {
      type: "message",
      message: { type: "snapshot", replay: true, events: [chat("a", { flag: "spam" }), chat("b")] },
    });
    expect(flaggedRows(state.rows).map((row) => [row.id, row.flag])).toEqual([["twitch:a", "spam"]]);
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

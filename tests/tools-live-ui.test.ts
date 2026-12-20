import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type { ActivityFeed } from "../app/components/overlay/activity-feed";
import type { OverlayPoll, OverlayScene } from "../app/components/overlay/overlay-stage";
import type { ControlAction } from "../app/components/overlay/use-overlay-state";
import { FullChatView, LiveChat, type ChatModel } from "../app/components/tools/live-chat";
import { ModerationBar } from "../app/components/tools/live-moderation";
import { LiveMessage, typedSeconds } from "../app/components/tools/live-message";
import { NotOnGrid, placed } from "../app/components/tools/live-part";
import { LivePoll } from "../app/components/tools/live-poll";
import { LiveSection, onAirTitle } from "../app/components/tools/live-section";
import { supportLine } from "../app/components/tools/live-support";
import { LIVE_TOPICS, LiveTopics, liveTopics } from "../app/components/tools/live-topics";
import { DEFAULT_LOCALE, LOCALES, loadCatalog, setLocaleSource, type Locale } from "../app/i18n";
import { SUPPORT_KINDS, type ActivityPlatform } from "../app/lib/activity";
import type { ChannelView } from "../app/lib/channel-health";
import type { LiveChatRow, LiveSupportRow } from "../app/lib/live-chat";
import { DEFAULT_LAYERS, emptyCells, type CellRect, type OverlayLayers } from "../app/lib/overlay-layers";
import { EMPTY_LAYOUTS } from "../app/lib/overlay-layouts";
import type { AnswerRange, OverlayData, OverlayState } from "../app/types";

// The first section of Streamer tools and its live controls, as the server renders them for each on-air state.

const cell = (c: number): CellRect => ({ c, r: 0, w: 8, h: 4 });
/** The poll, the topic and the message banner on the grid of the horizontal orientation. */
const onGrid: OverlayLayers = {
  ...DEFAULT_LAYERS,
  cells: { horizontal: { ...emptyCells(), poll: cell(0), topic: cell(8), message: cell(16) }, vertical: emptyCells() },
};

/** The same layers on the grid of the vertical output only. The editor shows the horizontal output. */
const otherOutput: OverlayLayers = {
  ...onGrid,
  cells: { horizontal: emptyCells(), vertical: onGrid.cells.horizontal },
};

function layersWith(items: Partial<OverlayLayers["items"]>, layers: OverlayLayers = onGrid): OverlayLayers {
  return { ...layers, items: { ...layers.items, ...items } };
}

function stateOf(layers: OverlayLayers, more: Partial<OverlayState> = {}): OverlayState {
  return {
    showResults: false,
    message: "",
    messageStyle: "info",
    messageHideAfter: 0,
    messageUntil: 0,
    layers,
    chatTestUntil: 0,
    revision: 1,
    ...more,
  };
}

function poll(id: string, more: Partial<OverlayPoll> = {}): OverlayPoll {
  return {
    id,
    title: `Poll ${id}`,
    kind: "choice",
    options: ["Tea", "Coffee"],
    endsAt: null,
    revealed: false,
    counts: [2, 1],
    total: 3,
    mash: null,
    byOwner: true,
    ...more,
  };
}

function topic(n: number): OverlayData["topics"][number] {
  return {
    id: `t${n}`,
    title: `Topic ${n}`,
    category: "",
    author: `Viewer ${n}`,
    avatar: null,
    avatarPreset: null,
    likes: 0,
  };
}

const data: OverlayData = { polls: [], topics: [], cards: [], next: null, support: null, topicComment: null };

function sceneOf(state: OverlayState, more: Partial<OverlayScene> = {}): OverlayScene {
  return {
    name: "Host",
    handle: "host",
    host: "stream.example.test",
    origin: "https://stream.example.test",
    overlay: state,
    polls: [poll("p1")],
    data,
    now: 1000,
    ...more,
  };
}

function run(_action: ControlAction): void {
  // A static render never calls a handler.
}
function send(_action: ControlAction): Promise<boolean> {
  return Promise.resolve(true);
}

const feed: ActivityFeed = { subscribe: () => (): void => undefined, status: "live" };

function pollPart(state: OverlayState, more: Partial<OverlayScene> = {}): string {
  return renderToStaticMarkup(createElement(LivePoll, { scene: sceneOf(state, more), state, busy: false, run }));
}

describe("poll on stream", (): void => {
  it("shows the poll of the poll layer with each on-air control", (): void => {
    const html: string = pollPart(stateOf(onGrid));
    expect(html).toContain("Poll p1");
    expect(html).toContain("On air");
    expect(html).toContain("3 votes");
    expect(html).toContain("Results hidden on stream");
    for (const label of ["Copy link", "Hide QR code", "Reveal results", "Close voting", "Take off air"])
      expect(html, label).toContain(label);
    expect(html).toContain("Taking the poll off air keeps voting open on your page.");
  });

  it("names the other state of each switch", (): void => {
    const layers: OverlayLayers = layersWith({ poll: { ...onGrid.items.poll, enabled: false, qr: false } });
    const html: string = pollPart(stateOf(layers, { showResults: true }));
    expect(html).toContain("Off air");
    expect(html).toContain("Put on air");
    expect(html).not.toContain("Take off air");
    expect(html).toContain("Show QR code");
    expect(html).toContain("Hide results");
    expect(html).toContain("Results show on stream");
  });

  it("has the actions that change the stream in one row, and the link and the QR code above it", (): void => {
    /** The buttons of the row, by their test attribute, in their order. */
    const row = (html: string): string[] => {
      const inner: string = html.split("data-live-poll-actions")[1].split("</div>")[0];
      return [...inner.matchAll(/<button[^>]*data-live-poll-(\w+)="true"/g)].map((match: RegExpMatchArray) => match[1]);
    };
    const html: string = pollPart(stateOf(onGrid));
    expect(html).toMatch(/<div class="tl-fill-row" data-live-poll-actions="true">/);
    expect(row(html)).toEqual(["results", "close", "air"]);
    // The row has only these buttons. Its styles give each of them the same width.
    const before: string = html.split("data-live-poll-actions")[0];
    expect(before).toContain("Copy link");
    expect(before).toContain("data-live-poll-qr");
    // The buttons of the row have the full size, for a finger.
    expect(html.split("data-live-poll-actions")[1]).not.toContain("small-button");
    // A poll that viewers cannot vote on has two actions: the row has two equal columns.
    expect(row(pollPart(stateOf(onGrid), { polls: [poll("p1", { revealed: true })] }))).toEqual(["results", "air"]);
  });

  it("offers Close voting only while viewers can vote on a poll that is not a Mash Battle", (): void => {
    const state: OverlayState = stateOf(onGrid);
    // The note under the buttons also names Close voting, so look for the button.
    const close = "data-live-poll-close";
    expect(pollPart(state)).toContain(close);
    expect(pollPart(state, { polls: [poll("p1", { revealed: true })] })).not.toContain(close);
    expect(pollPart(state, { polls: [poll("p1", { endsAt: 500 })] })).not.toContain(close);
    expect(pollPart(state, { polls: [poll("p1", { endsAt: 5000 })] })).toContain(close);
    const mash: NonNullable<OverlayPoll["mash"]> = {
      durationS: 30,
      phase: "setup",
      startsAt: null,
      endsAt: null,
      winner: null,
      totals: [0, 0],
      players: 0,
      assisted: 0,
    };
    expect(pollPart(state, { polls: [poll("p1", { mash })] })).not.toContain(close);
  });

  it("shows the poll that the layer names, and says when the page has no poll", (): void => {
    const named: OverlayLayers = layersWith({ poll: { ...onGrid.items.poll, ref: "p2" } });
    expect(pollPart(stateOf(named), { polls: [poll("p1"), poll("p2")] })).toContain("Poll p2");
    const none: string = pollPart(stateOf(onGrid), { polls: [] });
    expect(none).toContain("You have no poll yet.");
    expect(none).toContain('href="/@host?view=polls"');
    expect(none).not.toContain("Take off air");
  });

  it("counts a poll on the grid of the output that the editor does not show as on stream", (): void => {
    const html: string = pollPart(stateOf(otherOutput));
    expect(html).toContain("On air");
    expect(html).toContain("Take off air");
    expect(html).not.toContain("data-live-not-on-grid");
    const off: string = pollPart(stateOf(layersWith({ poll: { ...onGrid.items.poll, enabled: false } }, otherOutput)));
    expect(off).toContain("Off air");
    expect(off).toContain("Put on air");
  });

  it("says when the poll layer is not on the grid, without a link: the dock has no session", (): void => {
    const html: string = pollPart(stateOf(DEFAULT_LAYERS));
    expect(html).toContain("The Poll layer is not on the grid, so it cannot show on stream.</p>");
    expect(html).not.toContain("/tools?view=");
    expect(html).not.toContain("Put on air");
    expect(placed(DEFAULT_LAYERS, "poll")).toBe(false);
    expect(placed(onGrid, "poll")).toBe(true);
    // The two outputs are on stream at the same time: a cell in one of them counts, whatever the editor shows.
    expect(placed({ ...onGrid, orientation: "vertical" }, "poll")).toBe(true);
    for (const orientation of ["horizontal", "vertical"] as const)
      for (const layer of ["poll", "topic", "message"] as const)
        expect(placed({ ...otherOutput, orientation }, layer), `${layer} ${orientation}`).toBe(true);
    expect(placed(otherOutput, "chat")).toBe(false);
    for (const layer of ["poll", "topic", "message"] as const)
      expect(renderToStaticMarkup(createElement(NotOnGrid, { layer }))).toContain(`data-live-not-on-grid="${layer}"`);
  });
});

describe("viewer topics", (): void => {
  const topics = Array.from({ length: 9 }, (_, n: number) => topic(n + 1));

  function part(
    state: OverlayState,
    list: OverlayData["topics"] = topics,
    titles: Record<string, string> = {},
  ): string {
    const scene: OverlayScene = sceneOf(state, { data: { ...data, topics: list } });
    return renderToStaticMarkup(createElement(LiveTopics, { scene, state, busy: false, run, titles }));
  }

  it("lists the newest topics, and the topic of the layer first when it is older", (): void => {
    expect(liveTopics(topics, null).map((item) => item.id)).toEqual(["t1", "t2", "t3", "t4", "t5", "t6"]);
    expect(liveTopics(topics, "t3")).toHaveLength(LIVE_TOPICS);
    expect(liveTopics(topics, "t9").map((item) => item.id)).toEqual(["t9", "t1", "t2", "t3", "t4", "t5"]);
    expect(liveTopics(topics, "gone")).toHaveLength(LIVE_TOPICS);
    expect(liveTopics([], "t1")).toEqual([]);
  });

  it("offers each topic for the stream and marks the topic on air", (): void => {
    const layers: OverlayLayers = layersWith({ topic: { ...onGrid.items.topic, ref: "t2" } });
    const html: string = part(stateOf(layers));
    expect(html).toContain('aria-label="Feature on stream: Topic 1"');
    expect(html).toContain('aria-label="Take off air: Topic 2"');
    expect(html).toContain("From Viewer 2 · 0 likes");
    expect(html.match(/data-live-topic=/g)).toHaveLength(LIVE_TOPICS);
    expect(html).toContain('href="/@host?view=topics"');
    // A topic layer that is off shows no topic, so no topic is on air.
    const off: OverlayLayers = layersWith({ topic: { ...onGrid.items.topic, ref: "t2", enabled: false } });
    expect(part(stateOf(off))).not.toContain("Take off air");
  });

  it("marks a topic that was on stream, with the comments that have an answer", (): void => {
    const range = (endedAt: number | null): AnswerRange => ({
      id: "r1",
      startedAt: Date.UTC(2026, 4, 15, 12),
      endedAt,
      source: "auto",
      stream: null,
      links: [],
    });
    const date: string = new Date(Date.UTC(2026, 4, 15, 12)).toLocaleDateString("en");
    const html: string = part(stateOf(onGrid), [
      { ...topics[0], onStream: { live: false, ranges: [range(1)], answered: 3, total: 5 } },
      { ...topics[1], onStream: { live: true, ranges: [range(1), range(null)], answered: 0, total: 2 } },
      // Only a comment of the topic has a range.
      { ...topics[2], onStream: { live: false, ranges: [], answered: 1, total: 2 } },
      { ...topics[3], onStream: { live: false, ranges: [], answered: 0, total: 0 } },
      topics[4],
    ]);
    const badges: string[] = [...html.matchAll(/data-live-topic-stream="(\w+)">(?:<svg.*?<\/svg>)?([^<]*)</g)].map(
      (match: RegExpMatchArray): string => `${match[1]}: ${match[2]}`,
    );
    expect(badges).toEqual([`done: Discussed ${date} · 3 answered`, "live: On stream now", "done: 1 answered"]);
  });

  it("leaves out the topics whose comments all have an answer, but not the topic of the layer", (): void => {
    const onStream = (answered: number, total: number) => ({ live: false, ranges: [], answered, total });
    const list: OverlayData["topics"] = [
      { ...topics[0], onStream: onStream(2, 2) },
      { ...topics[1], onStream: onStream(1, 2) },
      // A topic without comments has nothing answered.
      { ...topics[2], onStream: onStream(0, 0) },
      topics[3],
    ];
    const ids = (html: string): string[] =>
      [...html.matchAll(/data-live-topic="(\w+)"/g)].map((match: RegExpMatchArray): string => match[1]);
    expect(ids(part(stateOf(onGrid), list))).toEqual(["t2", "t3", "t4"]);
    const layers: OverlayLayers = layersWith({ topic: { ...onGrid.items.topic, ref: "t1", enabled: false } });
    expect(ids(part(stateOf(layers), list))).toEqual(["t1", "t2", "t3", "t4"]);
    // "Show answered" is off at the start and brings the answered topics back.
    expect(part(stateOf(onGrid), list)).toContain(
      '<label class="tl-show-answered"><input type="checkbox" data-live-show-answered="true"/><span>Show answered topics and comments</span></label>',
    );
    const done: string = part(stateOf(onGrid), [list[0]]);
    expect(done).toContain("All topics are answered.");
    expect(done).toContain("data-live-show-answered");
    expect(part(stateOf(onGrid), [])).not.toContain("data-live-show-answered");
  });

  it("shows a topic in the language of the owner, and links the topic board beside the title", (): void => {
    const html: string = part(stateOf(onGrid), [{ ...topics[0], likes: 1 }, topics[1]], { t1: "Translated 1" });
    expect(html).toContain("From Viewer 1 · 1 like<");
    expect(html).toContain('<span class="tl-title">Translated 1</span>');
    expect(html).toContain('aria-label="Feature on stream: Translated 1"');
    expect(html).not.toContain(">Topic 1<");
    expect(html).toContain('<span class="tl-title">Topic 2</span>');
    expect(html).toMatch(
      /<div class="tl-part-head"><h2[^>]*>Topics from your viewers<\/h2><a class="text-link" href="\/@host\?view=topics">/,
    );
  });

  it("gives the button of each topic the class of the common width", (): void => {
    const layers: OverlayLayers = layersWith({ topic: { ...onGrid.items.topic, ref: "t2" } });
    const html: string = part(stateOf(layers));
    // One button for each row, also for the topic on air: the styles give this class one width.
    expect(html.match(/<button type="button" class="tl-action"/g)).toHaveLength(LIVE_TOPICS);
    expect(html.match(/<button/g)).toHaveLength(LIVE_TOPICS);
    expect(html).not.toContain("small-button");
  });

  it("marks the topic on air in the output that the editor does not show", (): void => {
    const layers: OverlayLayers = layersWith({ topic: { ...onGrid.items.topic, ref: "t2" } }, otherOutput);
    const html: string = part(stateOf(layers));
    expect(html).toContain('aria-label="Take off air: Topic 2"');
    expect(html).toContain('aria-label="Feature on stream: Topic 1"');
    expect(html).not.toContain("data-live-not-on-grid");
  });

  it("has no buttons without a place for the topic layer, and says when no topic exists", (): void => {
    const html: string = part(stateOf(DEFAULT_LAYERS));
    expect(html).not.toContain("<button");
    expect(html).toContain("The Topic layer is not on the grid, so it cannot show on stream.");
    const none: string = part(stateOf(DEFAULT_LAYERS), []);
    expect(none).toContain("No topics yet.");
    expect(none).not.toContain("data-live-not-on-grid");
  });
});

describe("message banner", (): void => {
  const NOW = 1_800_000_000_000;
  function part(state: OverlayState): string {
    return renderToStaticMarkup(createElement(LiveMessage, { state, now: NOW, busy: false, send }));
  }

  it("offers to put a draft on stream, and not an empty text", (): void => {
    const draft: string = part(
      stateOf(layersWith({ message: { ...onGrid.items.message, enabled: false } }), { message: "BRB" }),
    );
    expect(draft).toContain('value="BRB"');
    expect(draft).toContain("Off air");
    expect(draft).toContain("Put on stream");
    expect(draft).not.toContain("Take off air");
    expect(draft).toMatch(/<button type="submit"[^>]*data-live-message-show="true">/);
    const empty: string = part(stateOf(layersWith({ message: { ...onGrid.items.message, enabled: false } })));
    expect(empty).toMatch(/<button type="submit"[^>]*disabled=""/);
  });

  it("takes no edit while a save runs, so the form that the save puts here drops none", (): void => {
    const state: OverlayState = stateOf(onGrid, { message: "BRB" });
    const saving: string = renderToStaticMarkup(createElement(LiveMessage, { state, now: NOW, busy: true, send }));
    expect(saving).toMatch(/<input[^>]*readOnly=""[^>]*data-live-message="true"/);
    expect(saving.match(/<button type="button" aria-pressed="(?:true|false)" disabled=""/g)).toHaveLength(2);
    expect(part(state)).not.toContain("readOnly");
  });

  it("offers an update and the way off air for a banner on stream", (): void => {
    const html: string = part(stateOf(onGrid, { message: "BRB", messageStyle: "hype" }));
    expect(html).toContain("On air");
    expect(html).toContain("Update on stream");
    expect(html).toContain("Take off air");
    // Nothing changed yet, so there is nothing to update.
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""/);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Hype/);
  });

  it("shows the time that a banner on stream has left, from the end that the server keeps", (): void => {
    const html: string = part(
      stateOf(onGrid, { message: "BRB", messageHideAfter: 30, messageUntil: NOW + 30_000 }),
    );
    expect(html).toContain('data-live-message-state="on"');
    expect(html).toMatch(/data-live-message-left="true">Hides in 0:30</);
    expect(html).toContain('data-live-message-hide="30"');
    expect(html).not.toContain("data-live-message-custom");
    // A banner that stays has no time.
    expect(part(stateOf(onGrid, { message: "BRB" }))).not.toContain("data-live-message-left");
  });

  it("shows a banner as off air after its time, and offers to put it on stream again", (): void => {
    const html: string = part(stateOf(onGrid, { message: "BRB", messageHideAfter: 30, messageUntil: NOW - 1 }));
    expect(html).toContain('data-live-message-state="off"');
    expect(html).toContain("The time ended: the banner is off stream");
    expect(html).toContain("Put on stream");
    expect(html).not.toContain("Take off air");
    expect(html).toMatch(/<button type="submit" class="tl-action" data-live-message-show="true">/);
  });

  it("shows a time that is not in the list in the field of the custom time, in its largest whole unit", (): void => {
    const seconds: string = part(stateOf(onGrid, { message: "BRB", messageHideAfter: 90 }));
    expect(seconds).toMatch(/<input[^>]*data-live-message-amount="true" value="90"/);
    expect(seconds).toContain('data-live-message-hide="90"');
    expect(seconds).toContain('data-live-message-range="hint"');
    expect(seconds).toContain("From 5 seconds to 24 hours.");
    const hours: string = part(stateOf(onGrid, { message: "BRB", messageHideAfter: 7200 }));
    expect(hours).toMatch(/<input[^>]*data-live-message-amount="true" value="2"/);
    expect(hours).toContain('data-live-message-hide="7200"');
  });

  it("names the limits as an error for a custom time outside them, and does not send it", (): void => {
    const html: string = part(
      stateOf(layersWith({ message: { ...onGrid.items.message, enabled: false } }), {
        message: "BRB",
        messageHideAfter: 3,
      }),
    );
    expect(html).toContain('data-live-message-hide="invalid"');
    expect(html).toMatch(/role="alert" data-live-message-range="invalid">Enter a whole number from 5 seconds to 24 hours\.</);
    expect(html).toMatch(/<input[^>]*aria-invalid="true"[^>]*data-live-message-amount="true"/);
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""/);
  });

  it("takes a typed time only as a whole number from 5 seconds to 24 hours, and changes no value", (): void => {
    expect(typedSeconds("5", 1)).toBe(5);
    expect(typedSeconds(" 45 ", 1)).toBe(45);
    expect(typedSeconds("86400", 1)).toBe(86_400);
    expect(typedSeconds("1440", 60)).toBe(86_400);
    expect(typedSeconds("24", 3600)).toBe(86_400);
    for (const [amount, unit] of [
      ["4", 1],
      ["0", 1],
      ["0", 60],
      ["86401", 1],
      ["1441", 60],
      ["25", 3600],
      ["1.5", 60],
      ["-5", 1],
      ["5s", 1],
      ["1e2", 1],
      ["", 1],
    ] as const)
      expect(typedSeconds(amount, unit), `${amount} x ${unit}`).toBeNull();
  });

  it("gives its buttons the class of the buttons that feature a topic, after the state", (): void => {
    const draft: string = part(
      stateOf(layersWith({ message: { ...onGrid.items.message, enabled: false } }), { message: "BRB" }),
    );
    // The state is first in the row, and the styles put the buttons at the end of the row.
    expect(draft).toMatch(
      /<div class="tl-actions tl-air-row" data-live-message-state="off"><span class="tl-state">Off air<\/span><button type="submit" class="tl-action"/,
    );
    expect(draft.match(/class="tl-action"/g)).toHaveLength(1);
    const onAir: string = part(stateOf(onGrid, { message: "BRB" }));
    expect(onAir.match(/class="tl-action"/g)).toHaveLength(2);
    expect(onAir.indexOf("data-live-message-show")).toBeLessThan(onAir.indexOf("data-live-message-off"));
    expect(onAir).not.toContain("small-button");
  });

  it("counts a banner on the grid of the output that the editor does not show as on stream", (): void => {
    const html: string = part(stateOf(otherOutput, { message: "BRB" }));
    expect(html).toContain("On air");
    expect(html).toContain("Take off air");
    expect(html).not.toContain("is not on the grid");
  });

  it("says when the banner is not on the grid", (): void => {
    const html: string = part(stateOf(DEFAULT_LAYERS, { message: "BRB" }));
    expect(html).toContain("The Message banner layer is not on the grid");
    expect(html).not.toContain("Put on stream");
  });
});

describe("chat panel", (): void => {
  function part(status: ActivityFeed["status"], delivers: boolean): string {
    return renderToStaticMarkup(createElement(LiveChat, { feed: { ...feed, status }, delivers, hideCommands: true }));
  }

  it("starts empty and following, with each platform shown", (): void => {
    const html: string = part("live", true);
    expect(html).toContain('role="log"');
    expect(html).toContain("No messages yet.");
    expect(html).toContain("Pause chat");
    expect(html).not.toContain("Jump to latest");
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(3);
    // Each platform is its own toggle with the platform icon, not one segmented control.
    expect(
      html.match(/<button type="button" class="tl-toggle" aria-pressed="true" data-chat-filter="\w+"><svg/g),
    ).toHaveLength(3);
    expect(html).not.toContain('class="seg"');
    expect(html).not.toContain("data-chat-feed");
    expect(html).not.toContain("data-chat-no-channel");
  });

  it("tells a feed that is not live and a page without a channel that delivers chat", (): void => {
    expect(part("connecting", true)).toContain("Connecting to chat…");
    expect(part("reconnecting", true)).toContain("Chat disconnected, retrying…");
    expect(part("refused", true)).toContain("Chat is not available right now.");
    expect(part("off", true)).toContain("Chat is not available right now.");
    const none: string = part("live", false);
    expect(none).toContain("No channel delivers chat right now.");
    expect(none).toContain('href="/tools?view=channels"');
  });
});

describe("full-screen chat", (): void => {
  const row: LiveChatRow = {
    kind: "chat",
    id: "twitch:m1",
    seq: 1,
    platform: "twitch",
    messageId: "m1",
    userId: "u1",
    own: false,
    name: "Viewer 1",
    badges: [],
    fragments: [{ type: "text", text: "hello" }],
    truncated: false,
    receivedAt: 1,
    removed: false,
    command: false,
    flag: null,
  };
  const nothing = (): void => undefined;

  function model(more: Partial<ChatModel> = {}): ChatModel {
    return {
      rows: [row],
      paused: false,
      waiting: 0,
      pause: nothing,
      jump: nothing,
      hidden: new Set(),
      toggle: nothing,
      list: nothing,
      scrolled: nothing,
      status: "live",
      ...more,
    };
  }

  function view(more: Partial<Parameters<typeof FullChatView>[0]> = {}): string {
    return renderToStaticMarkup(
      createElement(FullChatView, {
        chat: model(),
        delivers: true,
        onAir: null,
        wake: "on",
        step: 2,
        onStep: nothing,
        onExit: nothing,
        ...more,
      }),
    );
  }

  it("has Exit, the text sizes, the platform buttons, the pause and the chat at the selected size", (): void => {
    const html: string = view();
    expect(html).toContain("Exit");
    expect(html).toContain('aria-label="Smaller text"');
    expect(html).toContain('aria-label="Larger text"');
    expect(html.match(/data-chat-filter=/g)).toHaveLength(3);
    expect(html).toContain("Pause chat");
    expect(html).toContain("hello");
    expect(html).toContain("font-size:1.25rem");
    expect(html).not.toContain("data-chat-wake");
    expect(html).not.toContain("data-chat-on-air");
  });

  it("has a moderation button only on a viewer message of a moderated platform that is not removed", (): void => {
    const rows: LiveChatRow[] = [
      row,
      { ...row, id: "twitch:m2", messageId: "m2", own: true, name: "Host" },
      { ...row, id: "twitch:m3", messageId: "m3", removed: true, fragments: [] },
      { ...row, id: "kick:m4", platform: "kick", messageId: "m4" },
    ];
    expect(view({ chat: model({ rows }) })).not.toContain("data-chat-mod-open");
    const html: string = view({ chat: model({ rows }), moderated: new Set(["twitch"]) });
    expect(html.match(/data-chat-mod-open/g)).toHaveLength(1);
    expect(html).toContain('aria-expanded="false" aria-label="Moderate the message of Viewer 1"');
    // The bar opens on a click only.
    expect(html).not.toContain("data-chat-mod=");
  });

  it("has Delete, the timeout lengths with Time out, Ban and Close in the moderation bar", (): void => {
    const html: string = renderToStaticMarkup(createElement(ModerationBar, { row, onClose: nothing }));
    expect(html).toContain('<legend class="sr-only">Moderation of the message of Viewer 1</legend>');
    expect(html).toContain(">Delete message</button>");
    expect(html.match(/<option value="(60|600|3600|86400)"/g)).toHaveLength(4);
    expect(html).toContain('<option value="600" selected="">10 minutes</option>');
    expect(html).toContain(">24 hours</option>");
    expect(html).toContain(">Time out</button>");
    expect(html).toContain('class="small-button danger">Ban</button>');
    expect(html).toContain(">Close</button>");
    expect(html).not.toContain('role="alert"');
  });

  it("stops the text size buttons at the smallest and the largest size", (): void => {
    expect(view({ step: 0 })).toMatch(/aria-label="Smaller text" disabled=""/);
    expect(view({ step: 0 })).not.toMatch(/aria-label="Larger text" disabled=""/);
    expect(view({ step: 4 })).toMatch(/aria-label="Larger text" disabled=""/);
    expect(view({ step: 4 })).toContain("font-size:2rem");
  });

  it("shows the item on stream in one line, the count of a paused chat, and how to keep the screen on", (): void => {
    const html: string = view({
      onAir: "Tea or coffee",
      chat: model({ paused: true, waiting: 4 }),
      wake: "unsupported",
    });
    expect(html).toContain("On air: Tea or coffee");
    expect(html).toContain("Chat paused. New messages: 4");
    expect(html).toContain("Jump to latest");
    expect(html).toContain("This browser cannot keep the screen on.");
    expect(view({ wake: "off" })).toContain('data-chat-wake="off"');
    expect(view({ delivers: false })).toContain("No channel delivers chat right now.");
  });

  it("names what is on stream: the poll, else the topic, else the message banner", (): void => {
    const topics = [topic(1)];
    const state: OverlayState = stateOf(layersWith({ topic: { ...onGrid.items.topic, ref: "t1" } }), {
      message: "BRB",
    });
    const scene: OverlayScene = sceneOf(state, { data: { ...data, topics } });
    expect(onAirTitle(scene, state.layers)).toBe("Poll p1");
    const noPoll: OverlayLayers = layersWith({ poll: { ...onGrid.items.poll, enabled: false } }, state.layers);
    expect(onAirTitle(scene, noPoll)).toBe("Topic 1");
    const noTopic: OverlayLayers = layersWith({ topic: { ...onGrid.items.topic, enabled: false } }, noPoll);
    expect(onAirTitle(scene, noTopic)).toBe("BRB");
    expect(onAirTitle(sceneOf(stateOf(noTopic)), noTopic)).toBeNull();
    expect(onAirTitle(scene, DEFAULT_LAYERS)).toBeNull();
    // The content of each output is on stream, also of the output that the editor does not show.
    const vertical: OverlayLayers = {
      ...state.layers,
      cells: { horizontal: emptyCells(), vertical: state.layers.cells.horizontal },
    };
    expect(vertical.orientation).toBe("horizontal");
    expect(onAirTitle(scene, vertical)).toBe("Poll p1");
    expect(onAirTitle(scene, layersWith({ poll: { ...onGrid.items.poll, enabled: false } }, vertical))).toBe("Topic 1");
  });

  it("offers the full-screen view from the chat part when the page can open it", (): void => {
    const part = (more: Partial<Parameters<typeof LiveChat>[0]>): string =>
      renderToStaticMarkup(createElement(LiveChat, { feed, delivers: true, hideCommands: true, ...more }));
    expect(part({})).not.toContain("Open chat full screen");
    expect(part({ onFull: nothing })).toContain("Open chat full screen");
    // While the view is open, the page under it has no list.
    expect(part({ onFull: nothing, full: true })).not.toContain('role="log"');
    expect(part({ onFull: nothing, full: false })).toContain('role="log"');
  });
});

describe("support events in the chat", (): void => {
  function supportRow(event: LiveSupportRow["event"], more: Partial<LiveSupportRow> = {}): LiveSupportRow {
    return {
      kind: "support",
      id: `twitch:${event}`,
      seq: 1,
      event,
      platform: "twitch",
      name: "Viewer 1",
      amount: null,
      currency: null,
      text: null,
      receivedAt: 1,
      ...more,
    };
  }
  const line = (event: LiveSupportRow["event"], more: Partial<LiveSupportRow> = {}): string =>
    supportLine(supportRow(event, more));
  const nothing = (): void => undefined;

  afterEach((): void => {
    setLocaleSource((): Locale => DEFAULT_LOCALE);
  });

  it("says what each kind is, with its amount", (): void => {
    expect(line("follow")).toBe("followed");
    expect(line("subscription", { amount: 1 })).toBe("subscribed");
    expect(line("subscription", { amount: 14 })).toBe("subscribed for 14 months");
    expect(line("membership", { amount: 1 })).toBe("became a member");
    expect(line("membership", { amount: 2 })).toBe("member for 2 months");
    expect(line("gift", { amount: 1 })).toBe("gave 1 subscription");
    expect(line("gift", { amount: 5, platform: "kick" })).toBe("gave 5 subscriptions");
    expect(line("gift", { amount: 5, platform: "youtube" })).toBe("gave 5 memberships");
    expect(line("raid", { amount: 1200 })).toBe("raid with 1,200 viewers");
    expect(line("bits", { amount: 100 })).toBe("100 Bits");
    expect(line("bits", { amount: 1 })).toBe("1 Bit");
    expect(line("kicks", { amount: 50 })).toBe("50 KICKs");
    expect(line("reactions", { amount: 3 })).toBe("3 reactions");
    // The credit of a topic has no amount: the text of the row is the title of the topic.
    expect(line("topic", { amount: null, platform: "direct" })).toBe("topic on stream");
  });

  it("shows money in its currency, from micros", (): void => {
    expect(line("super_chat", { amount: 5_000_000, currency: "USD" })).toBe("Super Chat: $5.00");
    expect(line("super_sticker", { amount: 1_990_000, currency: "EUR" })).toBe("Super Sticker: €1.99");
    expect(line("tip", { amount: 500_000_000, currency: "JPY", platform: "direct" })).toBe("tip: ¥500");
    // An event without a currency is not valid in the feed. Its amount still shows as a number.
    expect(line("tip", { amount: 2_500_000 })).toBe("tip: 2.5");
  });

  it("has a line for each kind of support event", (): void => {
    const lines: string[] = SUPPORT_KINDS.map((kind) => line(kind, { amount: 2_000_000, currency: "USD" }));
    expect(new Set(lines).size).toBe(SUPPORT_KINDS.length);
    for (const text of lines) expect(text).not.toBe("");
  });

  it("follows the plural rules and the money format of the language", async (): Promise<void> => {
    await Promise.all([loadCatalog("ru"), loadCatalog("de")]);
    setLocaleSource((): Locale => "ru");
    expect(line("gift", { amount: 1 })).toBe("дарит 1 подписку");
    expect(line("gift", { amount: 3 })).toBe("дарит 3 подписки");
    expect(line("gift", { amount: 5 })).toBe("дарит 5 подписок");
    setLocaleSource((): Locale => "de");
    expect(line("super_chat", { amount: 5_000_000, currency: "EUR" })).toBe("Super Chat: 5,00\u00a0€");
  });

  it("shows a support row with the platform, the supporter, the line and the text as text", (): void => {
    const rows: LiveSupportRow[] = [
      supportRow("bits", { id: "twitch:d1", name: null, amount: 100, text: "<b>gg</b>" }),
      supportRow("follow", { id: "kick:d2", seq: 2, platform: "kick" }),
      supportRow("tip", { id: "direct:d3", seq: 3, platform: "direct", amount: 3_000_000, currency: "USD" }),
    ];
    const html: string = renderToStaticMarkup(
      createElement(FullChatView, {
        chat: {
          rows,
          paused: false,
          waiting: 0,
          pause: nothing,
          jump: nothing,
          hidden: new Set<ActivityPlatform>(),
          toggle: nothing,
          list: nothing,
          scrolled: nothing,
          status: "live",
        },
        delivers: true,
        onAir: null,
        wake: "on",
        step: 2,
        onStep: nothing,
        onExit: nothing,
      }),
    );
    const items: string[] = html.split("<li ").slice(1);
    expect(items).toHaveLength(3);
    expect(items[0]).toContain('class="tl-chat-row tl-support" data-chat-row="support:twitch:d1" data-support="bits"');
    expect(items[0]).toContain('<span class="sr-only">Twitch </span>');
    expect(items[0]).toContain("<bdi>Anonymous</bdi>");
    expect(items[0]).toContain('<span class="tl-support-line">100 Bits</span>');
    // The text of the supporter is untrusted: it is text, never markup.
    expect(items[0]).toContain('<span class="tl-chat-text" dir="auto">&lt;b&gt;gg&lt;/b&gt;</span>');
    expect(items[1]).toContain('data-platform="kick"');
    expect(items[1]).toContain("<bdi>Viewer 1</bdi>");
    expect(items[1]).toContain('<span class="tl-support-line">followed</span>');
    expect(items[1]).not.toContain("tl-chat-text");
    // A direct tip is from no platform: it has no platform icon.
    expect(items[2]).toContain('data-platform="direct"');
    expect(items[2]).not.toContain("sr-only");
    expect(items[2]).toContain("icon-heart");
  });
});

describe("Live section", (): void => {
  const connection = { displayName: "host", code: null, connectedAt: 1, lastEventAt: null, updatedAt: 1 };
  const channels: ChannelView[] = [
    {
      platform: "twitch",
      available: true,
      connection: { ...connection, status: "active" },
      support: false,
      posting: "off",
      moderation: "off",
    },
    {
      platform: "youtube",
      available: true,
      connection: { ...connection, status: "error" },
      support: false,
      posting: "off",
      moderation: "off",
    },
    { platform: "kick", available: true, connection: null, support: false, posting: "off", moderation: "off" },
  ];

  function section(more: Partial<Parameters<typeof LiveSection>[0]> = {}): string {
    const state: OverlayState = stateOf(onGrid);
    return renderToStaticMarkup(
      createElement(LiveSection, {
        initial: state,
        scene: sceneOf(state),
        channels,
        hasOverlayKey: { horizontal: true, vertical: false },
        hasDockKey: false,
        layouts: EMPTY_LAYOUTS,
        ...more,
      }),
    );
  }

  it("tells the health of each channel and the state of OBS in words", (): void => {
    const html: string = section({ sources: { count: 2, seenAt: 900 } });
    // One line: the name and an icon for each, and the words in the tooltip and for screen readers.
    expect(html).toContain('<span class="ch-state" data-state="healthy" title="Twitch: connected"><svg');
    expect(html).toContain('data-state="attention" title="YouTube: needs attention. This channel has a problem.');
    expect(html).toContain('data-state="none" title="Kick: not connected"');
    expect(html).toContain('<span class="ch-state" data-state="healthy" title="OBS is connected: 2 sources.');
    expect(html).toContain("Twitch: connected");
    expect(html).toContain("YouTube: needs attention.");
    expect(html).toContain("This channel has a problem. Reconnect to try again.");
    expect(html).toContain("Kick: not connected");
    expect(html).toContain("OBS is connected: 2 sources.");
    expect(section()).toContain("The state of OBS shows when live updates connect.");
  });

  it("shows in the picture only the votes that the viewers see on stream", (): void => {
    const picture = (shown: OverlayPoll): string => {
      const state: OverlayState = stateOf(onGrid, { showResults: true });
      const html: string = section({ initial: state, scene: sceneOf(state, { polls: [shown] }) });
      return html.split('data-live-part="stream"')[1].split('data-live-part="chat"')[0];
    };
    const yesNo: OverlayPoll = poll("p1", { kind: "binary", options: ["Yes", "No"] });
    // A Yes/No poll before the reveal: OBS gets no counts, so the picture has no result bars.
    expect(picture(yesNo)).toContain("data-overlay-poll");
    expect(picture(yesNo)).not.toContain('class="fill"');
    // After the reveal, and for a poll with options, the viewers see the result.
    expect(picture({ ...yesNo, revealed: true })).toContain('class="fill"');
    expect(picture(poll("p1"))).toContain('class="fill"');
  });

  it("has each part: the status, the studio, the chat and the activity", (): void => {
    const html: string = section();
    const parts: string[] = [...html.matchAll(/data-live-part="([a-z]+)"/g)].map((match): string => match[1]);
    expect(parts).toEqual(["status", "stream", "chat", "activity"]);
    expect(html).not.toContain("ov-conn");
    // The studio is the composition editor: the toolbar, the layer band, the grid and the details panel.
    const studio: string = html.split('data-live-part="stream"')[1].split('data-live-part="chat"')[0];
    expect(studio).toMatch(/^ data-composition-editor="true"><div class="ov-comp-bar" data-comp-toolbar="true"><h2/);
    expect(studio).toContain(">On stream</h2>");
    expect(studio).toContain("data-comp-palette");
    expect(studio).toContain("data-comp-grid");
    expect(studio).toContain("Changes go live right away");
    // No layer is selected at the start: the details panel says so, and it has no live controls.
    expect(studio).toContain('data-comp-props=""');
    expect(studio).toContain("No layer selected");
    expect(studio).not.toContain("data-live-poll-title");
    // The chat and the activity list are side by side after the studio.
    expect(html).toMatch(/<div class="tl-feed"><section[^>]*data-live-part="chat"/);
    expect(html.split('data-live-part="activity"')[1]).toMatch(/^><h2[^>]*>Activity<\/h2>/);
  });

  it("has OBS setup closed at the end of the status line, with the links for OBS in the page", (): void => {
    const html: string = section();
    const status: string = html.split('data-live-part="status"')[1].split('data-live-part="stream"')[0];
    const toggle: string = /<button[^>]*data-obs-setup[^>]*>.*?<\/button>/.exec(status)?.[0] ?? "";
    expect(toggle).toContain('aria-expanded="false"');
    expect(toggle).toContain("OBS setup");
    const panel: string = /aria-controls="([^"]+)"/.exec(toggle)?.[1] ?? "";
    expect(status).toContain(`<div class="tl-obs" id="${panel}" hidden="" data-obs-panel="true">`);
    // The link to Channels is before the button.
    expect(status.indexOf('href="/tools?view=channels"')).toBeLessThan(status.indexOf("data-obs-setup"));
    // The steps: the two outputs, then the dock. No link is in the page before the owner asks for it.
    expect(status).toContain('data-step="obs"');
    expect([...status.matchAll(/<span class="ov-step-num">(\d)<\/span>/g)].map((match): string => match[1])).toEqual([
      "1",
      "2",
      "3",
    ]);
    expect(status).not.toContain("data-ov-url");
  });

  it("names the tab, OBS setup and the lock in each language", async (): Promise<void> => {
    await Promise.all(LOCALES.map((locale: Locale) => loadCatalog(locale)));
    const names: Set<string> = new Set();
    try {
      for (const locale of LOCALES) {
        setLocaleSource((): Locale => locale);
        const html: string = section();
        const setup: string = /data-obs-setup="true"><svg.*?<\/svg>([^<]+)</.exec(html)?.[1] ?? "";
        const lock: string = /aria-label="([^"]+)"[^>]*data-comp-lock="true"/.exec(html)?.[1] ?? "";
        for (const name of [setup, lock]) {
          expect(name, locale).not.toBe("");
          expect(name, locale).not.toContain("!");
        }
        names.add(`${setup}|${lock}`);
      }
    } finally {
      setLocaleSource((): Locale => DEFAULT_LOCALE);
    }
    // Each language has its own text: no catalog has the English text as a placeholder.
    expect(names.size).toBe(LOCALES.length);
  });

  it("starts with the layout open for changes: the lock is not pressed, and the grid lines show", (): void => {
    const html: string = section();
    expect(html).toMatch(/<button[^>]*aria-pressed="false" data-comp-lock="true">/);
    expect(html).toContain('class="ov-grid-lines"');
    expect(html).not.toContain("data-locked");
  });

  it("shows the state of each layer in the layer band", (): void => {
    const air: OverlayLayers = layersWith({
      poll: { ...onGrid.items.poll, enabled: true },
      message: { ...onGrid.items.message, enabled: true },
    });
    const html: string = section({ initial: stateOf(air, { message: "BRB" }) });
    const chip = (layer: string): string =>
      new RegExp(`<button[^>]*data-comp-layer="${layer}"[^>]*>.*?</button>`).exec(html)?.[0] ?? "";
    expect(chip("poll")).toContain('data-placed="true"');
    expect(chip("poll")).toContain('<span class="ov-palette-summary" data-comp-summary="true">3 votes</span>');
    expect(chip("message")).toContain('data-comp-summary="true">On air</span>');
    // A layer off the grid has no dot and no state.
    expect(chip("chat")).toMatch(/<span aria-hidden="true">\+<\/span>/);
    expect(chip("chat")).not.toContain("data-comp-summary");
    expect(chip("goal")).not.toContain("data-comp-summary");
  });

  it("marks the window of the camera frame in the picture", (): void => {
    const framed: OverlayLayers = {
      ...onGrid,
      camera: { ...DEFAULT_LAYERS.camera, enabled: true },
      cells: { ...onGrid.cells, horizontal: { ...onGrid.cells.horizontal, camera: { c: 20, r: 12, w: 12, h: 6 } } },
    };
    expect(section({ initial: stateOf(framed) })).toContain("Your OBS camera shows here");
  });

  it("says that live updates are away, and offers a reconnect when the page stopped trying", (): void => {
    expect(section({ connected: false })).toContain("Overlay disconnected, retrying…");
    const offline: string = section({ connected: false, reconnect: (): void => undefined });
    expect(offline).toContain("Live updates offline.");
    expect(offline).toContain("Reconnect");
  });

  it("leaves out a platform that this site does not offer", (): void => {
    const off: ChannelView[] = [
      {
        platform: "kick",
        available: false,
        connection: { ...connection, status: "active" },
        support: false,
        posting: "off",
        moderation: "off",
      },
    ];
    expect(section({ channels: off })).not.toContain("Kick:");
  });
});

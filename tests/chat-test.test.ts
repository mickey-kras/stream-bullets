import { describe, expect, it } from "vitest";
import type { ActivityEvent } from "../app/lib/activity";
import { TEST_ALERTS } from "../app/lib/alerts";
import {
  CHAT_TEST_MS,
  CHAT_TEST_SCRIPT,
  TEST_ALERT_STEP_MS,
  chatTestLeft,
  chatTestScript,
  testAlert,
  testGoal,
} from "../app/lib/chat-test";
import { DEFAULT_LAYERS, emptyCells, testable, type OverlayLayers } from "../app/lib/overlay-layers";
import { CHARACTERS_TEST_MS } from "../app/lib/playground/constants";
import type { OverlayScene } from "../app/components/overlay/overlay-stage";
import { overlayPoll } from "../app/components/overlay/overlay-stage";
import { testScene, testSource } from "../app/components/overlay/test-scene";

describe("chat test", () => {
  it("runs one minute and reads a past or missing end time as off", () => {
    expect(CHAT_TEST_MS).toBe(60_000);
    expect(chatTestLeft(10_000, 4_000)).toBe(6_000);
    expect(chatTestLeft(10_000, 10_000)).toBe(0);
    expect(chatTestLeft(10_000, 12_000)).toBe(0);
    expect(chatTestLeft(0, 12_000)).toBe(0);
    // An end time further away than one test never runs longer than one test.
    expect(chatTestLeft(10_000_000, 0)).toBe(CHAT_TEST_MS);
  });

  it("plays chat from all three platforms, a deleted message and a timeout of shown messages", () => {
    const chats = CHAT_TEST_SCRIPT.filter((event: ActivityEvent) => event.kind === "chat");
    expect(new Set(chats.map((event) => event.platform))).toEqual(new Set(["twitch", "youtube", "kick"]));
    const removal = CHAT_TEST_SCRIPT.find((event: ActivityEvent) => event.kind === "delete");
    const timeout = CHAT_TEST_SCRIPT.find((event: ActivityEvent) => event.kind === "ban");
    if (removal?.kind !== "delete" || timeout?.kind !== "ban") throw new Error("The script needs a delete and a ban.");
    expect(chats.some((event) => event.messageId === removal.messageId && event.platform === removal.platform)).toBe(
      true,
    );
    expect(chats.some((event) => event.user.id === timeout.userId && event.platform === timeout.platform)).toBe(true);
    // A timeout, not a permanent ban: the player adds the send time.
    expect(timeout.until).toBeGreaterThan(0);
    // Each event of a deleted or timed-out message comes before its moderation event.
    expect(CHAT_TEST_SCRIPT.indexOf(removal)).toBeGreaterThan(
      CHAT_TEST_SCRIPT.findIndex((event) => event.kind === "chat" && event.messageId === removal.messageId),
    );
    expect(CHAT_TEST_SCRIPT.at(-1)).toBe(timeout);
  });

  it("plays only the events of the platform of an output that shows one platform", () => {
    expect(chatTestScript(null)).toBe(CHAT_TEST_SCRIPT);
    const twitch = chatTestScript("twitch");
    expect(twitch.some((event: ActivityEvent) => event.kind === "chat")).toBe(true);
    expect(new Set(twitch.map((event: ActivityEvent) => event.platform))).toEqual(new Set(["twitch"]));
    // The events keep the order of the script.
    expect(twitch).toEqual(CHAT_TEST_SCRIPT.filter((event: ActivityEvent) => event.platform === "twitch"));
  });
});

describe("test of the other layers", () => {
  it("runs the characters test for the same time", () => {
    expect(CHARACTERS_TEST_MS).toBe(CHAT_TEST_MS);
  });

  it("needs a layer other than the camera frame on stream in an output", () => {
    const off: OverlayLayers = { ...DEFAULT_LAYERS, cells: { horizontal: emptyCells(), vertical: emptyCells() } };
    expect(testable(off)).toBe(false);
    const cell = { c: 0, r: 0, w: 6, h: 4 };
    const camera: OverlayLayers = {
      ...off,
      camera: { ...off.camera, enabled: true },
      cells: { ...off.cells, horizontal: { ...emptyCells(), camera: cell } },
    };
    expect(testable(camera)).toBe(false);
    // The goal is on stream only in the output that the editor does not show.
    const goal: OverlayLayers = {
      ...off,
      goal: { ...off.goal, enabled: true },
      cells: { ...off.cells, vertical: { ...emptyCells(), goal: cell } },
    };
    expect(testable(goal)).toBe(true);
    expect(testable({ ...goal, goal: { ...goal.goal, enabled: false } })).toBe(false);
  });

  it("shows each test alert in turn, with the TEST origin, and fits the test", () => {
    const kinds = TEST_ALERTS.map((_, step: number) => testAlert(step, null));
    expect(kinds.every((alert) => alert?.origin === "test")).toBe(true);
    expect(new Set(kinds.map((alert) => alert?.kind)).size).toBeGreaterThan(5);
    expect(testAlert(TEST_ALERTS.length, null)?.kind).toBe(kinds[0]?.kind);
    // Each step has its own id, so each banner is a new banner.
    expect(new Set(kinds.map((alert) => alert?.id)).size).toBe(TEST_ALERTS.length);
    expect(Math.floor(CHAT_TEST_MS / TEST_ALERT_STEP_MS)).toBeGreaterThanOrEqual(TEST_ALERTS.length - 1);
    // An output for one platform shows the alerts of that platform and what is not from a platform.
    const kick = TEST_ALERTS.map((_, step: number) => testAlert(step, "kick"));
    expect(kick.some((alert) => alert === null)).toBe(true);
    expect(kick.every((alert) => alert === null || alert.platform === "direct")).toBe(true);
  });

  it("counts the goal up to its target and keeps it there", () => {
    const goal = { counts: "follows", target: 25 } as const;
    expect(testGoal(goal, 0)).toEqual({ counts: "follows", value: 0, startedAt: 0 });
    const middle: number = testGoal(goal, 20_000).value;
    expect(middle).toBeGreaterThan(0);
    expect(middle).toBeLessThan(25);
    expect(testGoal(goal, 45_000).value).toBe(25);
    expect(testGoal(goal, CHAT_TEST_MS).value).toBe(25);
  });

  it("gives each content layer a sample, and the votes of the poll come in", () => {
    const scene: OverlayScene = {
      name: "Host",
      handle: "host",
      host: "example.test",
      origin: "https://example.test",
      overlay: { showResults: false, message: "", messageStyle: "hype", messageUntil: 5 },
      polls: [],
      data: { polls: [], topics: [], cards: [], next: null, support: null, topicComment: null },
      now: 1_000,
    };
    const start: OverlayScene = testScene(scene, 0);
    const end: OverlayScene = testScene(scene, CHAT_TEST_MS);
    expect(start.name).toBe("Host");
    const poll = overlayPoll(testSource("poll"), end.polls, end.now);
    expect(poll?.total).toBe(96);
    expect(poll?.counts).toEqual([46, 31, 19]);
    expect(overlayPoll(testSource("poll"), start.polls, start.now)?.total).toBe(0);
    expect(testScene(scene, 30_000).polls[0].total).toBeGreaterThan(0);
    expect(end.overlay.showResults).toBe(true);
    expect(end.overlay.message).not.toBe("");
    expect(end.overlay.messageUntil).toBe(0);
    expect(end.data.topics.map((topic) => topic.id)).toEqual([testSource("topic").ref]);
    expect(end.data.cards.map((card) => card.id)).toEqual([testSource("card").ref]);
    expect(end.data.next?.startsAt).toBeGreaterThan(scene.now);
    for (const layer of ["next", "message", "support"] as const) expect(testSource(layer)).toEqual({ type: layer, ref: null });
  });
});

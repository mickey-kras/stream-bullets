import { describe, expect, it } from "vitest";
import type { PlatformSummary, SessionReport } from "../app/lib/stream-report";
import { BUCKET_MS } from "../app/lib/stream-session";
import {
  audienceTiles,
  historyStart,
  reportPlatforms,
  streamClock,
  streamMinutes,
  supportRows,
  timelineEvents,
  type Tile,
} from "../app/lib/stream-report-view";

/** What the Reports section shows of one report: the tiles, the support, and the timeline. */

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const DAY = 86_400_000;

function platform(changes: Partial<PlatformSummary> = {}): PlatformSummary {
  return {
    chatMessages: 0,
    removedMessages: 0,
    peopleInChat: 0,
    atLeast: false,
    contributors: { total: 0, seenBefore: 0 },
    support: { events: {}, amounts: {}, money: {}, anonymous: 0 },
    ...changes,
  };
}

function report(
  platforms: SessionReport["summary"]["platforms"],
  changes: Partial<SessionReport["timeline"]> = {},
): SessionReport {
  return {
    summary: {
      v: 1,
      startedAt: T0,
      endedAt: T0 + 90 * MINUTE,
      startedBy: "twitch",
      endedBy: "provider",
      title: "Show",
      platforms,
      page: { pollVotes: 7, topicsFeatured: 2, authorsCredited: 1 },
      historySince: T0 - 100 * DAY,
    },
    timeline: {
      v: 1,
      bucketMs: BUCKET_MS,
      start: T0,
      chat: {},
      support: {},
      votes: [],
      intervals: [],
      gaps: [],
      markers: [],
      ...changes,
    },
  };
}

const value = (tiles: Tile[], kind: Tile["kind"]): Tile => tiles.find((tile: Tile) => tile.kind === kind) as Tile;

describe("the tiles of the audience", (): void => {
  it("sum the platforms, keep the split of the chat, and carry at least", (): void => {
    const tiles: Tile[] = audienceTiles(
      report({
        twitch: platform({ chatMessages: 30, peopleInChat: 4, contributors: { total: 5, seenBefore: 2 } }),
        kick: platform({ chatMessages: 10, peopleInChat: 3, atLeast: true, contributors: { total: 3, seenBefore: 1 } }),
      }),
    );
    expect(value(tiles, "chat")).toMatchObject({
      value: 40,
      atLeast: true,
      split: [
        { platform: "twitch", value: 30 },
        { platform: "kick", value: 10 },
      ],
    });
    expect(value(tiles, "people")).toMatchObject({ value: 7, atLeast: true });
    expect(value(tiles, "votes").value).toBe(7);
    expect(value(tiles, "topics").value).toBe(2);
    expect(value(tiles, "firstTime")).toMatchObject({ value: 5, estimate: true, atLeast: true });
    expect(value(tiles, "returning")).toMatchObject({ value: 3, estimate: true });
  });

  it("have no estimate when no platform has a history of people, and say why", (): void => {
    const tiles: Tile[] = audienceTiles(report({ youtube: platform({ contributors: null }) }));
    expect(value(tiles, "firstTime")).toMatchObject({
      value: null,
      unavailable: { notAvailable: "youtube", why: "no_history" },
    });
  });

  it("say at least, and why, when one platform has no history and another has an estimate", (): void => {
    const tiles: Tile[] = audienceTiles(
      report({
        twitch: platform({ contributors: { total: 5, seenBefore: 2 } }),
        kick: platform({ contributors: null }),
      }),
    );
    expect(value(tiles, "firstTime")).toMatchObject({
      value: 3,
      atLeast: true,
      unavailable: { notAvailable: "kick", why: "no_history" },
    });
  });

  it("say where the history starts while it does not cover the look-back time", (): void => {
    const young: SessionReport = report({ twitch: platform() });
    young.summary.historySince = T0 - 10 * DAY;
    expect(historyStart(young)).toBe(T0 - 10 * DAY);
    expect(historyStart(report({ twitch: platform() }))).toBeNull();
    expect(historyStart(report({ twitch: platform({ contributors: null }) }))).toBeNull();
  });
});

describe("the support of each platform", (): void => {
  it("lists the metrics with a value, the money by size, and the anonymous count", (): void => {
    const rows = supportRows(
      report({
        youtube: platform({
          support: {
            events: { super_chat: 3, membership: 1 },
            amounts: {},
            money: { USD: 5_000_000, EUR: 9_000_000 },
            anonymous: 1,
          },
        }),
        twitch: platform({ support: null }),
      }),
    );
    expect(rows.map((row) => row.platform)).toEqual(["twitch", "youtube"]);
    expect(rows[0].unavailable).toEqual({ notAvailable: "twitch", why: "support_not_read" });
    expect(rows[1]).toMatchObject({
      items: [
        { metric: "memberships", value: 1 },
        { metric: "super_chats", value: 3 },
      ],
      money: [
        { currency: "EUR", micros: 9_000_000 },
        { currency: "USD", micros: 5_000_000 },
      ],
      anonymous: 1,
      unavailable: null,
    });
  });
});

describe("the timeline", (): void => {
  it("has the start, the live intervals, the gaps, the topics, and the end in time order", (): void => {
    const detail = {
      endedAt: T0 + 90 * MINUTE,
      endedBy: "provider" as const,
      report: report(
        { twitch: platform(), kick: platform() },
        {
          intervals: [
            { platform: "twitch", from: T0, to: T0 + 90 * MINUTE, endedBy: "provider" },
            { platform: "kick", from: T0 + 10 * MINUTE, to: T0 + 60 * MINUTE, endedBy: "provider" },
          ],
          gaps: [{ platform: "kick", reason: "outage", from: T0 + 20 * MINUTE, to: T0 + 22 * MINUTE + 1 }],
          markers: [{ at: T0 + 30 * MINUTE, kind: "topic" }],
        },
      ),
    };
    expect(timelineEvents(detail)).toEqual([
      { at: T0, kind: "start", platforms: ["twitch"], by: "twitch" },
      { at: T0 + 10 * MINUTE, kind: "live", platform: "kick" },
      { at: T0 + 20 * MINUTE, kind: "gap", platform: "kick", reason: "outage", minutes: 3 },
      { at: T0 + 30 * MINUTE, kind: "topic" },
      { at: T0 + 60 * MINUTE, kind: "offline", platform: "kick" },
      { at: T0 + 90 * MINUTE, kind: "end", by: "provider" },
    ]);
  });

  it("shows a channel that stopped while the stream is still live, and not the open ones", (): void => {
    const detail = {
      endedAt: null,
      endedBy: null,
      report: report(
        { twitch: platform(), kick: platform() },
        {
          // The checkpoint at 50 min: Kick is still live, Twitch stopped at 20 min and is live again from 30 min.
          intervals: [
            { platform: "twitch", from: T0, to: T0 + 20 * MINUTE, endedBy: "provider" },
            { platform: "kick", from: T0, to: T0 + 50 * MINUTE, endedBy: "provider" },
            { platform: "twitch", from: T0 + 30 * MINUTE, to: T0 + 50 * MINUTE, endedBy: "provider" },
          ],
        },
      ),
    };
    expect(timelineEvents(detail)).toEqual([
      { at: T0, kind: "start", platforms: ["twitch", "kick"], by: "twitch" },
      { at: T0 + 20 * MINUTE, kind: "offline", platform: "twitch" },
      { at: T0 + 30 * MINUTE, kind: "live", platform: "twitch" },
    ]);
  });

  it("has no end while the stream is live", (): void => {
    const events = timelineEvents({ endedAt: null, endedBy: null, report: report({}) });
    expect(events).toEqual([{ at: T0, kind: "start", platforms: [], by: "twitch" }]);
  });
});

describe("times", (): void => {
  it("writes the time from the start as h:mm, and the length of a live stream to now", (): void => {
    expect(streamClock(T0 + 125 * MINUTE + 59_000, T0)).toBe("2:05");
    expect(streamClock(T0 - MINUTE, T0)).toBe("0:00");
    expect(streamMinutes({ startedAt: T0, endedAt: T0 + 30 * MINUTE }, T0)).toBe(30);
    expect(streamMinutes({ startedAt: T0, endedAt: null }, T0 + 12 * MINUTE)).toBe(12);
  });

  it("orders the platforms of a report as CHANNEL_PLATFORMS", (): void => {
    expect(reportPlatforms(report({ kick: platform(), twitch: platform() }))).toEqual(["twitch", "kick"]);
  });
});

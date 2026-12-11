import type { ReportViolation } from "./chat-ai-check";
import { CHANNEL_PLATFORMS } from "../../db/enums";
import type { ActivityPlatform } from "./activity";
import type { DirectTipTotals } from "./direct-tips";
import {
  MAX_SESSION_PEOPLE,
  REPORT_CAPABILITIES,
  SUPPORT_METRICS,
  contributorEstimate,
  isNotAvailable,
  metricCell,
  type NotAvailableCell,
  type PlatformSummary,
  type ReportCell,
  type SessionReport,
  type SupportMetric,
} from "./stream-report";
import type { GapReason, SessionEnd, SessionStart, SessionStatus } from "./stream-session";

/**
 * What the Reports section of Streamer tools shows (docs/stream-reports.md): the answers of `/api/stream-reports`,
 * and the tiles, the support, and the timeline of one report. This module is pure. The section translates it.
 */

/** One report in the list of a page. */
export interface ReportListItem {
  id: string;
  status: SessionStatus;
  startedAt: number;
  endedAt: number | null;
  startedBy: SessionStart;
  endedBy: SessionEnd | null;
  eventId: string | null;
  title: string | null;
}

export interface ReportPoll {
  entryId: string;
  title: string;
  votes: number;
}

export interface ReportTopic {
  entryId: string;
  title: string;
  firstFeaturedAt: number;
  times: number;
}

/**
 * One report: the stored summary and timeline, with the polls and the topics of its time, and the direct tips of the
 * tip ledger in its time. `directTips` is null when the page has no tip service and no tip in that time.
 */
export interface ReportDetail extends ReportListItem {
  report: SessionReport;
  polls: ReportPoll[];
  topics: ReportTopic[];
  directTips: DirectTipTotals[] | null;
  /** The violations of the AI check in the time of the report (docs/stream-reports.md#violations-this-stream). */
  violations: ReportViolation[];
}

export interface ReportList {
  reports: ReportListItem[];
  next: number | null;
}

/** The platforms of a report in the order of CHANNEL_PLATFORMS. */
export function reportPlatforms(report: SessionReport): ActivityPlatform[] {
  return CHANNEL_PLATFORMS.filter((name: ActivityPlatform): boolean => report.summary.platforms[name] !== undefined);
}

function counts(report: SessionReport): [ActivityPlatform, PlatformSummary][] {
  return reportPlatforms(report).map((name: ActivityPlatform): [ActivityPlatform, PlatformSummary] => [
    name,
    report.summary.platforms[name] as PlatformSummary,
  ]);
}

// Tiles -------------------------------------------------------------------------------------------------------------

export type TileKind = "chat" | "people" | "votes" | "topics" | "firstTime" | "returning";

/**
 * A tile of the Audience part. `unavailable` names a platform without the value and says why. The value is then
 * null when no platform gives it, else a total that is "at least".
 */
export interface Tile {
  kind: TileKind;
  value: number | null;
  atLeast: boolean;
  estimate: boolean;
  /** The chat messages of each platform, for the split under the chat tile. */
  split: { platform: ActivityPlatform; value: number }[];
  unavailable: NotAvailableCell | null;
}

function tile(kind: TileKind, value: number | null, atLeast: boolean): Tile {
  return { kind, value, atLeast, estimate: false, split: [], unavailable: null };
}

/** The sum of one estimate over the platforms that give it. */
function estimateTile(kind: "firstTime" | "returning", report: SessionReport): Tile {
  const metric = kind === "firstTime" ? "first_time" : "returning";
  let value: number | null = null;
  let atLeast = false;
  let unavailable: NotAvailableCell | null = null;
  for (const name of reportPlatforms(report)) {
    const cell: ReportCell = metricCell(name, metric, report.summary);
    if (isNotAvailable(cell)) {
      unavailable ??= cell;
      continue;
    }
    value = (value ?? 0) + cell.value;
    atLeast ||= cell.atLeast;
  }
  // A total without a platform is low: it says "at least", and why the platform is missing.
  return { ...tile(kind, value, atLeast || (value !== null && unavailable !== null)), estimate: true, unavailable };
}

/** The tiles of the Audience part, in their order. */
export function audienceTiles(report: SessionReport): Tile[] {
  const platforms = counts(report);
  const any = (test: (value: PlatformSummary) => boolean): boolean =>
    platforms.some(([, value]: [ActivityPlatform, PlatformSummary]): boolean => test(value));
  const chat: Tile = {
    ...tile(
      "chat",
      platforms.reduce((sum: number, [, value]) => sum + value.chatMessages, 0),
      any((value) => value.atLeast),
    ),
    split: platforms.map(([platform, value]) => ({ platform, value: value.chatMessages })),
  };
  const people: Tile = tile(
    "people",
    platforms.reduce((sum: number, [, value]) => sum + value.peopleInChat, 0),
    any((value) => value.atLeast || value.peopleInChat >= MAX_SESSION_PEOPLE),
  );
  const { pollVotes, topicsFeatured } = report.summary.page;
  return [
    chat,
    people,
    tile("votes", pollVotes, false),
    tile("topics", topicsFeatured, false),
    estimateTile("firstTime", report),
    estimateTile("returning", report),
  ];
}

/**
 * The start of the history of people, when it does not cover the look-back time of a platform with an estimate:
 * the report then says "History starts" and this date. Null: the history is complete.
 */
export function historyStart(report: SessionReport): number | null {
  let start: number | null = null;
  for (const [name, value] of counts(report)) {
    if (value.contributors === null) continue;
    const estimate = contributorEstimate(
      name,
      value.contributors,
      report.summary.historySince,
      report.summary.startedAt,
    );
    if (!estimate.historyComplete) start = Math.min(start ?? estimate.historyStartsAt, estimate.historyStartsAt);
  }
  return start;
}

// Support -----------------------------------------------------------------------------------------------------------

/** The support of one platform. `unavailable`: the connection did not read support events. */
export interface SupportRow {
  platform: ActivityPlatform;
  items: { metric: SupportMetric; value: number }[];
  /** The money of each currency, in micros. */
  money: { currency: string; micros: number }[];
  anonymous: number;
  atLeast: boolean;
  unavailable: NotAvailableCell | null;
}

/** The support of each platform: the metrics with a value, and the money. */
export function supportRows(report: SessionReport): SupportRow[] {
  return counts(report).map(([platform, value]: [ActivityPlatform, PlatformSummary]): SupportRow => {
    const items: SupportRow["items"] = [];
    let unavailable: NotAvailableCell | null = null;
    for (const metric of Object.keys(SUPPORT_METRICS) as SupportMetric[]) {
      if (!REPORT_CAPABILITIES[platform][metric]) continue;
      const cell: ReportCell = metricCell(platform, metric, report.summary);
      if (isNotAvailable(cell)) unavailable ??= cell;
      else if (cell.value > 0) items.push({ metric, value: cell.value });
    }
    const money = Object.entries(value.support?.money ?? {})
      .map(([currency, micros]: [string, number]) => ({ currency, micros }))
      .sort((a, b) => b.micros - a.micros || a.currency.localeCompare(b.currency));
    return { platform, items, money, anonymous: value.support?.anonymous ?? 0, atLeast: value.atLeast, unavailable };
  });
}

// Timeline ----------------------------------------------------------------------------------------------------------

/** One event of the timeline. `minutes` is the length of a gap, rounded up. */
export type TimelineEvent =
  | { at: number; kind: "start"; platforms: ActivityPlatform[]; by: SessionStart }
  | { at: number; kind: "live"; platform: ActivityPlatform }
  | { at: number; kind: "offline"; platform: ActivityPlatform }
  | { at: number; kind: "gap"; platform: ActivityPlatform; reason: GapReason; minutes: number }
  | { at: number; kind: "topic" }
  | { at: number; kind: "end"; by: SessionEnd };

const ORDER: Readonly<Record<TimelineEvent["kind"], number>> = {
  start: 0,
  live: 1,
  gap: 2,
  topic: 3,
  offline: 4,
  end: 5,
};

/** The events of a report, by time. A live report has no end. */
export function timelineEvents(detail: Pick<ReportDetail, "report" | "endedAt" | "endedBy">): TimelineEvent[] {
  const { summary, timeline } = detail.report;
  const start: number = summary.startedAt;
  const end: number | null = detail.endedAt;
  const events: TimelineEvent[] = [];
  const first: ActivityPlatform[] = [];
  // In a live report, an interval that did not end yet ends at the checkpoint: the latest end of the intervals.
  const last: number = end ?? Math.max(start, ...timeline.intervals.map((interval) => interval.to));
  for (const interval of timeline.intervals) {
    if (interval.from <= start) {
      if (!first.includes(interval.platform)) first.push(interval.platform);
    } else events.push({ at: interval.from, kind: "live", platform: interval.platform });
    if (interval.to < last) events.push({ at: interval.to, kind: "offline", platform: interval.platform });
  }
  events.push({ at: start, kind: "start", platforms: first, by: summary.startedBy });
  for (const gap of timeline.gaps)
    events.push({
      at: gap.from,
      kind: "gap",
      platform: gap.platform,
      reason: gap.reason,
      minutes: Math.max(1, Math.ceil((gap.to - gap.from) / 60_000)),
    });
  for (const marker of timeline.markers) events.push({ at: marker.at, kind: "topic" });
  if (end !== null && detail.endedBy !== null) events.push({ at: end, kind: "end", by: detail.endedBy });
  return events.sort((a: TimelineEvent, b: TimelineEvent) => a.at - b.at || ORDER[a.kind] - ORDER[b.kind]);
}

/** The time of an event from the start of the stream, as `h:mm`. */
export function streamClock(at: number, start: number): string {
  const minutes: number = Math.max(0, Math.floor((at - start) / 60_000));
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
}

/**
 * The length of a stream in minutes, rounded: to its end, or to `now` while it is live. The section, the PDF page, and
 * the CSV all use it, so they show the same length.
 */
export function streamMinutes(item: Pick<ReportListItem, "startedAt" | "endedAt">, now: number): number {
  return Math.max(0, Math.round(((item.endedAt ?? now) - item.startedAt) / 60_000));
}

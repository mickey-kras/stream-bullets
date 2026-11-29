import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReportBody } from "../app/components/tools/report-body";
import { reportRows, type CsvRow } from "../app/lib/session-csv";
import type { PlatformSummary, SessionReport } from "../app/lib/stream-report";
import type { ReportDetail } from "../app/lib/stream-report-view";
import { BUCKET_MS } from "../app/lib/stream-session";

/** The parts of a report that the Reports section and its PDF print page show (issue #1158). */

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;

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

/** An ended report of 90 minutes on Twitch and YouTube, with a YouTube outage, a poll, and a topic. */
function detail(title: string): ReportDetail {
  const report: SessionReport = {
    summary: {
      v: 1,
      startedAt: T0,
      endedAt: T0 + 90 * MINUTE,
      startedBy: "twitch",
      endedBy: "provider",
      title,
      platforms: {
        twitch: platform({
          chatMessages: 1234,
          peopleInChat: 56,
          contributors: { total: 20, seenBefore: 8 },
          support: { events: { follow: 3 }, amounts: {}, money: { USD: 5_000_000 }, anonymous: 2 },
        }),
        youtube: platform({ chatMessages: 100, peopleInChat: 9, contributors: null, support: null }),
      },
      page: { pollVotes: 42, topicsFeatured: 1, authorsCredited: 1 },
      historySince: T0 - 400 * 86_400_000,
    },
    timeline: {
      v: 1,
      bucketMs: BUCKET_MS,
      start: T0,
      chat: {},
      support: {},
      votes: [],
      intervals: [
        { platform: "twitch", from: T0, to: T0 + 90 * MINUTE, endedBy: "provider" },
        { platform: "youtube", from: T0, to: T0 + 90 * MINUTE, endedBy: "provider" },
      ],
      gaps: [{ platform: "youtube", reason: "outage", from: T0 + 20 * MINUTE, to: T0 + 25 * MINUTE }],
      markers: [{ at: T0 + 30 * MINUTE, kind: "topic" }],
    },
  };
  return {
    id: "7a000000-0000-4000-8000-000000000001",
    status: "ended",
    startedAt: T0,
    endedAt: T0 + 90 * MINUTE,
    startedBy: "twitch",
    endedBy: "provider",
    eventId: null,
    title,
    report,
    polls: [{ entryId: "p1", title: "מה הלאה?", votes: 42 }],
    topics: [{ entryId: "t1", title: "سؤال من الجمهور", firstFeaturedAt: T0 + 30 * MINUTE, times: 1 }],
  };
}

const body = (value: ReportDetail): string => renderToStaticMarkup(createElement(ReportBody, { detail: value }));

describe("the parts of a report", (): void => {
  it("shows the chat counts of the CSV, with the same split for each platform", (): void => {
    const value = detail("Friday show");
    const html: string = body(value);
    const chat: CsvRow[] = reportRows(value.report).filter(
      (row: CsvRow): boolean => row.section === "totals" && row.metric === "chat_messages",
    );
    expect(chat.length).toBeGreaterThan(0);
    for (const row of chat) expect(html).toContain(new Intl.NumberFormat("en").format(Number(row.value)));
    expect(html).toContain("Twitch 1,234 · YouTube 100");
    expect(html).toContain("1,334");
  });

  it("keeps anonymous support a count, and says why a platform has no value", (): void => {
    const html: string = body(detail("Friday show"));
    expect(html).toContain("Anonymous: 2");
    expect(html).toContain("$5.00");
    expect(html).not.toContain("viewer-id");
    // YouTube read no support events and has no history of people: each cell says why.
    expect(html).toMatch(/YouTube[^<]*<\/strong><p class="report-meta">[^<]+/u);
    expect(html).toContain("Estimate");
  });

  it("shows the outage of a channel in the timeline", (): void => {
    const html: string = body(detail("Friday show"));
    expect(html).toMatch(/0:20<\/span>.*YouTube/su);
  });

  it("shows right-to-left polls and topics from right to left", (): void => {
    const html: string = body(detail("Friday show"));
    expect(html).toContain('<span dir="auto">מה הלאה?</span>');
    expect(html).toContain('<span dir="auto">سؤال من الجمهور</span>');
  });
});

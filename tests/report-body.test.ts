import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReportBody } from "../app/components/tools/report-body";
import { ReportActions } from "../app/components/tools/reports-section";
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
    directTips: null,
    violations: [],
  };
}

const body = (value: ReportDetail): string => renderToStaticMarkup(createElement(ReportBody, { detail: value }));

describe("the parts of a report", (): void => {
  it("shows the chat counts of the CSV, with the same split for each platform", (): void => {
    const value = detail("Friday show");
    const html: string = body(value);
    const chat: CsvRow[] = reportRows(value.report, null).filter(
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

  it("shows the number of polls for an ended report only: a live report has no list of polls yet", (): void => {
    const ended = detail("Friday show");
    expect(body(ended)).toContain("Polls: 1");
    const live: ReportDetail = { ...ended, status: "live", endedAt: null, endedBy: null, polls: [] };
    const html: string = body(live);
    expect(html).toContain(">42<");
    expect(html).not.toContain("Polls: ");
  });

  it("shows right-to-left polls and topics from right to left", (): void => {
    const html: string = body(detail("Friday show"));
    expect(html).toContain('<span dir="auto">מה הלאה?</span>');
    expect(html).toContain('<span dir="auto">سؤال من الجمهور</span>');
  });
});

describe("the actions of a report", (): void => {
  const actions = (value: ReportDetail): string =>
    renderToStaticMarkup(createElement(ReportActions, { detail: value, onDelete: (): void => undefined }));

  it("gives each action an icon, its long and its short label, and the long label as its name", (): void => {
    const html: string = actions(detail("Friday show"));
    for (const [long, short] of [
      ["Download CSV", "CSV"],
      ["Download PDF", "PDF"],
      ["Delete report", "Delete"],
    ]) {
      expect(html).toContain(`aria-label="${long}" title="${long}"`);
      expect(html).toContain(`<span class="report-long">${long}</span><span class="report-short">${short}</span>`);
    }
    expect(html.match(/<svg/gu)).toHaveLength(3);
    expect(html).toMatch(/<a class="button-link" href="[^"]+\/csv" download=""/u);
    expect(html).not.toContain("disabled");
  });

  it("has a Download PDF button that is not available for a live report, in the style of the link", (): void => {
    const value: ReportDetail = { ...detail("Friday show"), status: "live", endedAt: null, endedBy: null };
    const html: string = actions(value);
    expect(html).toMatch(/<button type="button" class="button-link" aria-label="Download PDF"[^>]* disabled=""/u);
    expect(html).toMatch(/<button type="button" class="danger" disabled=""/u);
  });
});

describe("the direct tips of a report", (): void => {
  const withTips = (directTips: ReportDetail["directTips"]): ReportDetail => ({ ...detail("Friday show"), directTips });

  it("shows one row for each currency, apart from the support of the platforms", (): void => {
    const html: string = body(
      withTips([
        {
          currency: "EUR",
          tips: 14,
          gross: 184_500_000,
          fees: 0,
          feesReported: 0,
          refunds: 0,
          refunded: 0,
          net: 184_500_000,
        },
        {
          currency: "USD",
          tips: 5,
          gross: 60_000_000,
          fees: 3_240_000,
          feesReported: 4,
          refunds: 1,
          refunded: 5_000_000,
          net: 51_760_000,
        },
      ]),
    );
    const part: string = html.slice(html.indexOf('id="report-direct-tips"'), html.indexOf('id="report-support"'));
    // Each cell names its column for a narrow screen, hidden from a screen reader, which reads the header.
    expect(part).toContain('<td><span class="report-stack" aria-hidden="true">Tips</span>€184.50</td>');
    const cells: string = part.replaceAll(/<span class="report-stack" aria-hidden="true">[^<]*<\/span>/gu, "");
    expect(part).toContain("Direct tips");
    expect(cells).toContain('<th scope="row">EUR<span class="report-meta">14 tips</span></th><td>€184.50</td>');
    expect(part).toContain("Not reported");
    expect(cells).toContain('<td class="report-net">€184.50</td>');
    expect(cells).toContain('<td>$60.00</td><td>-$3.24<span class="report-meta">For 4 of 5 tips</span></td>');
    expect(cells).toContain(
      '<td>-$5.00<span class="report-meta">1 refund</span></td><td class="report-net">$51.76</td>',
    );
    expect(part).toContain("Fees show only where the tip service reports them.");
    expect(part).toContain("The tip service pays out the tips and handles disputes.");
    // The money of the platforms stays in Support, and no tip is there.
    expect(part).not.toContain("$5.00</p>");
    expect(html.indexOf('id="report-direct-tips"')).toBeLessThan(html.indexOf('id="report-support"'));
  });

  it("says that a stream had no tips, and has no part without a tip service", (): void => {
    expect(body(withTips([]))).toContain("No direct tips in this stream.");
    expect(body(withTips([]))).not.toContain("Fees show only");
    expect(body(withTips(null))).not.toContain("Direct tips");
  });
});

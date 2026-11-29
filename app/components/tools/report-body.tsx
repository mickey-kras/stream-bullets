import type { ReactNode } from "react";
import type { ActivityPlatform } from "../../lib/activity";
import { REPORT_PLATFORM_NAMES, type NotAvailableCell, type SupportMetric } from "../../lib/stream-report";
import {
  audienceTiles,
  historyStart,
  streamClock,
  supportRows,
  timelineEvents,
  type ReportDetail,
  type SupportRow,
  type Tile,
  type TimelineEvent,
} from "../../lib/stream-report-view";
import { intlLocale, t, type MessageId } from "../../i18n";
import { Icon, type IconName } from "../ui/icon";
import "./reports.css";

/**
 * The parts of one stream report (docs/stream-reports.md): Audience, Support, Polls and Topics, and Timeline. The
 * Reports section of Streamer tools and the print page of a report (the PDF) show the same parts.
 */

const TILE_LABELS: Readonly<Record<Tile["kind"], MessageId>> = {
  chat: "tools.reports.tile.chat",
  people: "tools.reports.tile.people",
  votes: "tools.reports.tile.votes",
  topics: "tools.reports.tile.topics",
  firstTime: "tools.reports.tile.firstTime",
  returning: "tools.reports.tile.returning",
};

const METRIC_LABELS: Readonly<Record<SupportMetric, MessageId>> = {
  follows: "tools.reports.metric.follows",
  subscriptions: "tools.reports.metric.subscriptions",
  memberships: "tools.reports.metric.memberships",
  gifts: "tools.reports.metric.gifts",
  raids: "tools.reports.metric.raids",
  bits: "tools.reports.metric.bits",
  super_chats: "tools.reports.metric.super_chats",
  super_stickers: "tools.reports.metric.super_stickers",
  kicks: "tools.reports.metric.kicks",
};

const WHY: Readonly<Record<NotAvailableCell["why"], MessageId>> = {
  not_offered: "tools.reports.why.not_offered",
  not_in_session: "tools.reports.why.not_in_session",
  support_not_read: "tools.reports.why.support_not_read",
  no_history: "tools.reports.why.no_history",
};

export const number = (value: number): string => new Intl.NumberFormat(intlLocale()).format(value);

export const date = (at: number): string =>
  new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" }).format(at);

const day = (at: number): string => new Intl.DateTimeFormat(intlLocale(), { dateStyle: "long" }).format(at);

function money(currency: string, micros: number): string {
  return new Intl.NumberFormat(intlLocale(), { style: "currency", currency }).format(micros / 1_000_000);
}

export function duration(minutes: number): string {
  return t("tools.reports.duration", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
}

function why(cell: NotAvailableCell): string {
  return t(WHY[cell.why], { platform: REPORT_PLATFORM_NAMES[cell.notAvailable] });
}

function TileView({ tile, detail }: Readonly<{ tile: Tile; detail: ReportDetail }>): ReactNode {
  const notes: string[] = [];
  if (tile.kind === "chat" && tile.value !== null && tile.value > 0)
    notes.push(
      tile.split.map(({ platform, value }) => `${REPORT_PLATFORM_NAMES[platform]} ${number(value)}`).join(" · "),
    );
  if (tile.kind === "people") notes.push(t("tools.reports.perAccount"));
  if (tile.kind === "votes") notes.push(t("tools.reports.polls", { count: number(detail.polls.length) }));
  if (tile.kind === "topics")
    notes.push(t("tools.reports.authors", { count: number(detail.report.summary.page.authorsCredited) }));
  if (tile.unavailable) notes.push(why(tile.unavailable));
  return (
    <div className="report-tile">
      <span className="report-meta">{t(TILE_LABELS[tile.kind])}</span>
      <span className="report-number">{tile.value === null ? "—" : number(tile.value)}</span>
      {notes.map((note: string) => (
        <span key={note} className="report-meta">
          {note}
        </span>
      ))}
      {tile.estimate && tile.value !== null && <span className="report-tag">{t("tools.reports.estimate")}</span>}
      {tile.atLeast && <span className="report-tag">{t("tools.reports.atLeast")}</span>}
    </div>
  );
}

function SupportView({ row }: Readonly<{ row: SupportRow }>): ReactNode {
  const items: string[] = [
    ...row.items.map(({ metric, value }) =>
      t("tools.reports.item", { label: t(METRIC_LABELS[metric]), value: number(value) }),
    ),
    ...row.money.map(({ currency, micros }) => money(currency, micros)),
  ];
  if (row.anonymous > 0) items.push(t("tools.reports.anonymous", { count: number(row.anonymous) }));
  return (
    <li className="report-support">
      <Icon name={row.platform} size={18} />
      <div>
        <strong>{REPORT_PLATFORM_NAMES[row.platform]}</strong>
        {row.unavailable ? (
          <p className="report-meta">{why(row.unavailable)}</p>
        ) : (
          <p>{items.length > 0 ? items.join(" · ") : t("tools.reports.noSupport")}</p>
        )}
        {row.atLeast && <span className="report-tag">{t("tools.reports.atLeast")}</span>}
      </div>
    </li>
  );
}

function eventText(event: TimelineEvent): string {
  const names = (platform: ActivityPlatform): string => REPORT_PLATFORM_NAMES[platform];
  switch (event.kind) {
    case "start":
      return event.platforms.length > 0
        ? t("tools.reports.event.start", { platforms: event.platforms.map(names).join(", ") })
        : t("tools.reports.event.startSchedule");
    case "live":
      return t("tools.reports.event.live", { platform: names(event.platform) });
    case "offline":
      return t("tools.reports.event.offline", { platform: names(event.platform) });
    case "gap":
      return t(`tools.reports.event.gap.${event.reason}`, { platform: names(event.platform), minutes: event.minutes });
    case "topic":
      return t("tools.reports.event.topic");
    case "end":
      return t(`tools.reports.event.end.${event.by}`);
  }
}

const EVENT_ICONS: Readonly<Record<TimelineEvent["kind"], IconName>> = {
  start: "live",
  live: "live",
  offline: "stop",
  gap: "warning",
  topic: "megaphone",
  end: "stop",
};

/** The parts of a report, with its notes for a live or a lost session. */
export function ReportBody({ detail }: Readonly<{ detail: ReportDetail }>): ReactNode {
  const tiles: Tile[] = audienceTiles(detail.report);
  const history: number | null = historyStart(detail.report);
  const support: SupportRow[] = supportRows(detail.report);
  const events: TimelineEvent[] = timelineEvents(detail);
  return (
    <>
      {detail.status === "live" && <p className="report-meta">{t("tools.reports.liveNote")}</p>}
      {detail.endedBy === "lost" && <p className="report-meta">{t("tools.reports.lostNote")}</p>}
      <section aria-labelledby="report-audience" className="report-part">
        <h2 id="report-audience" className="report-h2">
          {t("tools.reports.audience")}
        </h2>
        <div className="report-tiles">
          {tiles.map((tile: Tile) => (
            <TileView key={tile.kind} tile={tile} detail={detail} />
          ))}
        </div>
        {history !== null && <p className="report-meta">{t("tools.reports.historyStarts", { date: day(history) })}</p>}
      </section>
      <section aria-labelledby="report-support" className="report-part report-panel">
        <h2 id="report-support" className="report-h2">
          {t("tools.reports.support")}
        </h2>
        <p className="report-meta">{t("tools.reports.supportNote")}</p>
        {support.length > 0 ? (
          <ul className="report-list">
            {support.map((row: SupportRow) => (
              <SupportView key={row.platform} row={row} />
            ))}
          </ul>
        ) : (
          <p>{t("tools.reports.noSupport")}</p>
        )}
      </section>
      {(detail.polls.length > 0 || detail.topics.length > 0) && (
        <div className="report-columns">
          {detail.polls.length > 0 && (
            <section aria-labelledby="report-polls" className="report-part report-panel">
              <h2 id="report-polls" className="report-h2">
                {t("tools.reports.pollsTitle")}
              </h2>
              <ul className="report-list">
                {detail.polls.map((poll) => (
                  <li key={poll.entryId}>
                    <span dir="auto">{poll.title}</span>
                    <span className="report-meta">{t("tools.reports.votes", { count: number(poll.votes) })}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {detail.topics.length > 0 && (
            <section aria-labelledby="report-topics" className="report-part report-panel">
              <h2 id="report-topics" className="report-h2">
                {t("tools.reports.topicsTitle")}
              </h2>
              <ul className="report-list">
                {detail.topics.map((topic) => (
                  <li key={topic.entryId}>
                    <span dir="auto">{topic.title}</span>
                    <span className="report-meta">{t("tools.reports.times", { count: number(topic.times) })}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
      <section aria-labelledby="report-timeline" className="report-part report-panel">
        <h2 id="report-timeline" className="report-h2">
          {t("tools.reports.timeline")}
        </h2>
        <ol className="report-timeline">
          {events.map((event: TimelineEvent, index: number) => (
            <li key={`${event.kind}-${event.at}-${index}`}>
              <span className="report-clock">{streamClock(event.at, detail.startedAt)}</span>
              <Icon name={EVENT_ICONS[event.kind]} size={18} />
              <span>{eventText(event)}</span>
            </li>
          ))}
        </ol>
      </section>
    </>
  );
}

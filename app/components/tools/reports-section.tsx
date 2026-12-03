import { useEffect, useState, type ReactNode } from "react";
import { streamMinutes, type ReportDetail, type ReportList, type ReportListItem } from "../../lib/stream-report-view";
import { reportPrintPath } from "../../lib/shell";
import { t } from "../../i18n";
import { errorMessage, requestJson, sendJson } from "../api";
import { Dialog, DialogActions } from "../ui/dialog";
import { Icon } from "../ui/icon";
import { Select, type SelectOption } from "../ui/select";
import { useToast } from "../ui/toast";
import { date, duration, ReportBody } from "./report-body";
import "./reports.css";

/**
 * The Reports section of Streamer tools (docs/stream-reports.md): the report of one stream after it ends, chosen from
 * the reports of the page. It has counts only. A live report shows its last checkpoint.
 */

/** How often a live report reads its newest checkpoint. The recorder writes one at most each 5 minutes. */
const LIVE_REFRESH_MS = 60_000;

function option(item: ReportListItem, now: number): SelectOption {
  const label: string = t("tools.reports.option", {
    title: item.title ?? t("tools.reports.untitled"),
    date: date(item.startedAt),
    duration: duration(streamMinutes(item, now)),
  });
  return { value: item.id, label: item.status === "live" ? `${label} · ${t("tools.reports.liveTag")}` : label };
}

/**
 * The label of an action in its two lengths. The styles show the long one, the short one, or the icon only: the one
 * that fits the row. The action has the long label as its name and its tooltip.
 */
function ActionLabel({ long, short }: Readonly<{ long: string; short: string }>): ReactNode {
  return (
    <>
      <span className="report-long">{long}</span>
      <span className="report-short">{short}</span>
    </>
  );
}

/** The actions of one report, at the end of the row of the stream picker. */
export function ReportActions({
  detail,
  onDelete,
}: Readonly<{ detail: ReportDetail; onDelete: () => void }>): ReactNode {
  const live: boolean = detail.status === "live";
  const csv: string = t("tools.reports.downloadCsv");
  const pdf: string = t("tools.reports.downloadPdf");
  const remove: string = t("tools.reports.delete");
  return (
    <div className="report-actions">
      <a className="button-link" href={`/api/stream-reports/${detail.id}/csv`} download aria-label={csv} title={csv}>
        <Icon name="download" size={18} />
        <ActionLabel long={csv} short={t("tools.reports.csv")} />
      </a>
      {/* The PDF has final counts only: a live report has none yet. */}
      {live ? (
        <button type="button" className="button-link" aria-label={pdf} title={pdf} disabled>
          <Icon name="download" size={18} />
          <ActionLabel long={pdf} short={t("tools.reports.pdf")} />
        </button>
      ) : (
        <a
          className="button-link"
          href={reportPrintPath(detail.id)}
          target="_blank"
          rel="noopener"
          aria-label={pdf}
          title={pdf}
        >
          <Icon name="download" size={18} />
          <ActionLabel long={pdf} short={t("tools.reports.pdf")} />
        </a>
      )}
      <button type="button" className="danger" onClick={onDelete} disabled={live} aria-label={remove} title={remove}>
        <Icon name="trash" size={18} />
        <ActionLabel long={remove} short={t("tools.reports.deleteShort")} />
      </button>
    </div>
  );
}

export function ReportsSection(): ReactNode {
  const [reports, setReports] = useState<ReportListItem[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<ReportDetail | null>(null);
  const [error, setError] = useState<string>("");
  const [confirming, setConfirming] = useState<boolean>(false);
  const [deleting, setDeleting] = useState<boolean>(false);
  const toast = useToast();
  // The length of a live stream counts to the time that the section opened.
  const [now] = useState<number>((): number => Date.now());

  /** Adds a page of the list. The first page also picks the newest report. */
  function show(list: ReportList, first: boolean): void {
    setReports((current: ReportListItem[] | null) => [...(first ? [] : (current ?? [])), ...list.reports]);
    setNext(list.next);
    if (first) setSelected(list.reports[0]?.id ?? null);
    setError("");
  }

  function older(before: number): void {
    requestJson<ReportList>(`/api/stream-reports?before=${before}`).then(
      (list: ReportList): void => show(list, false),
      (error_: unknown): void => setError(errorMessage(error_)),
    );
  }

  useEffect((): (() => void) => {
    let current = true;
    requestJson<ReportList>("/api/stream-reports").then(
      (list: ReportList): void => {
        if (current) show(list, true);
      },
      (error_: unknown): void => {
        if (current) setError(errorMessage(error_));
      },
    );
    return (): void => {
      current = false;
    };
  }, []);

  // A report shows only while it is the one that the picker names, so a report that loads late never shows.
  useEffect((): (() => void) => {
    let current = true;
    if (selected !== null)
      requestJson<ReportDetail>(`/api/stream-reports/${selected}`).then(
        (value: ReportDetail): void => {
          if (current) setDetail(value);
        },
        (error_: unknown): void => {
          if (current) setError(errorMessage(error_));
        },
      );
    return (): void => {
      current = false;
    };
  }, [selected]);

  function refreshed(value: ReportDetail): void {
    setDetail((current: ReportDetail | null) => (current?.id === value.id ? value : current));
    setReports((list: ReportListItem[] | null) =>
      (list ?? []).map((item: ReportListItem) =>
        item.id === value.id ? { ...item, status: value.status, endedAt: value.endedAt, endedBy: value.endedBy } : item,
      ),
    );
  }

  // A live report reads its newest checkpoint each minute. Its end updates the list too.
  const live: boolean = detail !== null && detail.id === selected && detail.status === "live";
  useEffect((): (() => void) | undefined => {
    if (!live || selected === null) return undefined;
    const timer = setInterval((): void => {
      requestJson<ReportDetail>(`/api/stream-reports/${selected}`).then(refreshed, (error_: unknown): void =>
        setError(errorMessage(error_)),
      );
    }, LIVE_REFRESH_MS);
    return (): void => clearInterval(timer);
  }, [live, selected]);

  async function remove(): Promise<void> {
    if (detail === null) return;
    setDeleting(true);
    try {
      await sendJson<{ ok: true }>("DELETE", `/api/stream-reports/${detail.id}`);
      const rest: ReportListItem[] = (reports ?? []).filter((item: ReportListItem) => item.id !== detail.id);
      setReports(rest);
      setSelected(rest[0]?.id ?? null);
      setConfirming(false);
      toast(t("tools.reports.deleted"));
    } catch (error_: unknown) {
      toast(errorMessage(error_), { tone: "error" });
    } finally {
      setDeleting(false);
    }
  }

  if (reports === null) return <p className="report-meta">{error === "" ? t("tools.reports.loading") : error}</p>;
  if (reports.length === 0) return <p className="report-empty">{t("tools.reports.empty")}</p>;
  // The report and its actions show only while the report is the one that the picker names.
  const shown: ReportDetail | null = detail?.id === selected ? detail : null;
  return (
    <div className="reports">
      <div className="report-pick">
        <span id="report-stream-label" className="report-meta">
          {t("tools.reports.stream")}
        </span>
        <Select
          id="report-stream"
          labelledBy="report-stream-label"
          options={reports.map((item: ReportListItem) => option(item, now))}
          value={selected ?? undefined}
          onValueChange={setSelected}
        />
        {next !== null && (
          <button type="button" className="report-older" onClick={() => older(next)}>
            {t("tools.reports.older")}
          </button>
        )}
        {shown !== null && <ReportActions detail={shown} onDelete={() => setConfirming(true)} />}
      </div>
      {error !== "" && <p role="alert">{error}</p>}
      {shown === null ? <p className="report-meta">{t("tools.reports.loading")}</p> : <ReportBody detail={shown} />}
      <Dialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t("tools.reports.deleteTitle")}
        description={t("tools.reports.deleteBody")}
        actions={
          <DialogActions>
            <button type="button" className="danger" onClick={() => void remove()} disabled={deleting}>
              {t("tools.reports.deleteConfirm")}
            </button>
          </DialogActions>
        }
      />
    </div>
  );
}

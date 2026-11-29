export { RouteErrorBoundary as ErrorBoundary } from "../components/route-error";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { redirect, useParams, type LoaderFunctionArgs } from "react-router";
import { appContext } from "../env";
import { intlLocale, t } from "../i18n";
import { paths, toolsPath } from "../lib/shell";
import { requestViewer } from "../lib/shell.server";
import { REPORT_PLATFORM_NAMES } from "../lib/stream-report";
import { reportPlatforms, streamMinutes, type ReportDetail } from "../lib/stream-report-view";
import { withRouteErrors } from "../server/route-errors.server";
import { errorMessage, requestJson } from "../components/api";
import { duration, ReportBody } from "../components/tools/report-body";

/**
 * The print page of one stream report (docs/stream-reports.md#pdf). The browser saves it as a PDF: it lays out each
 * script and right-to-left text, in the owner's language and time zone. The page reads the report from the same API as
 * the Reports section, so the same access rule applies. A live report has no PDF yet.
 */

export const loader = withRouteErrors(async ({ request, context }: LoaderFunctionArgs): Promise<null> => {
  const viewer = await requestViewer(request, context.get(appContext));
  if (!viewer) throw redirect(paths.streamers);
  return null;
});

export function meta(): { title?: string; name?: string; content?: string }[] {
  return [{ title: t("tools.reports.printTitle") }, { name: "robots", content: "noindex" }];
}

/** The time of the stream, from its start to its end, with the name of the time zone of this computer. */
function period(detail: ReportDetail): string {
  // The date and time styles do not take a time zone name, so the parts are explicit.
  const format = new Intl.DateTimeFormat(intlLocale(), {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  return detail.endedAt === null
    ? format.format(detail.startedAt)
    : format.formatRange(detail.startedAt, detail.endedAt);
}

function PrintedReport({ detail }: Readonly<{ detail: ReportDetail }>): ReactNode {
  const title: string = detail.title ?? t("tools.reports.untitled");
  const platforms: string = reportPlatforms(detail.report)
    .map((platform) => REPORT_PLATFORM_NAMES[platform])
    .join(", ");
  const live: boolean = detail.status === "live";
  return (
    <>
      <header className="report-part">
        <p className="report-meta">{t("tools.reports.printTitle")}</p>
        <h1 className="report-print-title" dir="auto">
          {title}
        </h1>
        <p>{period(detail)}</p>
        <p className="report-meta">
          {detail.endedAt !== null &&
            `${t("tools.reports.printLength", { duration: duration(streamMinutes(detail, detail.endedAt)) })} · `}
          {platforms && t("tools.reports.printPlatforms", { platforms })}
        </p>
      </header>
      {live ? <p data-report-print-live>{t("tools.reports.printLive")}</p> : <ReportBody detail={detail} />}
    </>
  );
}

export default function ReportPrint(): ReactNode {
  const { id = "" } = useParams();
  const [detail, setDetail] = useState<ReportDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const printed = useRef<boolean>(false);

  useEffect((): (() => void) => {
    let current = true;
    requestJson<ReportDetail>(`/api/stream-reports/${encodeURIComponent(id)}`).then(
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
  }, [id]);

  // The print window opens once the report shows. Its title is the name of the PDF file.
  useEffect((): void => {
    if (detail === null || detail.status === "live" || printed.current) return;
    printed.current = true;
    document.title = `${detail.title ?? t("tools.reports.untitled")} · ${t("tools.reports.printTitle")}`;
    globalThis.print();
  }, [detail]);

  return (
    <main id="main-content" className="report-print">
      <div className="report-print-actions">
        <a className="button-link" href={toolsPath("reports")}>
          {t("tools.reports.printBack")}
        </a>
        {detail !== null && detail.status !== "live" && (
          <>
            <button type="button" onClick={(): void => globalThis.print()}>
              {t("tools.reports.print")}
            </button>
            <span className="report-meta">{t("tools.reports.printHint")}</span>
          </>
        )}
      </div>
      {error !== null && <p role="alert">{t("tools.reports.printFailed", { error })}</p>}
      {detail !== null && <PrintedReport detail={detail} />}
    </main>
  );
}

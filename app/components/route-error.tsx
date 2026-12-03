import { useEffect, type ReactNode } from "react";
import { Link, isRouteErrorResponse, useRouteError } from "react-router";
import { t, type MessageId } from "../i18n";
import { paths } from "../lib/shell";
import { isStaleChunkError, reloadForNewBuild } from "../lib/stale-build";
import { StreamerSearch } from "./shell/directory-search";
import { isNetworkError, isUnavailableResponse, useLoadRetry } from "./use-load-retry";
import { SiteHeader } from "./shell/site-header";
import { Icon } from "./ui/icon";

export function RouteErrorBoundary(): ReactNode {
  const error: unknown = useRouteError();
  const missing: boolean = isRouteErrorResponse(error) && error.status === 404;
  const data: unknown = isRouteErrorResponse(error) && error.status >= 500 ? error.data : null;
  const requestId: unknown = data && typeof data === "object" && "requestId" in data ? data.requestId : null;
  // A tab from before a deploy could not load a code file: load the new build once instead of showing this page.
  useEffect((): void => {
    if (isStaleChunkError(error)) reloadForNewBuild();
  }, [error]);
  // The data request failed on the way, for example when the computer woke up or changed networks, or the server
  // was not available for a moment: this page shows until a retry loads the page again.
  const retrying: boolean = !isStaleChunkError(error) && (isNetworkError(error) || isUnavailableResponse(error));
  useLoadRetry(retrying);
  const failed: MessageId = retrying ? "error.retrying" : "error.body";
  const body: MessageId = missing ? "error.notFoundBody" : failed;
  return (
    <>
      <SiteHeader />
      <main className="page-panel not-found-page" id="main-content">
        <div className="page-column">
          <Icon name={missing ? "compass" : "warning"} size={40} />
          <h1>{missing ? t("error.notFoundTitle") : t("error.title")}</h1>
          <p>{t(body)}</p>
          {typeof requestId === "string" && /^[a-f0-9-]{36}$/.test(requestId) && (
            <p>{t("error.requestId", { id: requestId })}</p>
          )}
          {missing && <StreamerSearch id="nf-search" />}
          <div className="not-found-actions">
            <Link className="button-link gold" to={paths.streamers}>
              <Icon name="streamers" size={18} />
              {t("error.browseStreamers")}
            </Link>
          </div>
        </div>
      </main>
    </>
  );
}

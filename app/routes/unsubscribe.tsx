import type { ReactNode } from "react";
import {
  Form,
  Link,
  useActionData,
  useLoaderData,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "react-router";
import { SiteHeader } from "../components/shell/site-header";
import { appContext } from "../env";
import { t } from "../i18n";
import { withRouteErrors } from "../server/route-errors.server";
import { isEmailToken, stopEmail } from "../server/notification-emails.server";

export { RouteErrorBoundary as ErrorBoundary } from "../components/route-error";

export function meta() {
  return [{ title: `${t("digest.stop")} · StreamBullets` }, { name: "robots", content: "noindex" }];
}

// The link of an email. A GET changes nothing, because mail scanners open each link: the button sends the POST. The
// one-click unsubscribe of a mail provider sends the same POST, without a session or an Origin header (RFC 8058).
export const loader = withRouteErrors(
  async ({ params, context }: LoaderFunctionArgs): Promise<{ valid: boolean }> => ({
    valid: await isEmailToken(context.get(appContext).env, params.token ?? ""),
  }),
);

export const action = withRouteErrors(
  async ({ params, context }: ActionFunctionArgs): Promise<{ stopped: boolean }> => ({
    stopped: await stopEmail(context.get(appContext).env, params.token ?? ""),
  }),
);

export default function UnsubscribePage(): ReactNode {
  const { valid } = useLoaderData<typeof loader>();
  const stopped: boolean = useActionData<typeof action>()?.stopped ?? false;
  return (
    <>
      <SiteHeader />
      <main className="page-panel settings-page" id="main-content">
        <div className="page-column">
          <h1>{t("digest.stop")}</h1>
          {stopped && <output>{t("unsubscribe.done")}</output>}
          {!stopped && !valid && <p role="alert">{t("unsubscribe.invalid")}</p>}
          {!stopped && valid && (
            <>
              <p>{t("unsubscribe.body")}</p>
              <Form method="post">
                <button type="submit" className="button-link gold">
                  {t("unsubscribe.button")}
                </button>
              </Form>
            </>
          )}
          <p>
            <Link to="/notifications?view=settings">{t("notifications.settings")}</Link>
          </p>
        </div>
      </main>
    </>
  );
}

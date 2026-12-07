import { redirect, useLoaderData, useLocation, type LoaderFunctionArgs } from "react-router";
import { useState, type ReactNode } from "react";
import { appContext } from "../env";
import { t, type MessageId } from "../i18n";
import {
  assistantName,
  DISCUSSION_WRITE_SCOPE,
  OVERLAY_WRITE_SCOPE,
  POLLS_WRITE_SCOPE,
  WRITE_SCOPES,
  type AssistantName,
} from "../lib/assistant";
import { requestViewer } from "../lib/shell.server";
import { getOwnStreamer } from "../server/data.server";
import { assistantsOn } from "../server/mcp.server";
import { SiteHeader } from "../components/shell/site-header";
import { postJson } from "../components/api";

// The selection of each write scope that the assistant can ask for.
const WRITE_CHOICES = [
  [DISCUSSION_WRITE_SCOPE, "assistants.consent.write"],
  [POLLS_WRITE_SCOPE, "assistants.consent.polls"],
  [OVERLAY_WRITE_SCOPE, "assistants.consent.overlay"],
] as const;

// What the assistant cannot do with the selected write scopes.
function limits(selected: ReadonlySet<string>): MessageId {
  if (selected.has(OVERLAY_WRITE_SCOPE)) return "assistants.consent.limitsOverlay";
  if (selected.has(POLLS_WRITE_SCOPE)) return "assistants.consent.limitsPolls";
  if (selected.size > 0) return "assistants.consent.limitsWrite";
  return "assistants.consent.limits";
}

export function meta() {
  return [{ title: `${t("assistants.title")} · StreamBullets` }, { name: "robots", content: "noindex" }];
}

/**
 * The consent step of the OAuth provider (docs/assistant-integration.md). Better Auth sends the streamer here with a
 * signed copy of the authorization request; the page posts that copy back with the answer. The streamer selects each
 * write scope that the assistant asks for, or not: the grant has only the selected write scopes.
 */
export async function loader({ request, context }: LoaderFunctionArgs): Promise<{
  assistant: AssistantName | null;
  hasPage: boolean;
  scopes: string[];
}> {
  const app = context.get(appContext);
  if (!assistantsOn(app.env)) throw new Response("Page not found.", { status: 404 });
  const url = new URL(request.url);
  const viewer = await requestViewer(request, app);
  if (!viewer) throw redirect(`/sign-in${url.search}`);
  return {
    assistant: assistantName(url.searchParams.get("client_id") ?? ""),
    hasPage: (await getOwnStreamer(app.env, viewer.id)) !== null,
    scopes: (url.searchParams.get("scope") ?? "").split(" ").filter(Boolean),
  };
}

export default function AssistantConsentPage(): ReactNode {
  const { assistant, hasPage, scopes } = useLoaderData<typeof loader>();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  function select(scope: string, on: boolean): void {
    setSelected((current) => new Set([...current].filter((item: string) => item !== scope).concat(on ? [scope] : [])));
  }
  const { search } = useLocation();
  const [pending, setPending] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  async function answer(accept: boolean): Promise<void> {
    setPending(true);
    setError("");
    try {
      const { url } = await postJson<{ url: string }>("/api/auth/oauth2/consent", {
        accept,
        // The provider takes a part of the scopes that the assistant asked for.
        scope: scopes
          .filter((scope: string): boolean => selected.has(scope) || !WRITE_SCOPES.includes(scope))
          .join(" "),
        oauth_query: search.slice(1),
      });
      globalThis.location.assign(url);
    } catch {
      setError(t("common.failed"));
      setPending(false);
    }
  }
  return (
    <>
      <SiteHeader />
      <main className="page-panel settings-page" id="main-content">
        <div className="page-column">
          {assistant ? (
            <>
              <h1>{t("assistants.consent.title", { assistant })}</h1>
              <p>{t("assistants.consent.intro", { assistant })}</p>
              <ul>
                <li>{t("assistants.consent.read")}</li>
                <li>{t(limits(selected))}</li>
              </ul>
              {WRITE_CHOICES.filter(([scope]) => scopes.includes(scope)).map(([scope, label]) => (
                <label key={scope} className="sign-in-accept">
                  <input
                    type="checkbox"
                    checked={selected.has(scope)}
                    onChange={(event) => select(scope, event.target.checked)}
                  />
                  <span>{t(label, { assistant })}</span>
                </label>
              ))}
              {!hasPage && <p>{t("assistants.consent.noPage")}</p>}
              <p>{t("assistants.consent.revoke")}</p>
              <button type="button" disabled={pending} onClick={() => void answer(true)}>
                {t("assistants.consent.allow")}
              </button>
              <button type="button" disabled={pending} onClick={() => void answer(false)}>
                {t("assistants.consent.deny")}
              </button>
              <p role="alert">{error}</p>
            </>
          ) : (
            <>
              <h1>{t("assistants.title")}</h1>
              <p role="alert">{t("assistants.consent.unknown")}</p>
            </>
          )}
        </div>
      </main>
    </>
  );
}

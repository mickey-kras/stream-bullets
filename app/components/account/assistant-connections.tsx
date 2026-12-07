import { useEffect, useState, type ReactNode } from "react";
import { intlLocale, t } from "../../i18n";
import {
  DISCUSSION_WRITE_SCOPE,
  OVERLAY_WRITE_SCOPE,
  POLLS_WRITE_SCOPE,
  type AssistantName,
} from "../../lib/assistant";
import { requestJson, sendJson } from "../api";

interface AssistantGrant {
  clientId: string;
  assistant: AssistantName;
  scopes: string[];
  connectedAt: number;
}

// The assistants that this account connected (docs/assistant-integration.md), each with its disconnect button.
export function AssistantConnections(): ReactNode {
  const [grants, setGrants] = useState<AssistantGrant[]>([]);
  const [pending, setPending] = useState<boolean>(true);
  const [error, setError] = useState<string>("");
  useEffect(() => {
    let active: boolean = true;
    requestJson<{ assistants: AssistantGrant[] }>("/api/assistants").then(
      (result) => {
        if (!active) return;
        setGrants(result.assistants);
        setPending(false);
      },
      () => {
        if (!active) return;
        setError(t("assistants.failed"));
        setPending(false);
      },
    );
    return () => {
      active = false;
    };
  }, []);
  async function revoke(clientId: string): Promise<void> {
    setPending(true);
    setError("");
    try {
      await sendJson("POST", "/api/assistants/revoke", { clientId });
      setGrants((current) => current.filter((grant) => grant.clientId !== clientId));
    } catch {
      setError(t("assistants.failed"));
    } finally {
      setPending(false);
    }
  }
  const date = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium" });
  return (
    <section aria-label={t("assistants.title")}>
      <h2>{t("assistants.title")}</h2>
      <p>{t("assistants.explanation")}</p>
      {!pending && grants.length === 0 && !error && <p>{t("assistants.none")}</p>}
      {grants.map((grant: AssistantGrant) => (
        <div key={grant.clientId}>
          <p>
            {t(grant.scopes.includes(DISCUSSION_WRITE_SCOPE) ? "assistants.connectedWrite" : "assistants.connected", {
              assistant: grant.assistant,
              date: date.format(grant.connectedAt),
            })}
          </p>
          {grant.scopes.includes(POLLS_WRITE_SCOPE) && <p>{t("assistants.canPolls")}</p>}
          {grant.scopes.includes(OVERLAY_WRITE_SCOPE) && <p>{t("assistants.canOverlay")}</p>}
          <button type="button" disabled={pending} onClick={() => void revoke(grant.clientId)}>
            {t("assistants.revoke", { assistant: grant.assistant })}
          </button>
        </div>
      ))}
      <p role="alert">{error}</p>
    </section>
  );
}

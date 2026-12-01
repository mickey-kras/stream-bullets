import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useRevalidator } from "react-router";
import { t, type MessageId } from "../../i18n";
import { detached } from "../../lib/detached";
import { toolsPath } from "../../lib/shell";
import { TIP_SECRET, TIP_SERVICE_NAMES, type TipService, type TipServiceView } from "../../lib/tips";
import type { Provider } from "../../types";
import { ApiError, errorMessage, postJson, sendJson } from "../api";
import { CopyField } from "../overlay/copy-field";
import { signInAgain } from "../shell/sign-in-dialog";
import { Dialog, DialogActions } from "../ui/dialog";
import { Icon } from "../ui/icon";
import { useToast } from "../ui/toast";

/** The name of the secret of each service, as the service calls it. */
const SECRET_LABELS: Readonly<Record<TipService, MessageId>> = {
  kofi: "tips.secret.kofi",
  bmc: "tips.secret.bmc",
};

/** The button that saves the secret. */
const SAVE_LABELS: Readonly<Record<TipService, MessageId>> = {
  kofi: "tips.save.kofi",
  bmc: "tips.save.bmc",
};

/** The toast after a save. */
const SAVED: Readonly<Record<TipService, MessageId>> = {
  kofi: "tips.saved.kofi",
  bmc: "tips.saved.bmc",
};

/** The line of a connection without a saved secret: the step that finishes the setup. */
const MISSING: Readonly<Record<TipService, MessageId>> = {
  kofi: "tips.missing.kofi",
  bmc: "tips.missing.bmc",
};

/** The help below the field when a secret is saved. The field never shows it. */
const KEPT: Readonly<Record<TipService, MessageId>> = {
  kofi: "tips.kept.kofi",
  bmc: "tips.kept.bmc",
};

/** What the owner does in the service with the URL and the secret (docs/tip-services.md). */
const STEPS: Readonly<Record<TipService, MessageId>> = {
  kofi: "tips.steps.kofi",
  bmc: "tips.steps.bmc",
};

/** The closed details of each card: the money, the privacy of a supporter, and what the service sends. */
const NOTES: Readonly<Record<TipService, readonly MessageId[]>> = {
  kofi: ["tips.notes.money", "tips.notes.privacy", "tips.notes.retention", "tips.notes.refundsKofi"],
  bmc: ["tips.notes.money", "tips.notes.privacy", "tips.notes.retention", "tips.notes.refundsBmc", "tips.notes.test"],
};

/** A change that the owner confirms first. */
interface Confirming {
  service: TipService;
  action: "rotate" | "disconnect";
}

/** The answer of a new URL: the URL shows only in it. */
interface UrlAnswer {
  url: string;
  tip: TipServiceView;
}

/**
 * The Tips part of the Channels section (docs/tip-services.md): one card for each tip service. A new URL shows one
 * time, with a copy button, after Connect and after New URL. The secret of the service is write-only: its password
 * field is never filled. New URL and Disconnect ask first. Focus goes to the URL after a new URL, and to Connect
 * after a disconnect.
 */
export function TipPanel({
  tips: loaded,
  providers,
  signInProvider,
}: Readonly<{
  tips: TipServiceView[];
  providers: Provider[];
  signInProvider: Provider | null;
}>): ReactNode {
  const toast = useToast();
  const revalidator = useRevalidator();
  const titleId: string = useId();
  const panel = useRef<HTMLElement>(null);
  // The state follows each new list of the loader. That list has each change of this page.
  const [seen, setSeen] = useState<TipServiceView[]>(loaded);
  const [tips, setTips] = useState<TipServiceView[]>(loaded);
  if (seen !== loaded) {
    setSeen(loaded);
    setTips(loaded);
  }
  /** The URL of each service that this page made. It stays until the page closes or the service disconnects. */
  const [urls, setUrls] = useState<Partial<Record<TipService, string>>>({});
  const [drafts, setDrafts] = useState<Partial<Record<TipService, string>>>({});
  const [problems, setProblems] = useState<Partial<Record<TipService, string>>>({});
  const [busy, setBusy] = useState<TipService | null>(null);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  /** The confirmed change moves focus itself. A cancel gives focus back to the button that opened the dialog. */
  const [moved, setMoved] = useState<boolean>(false);
  /** Where focus goes after the next render: the new URL, or the Connect button of a disconnected card. */
  const focus = useRef<{ service: TipService; target: "url" | "connect" } | null>(null);

  // After the render that shows the new URL, or the card without its connection. A reload of the loader can render
  // the panel before that render (the router applies it in a transition): focus then waits for the target.
  useEffect((): void => {
    const next = focus.current;
    if (next === null) return;
    const selector: string = next.target === "url" ? "[data-tip-url] input" : "[data-tip-connect]";
    const target: HTMLElement | null | undefined = panel.current?.querySelector<HTMLElement>(
      `[data-tip-service="${next.service}"] ${selector}`,
    );
    if (!target) return;
    focus.current = null;
    target.focus();
  });

  function ask(next: Confirming): void {
    setMoved(false);
    setConfirming(next);
  }

  function replace(tip: TipServiceView): void {
    setTips((current: TipServiceView[]) =>
      current.map((item: TipServiceView): TipServiceView => (item.service === tip.service ? tip : item)),
    );
  }

  // A change that needs a recent sign-in goes to the provider of the account, as on the channel cards. Back from it,
  // the owner selects the button again. Without a known provider, the toast shows the server message. When another
  // tab changed the connection (404 or 409), the cards load the state of the server again.
  async function failed(error: unknown): Promise<void> {
    const provider: Provider | undefined = signInProvider ?? (providers.length === 1 ? providers[0] : undefined);
    if (!(error instanceof ApiError && error.code === "reauth_required") || !provider) {
      toast(errorMessage(error), { tone: "error" });
      if (error instanceof ApiError && (error.code === "tip_connected" || error.code === "tip_not_connected"))
        detached(revalidator.revalidate());
      return;
    }
    try {
      await signInAgain(provider, toolsPath("channels"));
    } catch (signInError: unknown) {
      toast(errorMessage(signInError), { tone: "error" });
    }
  }

  async function makeUrl(service: TipService, action: "connect" | "rotate"): Promise<void> {
    setBusy(service);
    const name: string = TIP_SERVICE_NAMES[service];
    try {
      const answer: UrlAnswer = await postJson<UrlAnswer>(`/api/tips/${service}/${action}`, {});
      replace(answer.tip);
      setUrls((current) => ({ ...current, [service]: answer.url }));
      setMoved(true);
      setConfirming(null);
      focus.current = { service, target: "url" };
      toast(t(action === "connect" ? "tips.created" : "tips.rotated", { service: name }));
    } catch (error: unknown) {
      setConfirming(null);
      await failed(error);
    } finally {
      setBusy(null);
    }
  }

  async function disconnect(service: TipService): Promise<void> {
    setBusy(service);
    try {
      const answer = await sendJson<{ tip: TipServiceView }>("DELETE", `/api/tips/${service}`);
      replace(answer.tip);
      forget(service);
      setMoved(true);
      setConfirming(null);
      focus.current = { service, target: "connect" };
      toast(t("tips.disconnected", { service: TIP_SERVICE_NAMES[service] }));
    } catch (error: unknown) {
      setConfirming(null);
      await failed(error);
    } finally {
      setBusy(null);
    }
  }

  /** Forgets the URL, the draft and the problem of a service. */
  function forget(service: TipService): void {
    const without = <T,>(current: Partial<Record<TipService, T>>): Partial<Record<TipService, T>> =>
      Object.fromEntries(Object.entries(current).filter(([key]) => key !== service));
    setUrls(without);
    setDrafts(without);
    setProblems(without);
  }

  async function saveSecret(event: FormEvent<HTMLFormElement>, service: TipService): Promise<void> {
    event.preventDefault();
    const field: HTMLInputElement | null = event.currentTarget.querySelector("input");
    const secret: string = (drafts[service] ?? "").trim();
    if (!TIP_SECRET.test(secret)) {
      setProblems((current) => ({ ...current, [service]: t("tips.secretInvalid") }));
      field?.focus();
      return;
    }
    setBusy(service);
    try {
      const answer = await sendJson<{ tip: TipServiceView }>("PUT", `/api/tips/${service}/secret`, { secret });
      replace(answer.tip);
      setDrafts((current) => ({ ...current, [service]: "" }));
      setProblems((current) => ({ ...current, [service]: undefined }));
      toast(t(SAVED[service]));
    } catch (error: unknown) {
      if (error instanceof ApiError && error.code === "tip_secret_invalid") {
        setProblems((current) => ({ ...current, [service]: t("tips.secretInvalid") }));
        field?.focus();
      } else {
        await failed(error);
      }
    } finally {
      setBusy(null);
    }
  }

  const confirmingName: string = confirming ? TIP_SERVICE_NAMES[confirming.service] : "";
  return (
    <section className="ch-tips" aria-labelledby={titleId} data-tips ref={panel}>
      <h3 id={titleId}>{t("tips.title")}</h3>
      <p className="muted">{t("tips.intro")}</p>
      <ul className="ch-list">
        {tips.map((tip: TipServiceView) => {
          const service: TipService = tip.service;
          const name: string = TIP_SERVICE_NAMES[service];
          const connection = tip.connection;
          const shownUrl: string | undefined = connection ? urls[service] : undefined;
          const state: string = connection?.secretSaved ? t("tips.ready", { service: name }) : t(MISSING[service]);
          const problem: string | undefined = problems[service];
          const fieldId = `tip-secret-${service}`;
          const kept: string | undefined = connection?.secretSaved ? `${fieldId}-kept` : undefined;
          return (
            <li key={service} className="ch-item" data-tip-service={service}>
              {/* Line 1: the service at the left. At the right, the status, or Connect. */}
              <div className="ch-head">
                <span className="ch-pill">
                  <Icon name="heart" size={16} />
                  {name}
                </span>
                {connection && (
                  <span className="ch-who">
                    <span
                      className="ch-state"
                      data-state={connection.secretSaved ? "healthy" : "problem"}
                      title={state}
                      data-tip-state
                    >
                      <Icon name={connection.secretSaved ? "success" : "pending"} size={20} />
                      <span className="sr-only">{state}</span>
                    </span>
                    <span className="ch-account">{t("tips.connected")}</span>
                  </span>
                )}
                {!connection && tip.available && (
                  <button
                    type="button"
                    className="small-button"
                    data-tip-connect
                    aria-label={t("tips.connect", { service: name })}
                    disabled={busy !== null}
                    onClick={() => void makeUrl(service, "connect")}
                  >
                    <Icon name="link" size={16} />
                    {t("channels.connectShort")}
                  </button>
                )}
              </div>
              {!tip.available && <p className="muted">{t("tips.unavailable")}</p>}
              {connection && shownUrl && (
                <div className="ch-tip-url" data-tip-url>
                  <CopyField
                    value={shownUrl}
                    label={t("tips.url", { service: name })}
                    copyLabel={t("tips.copyUrl", { service: name })}
                    copied={t("tips.copied")}
                  />
                  <p>
                    <strong>{t("tips.once")}</strong>
                  </p>
                </div>
              )}
              {connection && !shownUrl && <p className="muted">{t("tips.hidden")}</p>}
              {connection && <p className="muted">{t(STEPS[service])}</p>}
              {connection && !connection.secretSaved && (
                <p className="ch-problem" data-tip-missing>
                  <Icon name="warning" size={16} />
                  <span>{t(MISSING[service])}</span>
                </p>
              )}
              {connection && tip.available && (
                <form className="ch-tip-secret" noValidate onSubmit={(event) => void saveSecret(event, service)}>
                  <label htmlFor={fieldId}>{t(SECRET_LABELS[service])}</label>
                  <div className="ch-tip-secret-row">
                    <input
                      id={fieldId}
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={256}
                      value={drafts[service] ?? ""}
                      disabled={busy !== null}
                      aria-invalid={problem ? true : undefined}
                      aria-describedby={problem ? `${fieldId}-problem` : kept}
                      onChange={(event) => {
                        const value: string = event.currentTarget.value;
                        setDrafts((current) => ({ ...current, [service]: value }));
                      }}
                    />
                    <button type="submit" disabled={busy !== null}>
                      <Icon name="save" />
                      {t(SAVE_LABELS[service])}
                    </button>
                  </div>
                  {problem && (
                    <p id={`${fieldId}-problem`} className="ch-problem">
                      <Icon name="error" size={16} />
                      <span>{problem}</span>
                    </p>
                  )}
                  {connection.secretSaved && !problem && (
                    <p id={`${fieldId}-kept`} className="muted">
                      {t(KEPT[service])}
                    </p>
                  )}
                </form>
              )}
              {/* Line 2: New URL and Disconnect in two equal columns, as on the channel cards. */}
              {connection && (
                <div className="ch-actions">
                  {tip.available && (
                    <button
                      type="button"
                      data-tip-rotate
                      aria-label={t("tips.rotate", { service: name })}
                      disabled={busy !== null}
                      onClick={() => ask({ service, action: "rotate" })}
                    >
                      <Icon name="refresh" />
                      {t("tips.rotateShort")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="danger"
                    data-tip-disconnect
                    aria-label={t("tips.disconnect", { service: name })}
                    disabled={busy !== null}
                    onClick={() => ask({ service, action: "disconnect" })}
                  >
                    <Icon name="close" />
                    {t("channels.disconnectShort")}
                  </button>
                </div>
              )}
              <details className="ch-more">
                <summary>{t("tips.more")}</summary>
                <ul>
                  {NOTES[service].map((id: MessageId) => (
                    <li key={id}>{t(id)}</li>
                  ))}
                </ul>
              </details>
            </li>
          );
        })}
      </ul>
      <Dialog
        open={confirming !== null}
        // A confirmed change moves focus itself: to the new URL, or to Connect.
        returnFocus={!moved}
        onOpenChange={(open: boolean) => {
          if (!open && busy === null) setConfirming(null);
        }}
        title={t(confirming?.action === "rotate" ? "tips.rotateTitle" : "tips.disconnectTitle", {
          service: confirmingName,
        })}
        description={t(confirming?.action === "rotate" ? "tips.rotateBody" : "tips.disconnectBody", {
          service: confirmingName,
        })}
        actions={
          <DialogActions>
            <button
              type="button"
              className="danger"
              disabled={busy !== null}
              onClick={() => {
                if (confirming?.action === "rotate") detached(makeUrl(confirming.service, "rotate"));
                else if (confirming) detached(disconnect(confirming.service));
              }}
            >
              {t(confirming?.action === "rotate" ? "tips.rotate" : "tips.disconnect", { service: confirmingName })}
            </button>
          </DialogActions>
        }
      />
    </section>
  );
}

import { useState, type FormEvent, type ReactNode } from "react";
import { MODERATION_REASONS, type ModerationReason, type PageAction, type StreamerStatus } from "../../types";
import { t, type MessageId } from "../../i18n";
import { reasonLabels } from "../../lib/moderation";
import { StreamerLogo } from "../ui/avatar";
import { DialogActions } from "../ui/dialog";
import { Icon } from "../ui/icon";
import { Req, RequiredNote } from "../ui/required";
import { Select } from "../ui/select";
import { Sheet } from "../ui/sheet";
import { KeyConfirm } from "./key-confirm";
import { AdminRequestError, adminRequest, errorText, needsStepUp } from "./webauthn";

export interface ModeratedPage {
  id: string;
  handle: string;
  name: string;
  logo: string | null;
  avatar: string | null;
  ownerAvatarPreset: number | null;
  status: StreamerStatus;
}

const actionCopy: Record<PageAction, { verb: MessageId; title: MessageId; body: MessageId; done: MessageId }> = {
  freeze: {
    verb: "moderation.freeze",
    title: "moderation.freezeTitle",
    body: "moderation.freezeBody",
    done: "moderation.frozenDone",
  },
  unfreeze: {
    verb: "moderation.unfreeze",
    title: "moderation.unfreezeTitle",
    body: "moderation.unfreezeBody",
    done: "moderation.unfrozenDone",
  },
  suspend: {
    verb: "moderation.suspend",
    title: "moderation.suspendTitle",
    body: "moderation.suspendBody",
    done: "moderation.suspendedDone",
  },
  unsuspend: {
    verb: "moderation.unsuspend",
    title: "moderation.unsuspendTitle",
    body: "moderation.unsuspendBody",
    done: "moderation.unsuspendedDone",
  },
};

export function pageActions(status: StreamerStatus): PageAction[] {
  if (status === "suspended") return ["unsuspend"];
  if (status === "frozen") return ["unfreeze", "suspend"];
  return ["freeze", "suspend"];
}

export function actionLabel(action: PageAction): string {
  return t(actionCopy[action].verb);
}

export function actionIcon(action: PageAction): "lock" | "reset" | "eye-off" | "eye" {
  if (action === "freeze") return "lock";
  if (action === "unfreeze") return "reset";
  if (action === "suspend") return "eye-off";
  return "eye";
}

interface ModerationInput {
  action: PageAction;
  reason: ModerationReason;
  note: string;
  notify: boolean;
  confirmOwnPage: boolean;
}

export type ModerationRetry = "step-up" | "own-page" | "none";

/** What a failed page action asks for: a key step-up, the own-page check box, or nothing (an error only). */
export function moderationRetry(error: unknown): ModerationRetry {
  if (needsStepUp(error)) return "step-up";
  return error instanceof AdminRequestError && error.code === "own_page_confirmation" ? "own-page" : "none";
}

// Moderate with reason, internal note and optional owner notice. Freeze/suspend require step-up within two
// minutes; prompt and retry when needed. The sheet names the page that changes. An admin who freezes or suspends
// the own page confirms it with an extra check box; the server asks for it too (`own_page_confirmation`).
export function ModerateSheet({
  page,
  action,
  ownPage = false,
  onClose,
  onDone,
}: Readonly<{
  page: ModeratedPage;
  action: PageAction;
  ownPage?: boolean;
  onClose: () => void;
  onDone: (message: string) => Promise<void>;
}>): ReactNode {
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [pending, setPending] = useState<ModerationInput | null>(null);
  const [own, setOwn] = useState<boolean>(ownPage);
  // The last input sent: the form shows it again after the server asks for the own-page confirmation.
  const [draft, setDraft] = useState<ModerationInput | null>(null);
  const copy = actionCopy[action];
  const formId = `moderate-${page.id}`;
  const danger: boolean = action === "freeze" || action === "suspend";

  async function send(input: ModerationInput): Promise<void> {
    setBusy(true);
    setError("");
    try {
      const result = await adminRequest<{ emailed?: boolean }>(`/api/admin/streamers/${page.id}`, "POST", input);
      const done: string = t(copy.done, { handle: page.handle });
      if (input.notify) await onDone(`${done} ${t(result.emailed ? "moderation.emailed" : "moderation.inAppOnly")}`);
      else await onDone(done);
    } catch (error_: unknown) {
      const next: ModerationRetry = moderationRetry(error_);
      if (next === "step-up") setPending(input);
      else {
        if (next === "own-page") {
          // Also after a key step-up: leave the key step and show the check box with the input kept.
          setOwn(true);
          setDraft(input);
          setPending(null);
        }
        setError(errorText(error_));
      }
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const reason = data.get("reason");
    if (typeof reason !== "string" || !MODERATION_REASONS.includes(reason as ModerationReason)) {
      setError(t("moderation.chooseReason"));
      return;
    }
    const note = data.get("note");
    const confirmOwnPage: boolean = data.get("own") === "on";
    if (danger && own && !confirmOwnPage) {
      setError(t("moderation.ownPageRequired"));
      return;
    }
    void send({
      action,
      reason: reason as ModerationReason,
      note: typeof note === "string" ? note.trim() : "",
      notify: data.get("notify") === "on",
      confirmOwnPage,
    });
  }

  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      title={pending ? t("keys.confirmTitle") : t(copy.title, { handle: page.handle })}
      name="moderate"
      actions={
        pending ? undefined : (
          <DialogActions>
            <button className={danger ? "danger" : "gold"} type="submit" form={formId} disabled={busy}>
              <Icon name={actionIcon(action)} size={18} />
              {t(copy.verb)}
            </button>
          </DialogActions>
        )
      }
    >
      {pending ? (
        <>
          <p>{t("moderation.sensitive", { action: t(copy.verb), handle: page.handle })}</p>
          <KeyConfirm inDialog onConfirmed={() => send(pending)} />
        </>
      ) : (
        <>
          <div className="person">
            <StreamerLogo streamer={page} className="avatar-48" />
            <div>
              <strong>{page.name}</strong>
              <p className="muted">@{page.handle}</p>
            </div>
          </div>
          <p className="mod-target">{t("moderation.targetPage", { name: page.name, handle: page.handle })}</p>
          <p>{t(copy.body)}</p>
          <form id={formId} className="mod-form" onSubmit={submit}>
            <RequiredNote />
            <div className="field">
              <span className="field-label" id={`${formId}-reason-label`}>
                {t("moderation.reason")}
                <Req />
              </span>
              <Select
                id={`${formId}-reason`}
                name="reason"
                labelledBy={`${formId}-reason-label`}
                placeholder={t("moderation.chooseReason")}
                defaultValue={draft?.reason}
                required
                options={MODERATION_REASONS.map((reason: ModerationReason) => ({
                  value: reason,
                  label: t(reasonLabels[reason]),
                }))}
              />
            </div>
            <label className="field">
              <span className="field-label">{t("moderation.note")}</span>
              <textarea
                name="note"
                rows={3}
                maxLength={1000}
                placeholder={t("moderation.notePlaceholder")}
                defaultValue={draft?.note}
              />
            </label>
            <label className="choice">
              <input type="checkbox" name="notify" defaultChecked={draft ? draft.notify : danger} />
              <span>{t("moderation.notify")}</span>
            </label>
            {danger && own && (
              <label className="choice own-page-confirm">
                <input type="checkbox" name="own" required />
                <span>{t("moderation.ownPageConfirm", { name: page.name })}</span>
              </label>
            )}
            <p className="form-error" role="alert">
              {error}
            </p>
          </form>
        </>
      )}
    </Sheet>
  );
}

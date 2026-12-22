import { useId, useState, type ReactNode } from "react";
import { t } from "../i18n";
import type { Participation } from "../types";
import { errorMessage, postJson } from "./api";
import { Modal } from "./common";
import { Icon } from "./ui/icon";
import { useToast } from "./ui/toast";

// Page blocks for the page owner (docs/moderation.md). The owner blocks the author of a topic, poll or comment on
// the own page. The author can still read the page.

/** The button and confirmation that block one author on the own page. */
export function BlockAuthorButton({
  userId,
  name,
  onBlocked,
}: Readonly<{ userId: string; name: string; onBlocked?: () => void }>): ReactNode {
  const id = useId();
  const toast = useToast();
  const [open, setOpen] = useState<boolean>(false);
  const [reason, setReason] = useState<string>("");
  const [hide, setHide] = useState<boolean>(false);
  const [pending, setPending] = useState<boolean>(false);
  const [error, setError] = useState<string>("");

  async function block(): Promise<void> {
    setPending(true);
    setError("");
    try {
      await postJson<unknown>("/api/page-blocks", {
        action: "block",
        userId,
        reason: reason.trim(),
        ...(hide && { hide }),
      });
      setOpen(false);
      toast(t("block.done", { name }));
      onBlocked?.();
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <button
        type="button"
        aria-label={t("block.buttonLabel", { name })}
        onClick={() => {
          setReason("");
          setHide(false);
          setError("");
          setOpen(true);
        }}
      >
        <Icon name="reject" size={16} />
        {t("block.button")}
      </button>
      <Modal
        open={open}
        onOpenChange={(next: boolean) => {
          if (!pending) setOpen(next);
        }}
        title={t("block.title", { name })}
        description={t("block.body")}
      >
        <label>
          <span>{t("block.reason")}</span>
          <textarea
            id={`${id}-reason`}
            value={reason}
            maxLength={500}
            rows={2}
            onChange={(event) => setReason(event.currentTarget.value)}
          />
          <small>{t("block.reasonHelp")}</small>
        </label>
        <label className="choice">
          <input type="checkbox" checked={hide} onChange={(event) => setHide(event.currentTarget.checked)} />
          <span>
            {t("block.hide")}
            <small>{t("block.hideHelp")}</small>
          </span>
        </label>
        <p role="alert" className="form-error">
          {error}
        </p>
        <div className="modal-actions">
          <button type="button" disabled={pending} onClick={() => setOpen(false)}>
            {t("dialog.cancel")}
          </button>
          <button
            className="danger"
            type="button"
            disabled={pending}
            onClick={() => {
              void block();
            }}
          >
            <Icon name="reject" size={18} />
            {t("block.confirm")}
          </button>
        </div>
      </Modal>
    </>
  );
}

/** Tells a signed-in account that it can read this page but cannot post on it. */
export function ParticipationNotice({ participation }: Readonly<{ participation: Participation }>): ReactNode {
  if (participation === "ok") return null;
  return (
    <p className="participation-notice">
      <Icon name="lock" size={18} />
      <span>{t(participation === "blocked" ? "participation.blocked" : "participation.restricted")}</span>
    </p>
  );
}

/** The short text for a disabled composer. */
export function participationPlaceholder(participation: Participation): string | null {
  if (participation === "blocked") return t("participation.blockedShort");
  if (participation === "restricted") return t("participation.restrictedShort");
  return null;
}

import { useState, type FormEvent, type ReactNode } from "react";
import { MODERATION_REASONS, type AdminPerson, type ModerationReason } from "../../types";
import { t, type MessageId } from "../../i18n";
import { reasonLabels } from "../../lib/moderation";
import { Avatar } from "../ui/avatar";
import { DialogActions } from "../ui/dialog";
import { Icon, type IconName } from "../ui/icon";
import { Req, RequiredNote } from "../ui/required";
import { Select } from "../ui/select";
import { Sheet } from "../ui/sheet";
import { KeyConfirm } from "./key-confirm";
import { adminRequest, errorText, needsStepUp } from "./webauthn";

// Actions on the author of a reported item (docs/moderation.md): a block on the reported page, or a restriction of
// the account on the whole site. Neither action changes the page itself.

export type AuthorAction = "block" | "unblock" | "restrict" | "lift";

export interface AuthorTarget {
  person: AdminPerson & { id: string };
  page: { id: string; name: string };
}

const copy: Record<
  AuthorAction,
  { title: MessageId; body: MessageId; verb: MessageId; done: MessageId; icon: IconName }
> = {
  block: {
    title: "admin.author.blockTitle",
    body: "admin.author.blockBody",
    verb: "admin.author.block",
    done: "admin.author.blockedDone",
    icon: "reject",
  },
  unblock: {
    title: "admin.author.unblockTitle",
    body: "admin.author.unblockBody",
    verb: "admin.author.unblock",
    done: "admin.author.unblockedDone",
    icon: "approve",
  },
  restrict: {
    title: "admin.author.restrictTitle",
    body: "admin.author.restrictBody",
    verb: "admin.author.restrict",
    done: "admin.author.restrictedDone",
    icon: "lock",
  },
  lift: {
    title: "admin.author.liftTitle",
    body: "admin.author.liftBody",
    verb: "admin.author.lift",
    done: "admin.author.liftedDone",
    icon: "lock-open",
  },
};

export function authorActionLabel(action: AuthorAction): string {
  return t(copy[action].verb);
}

export function authorActionIcon(action: AuthorAction): IconName {
  return copy[action].icon;
}

// The request for one action. Block and unblock name the page; restrict and lift name only the account.
function request(action: AuthorAction, target: AuthorTarget, data: FormData): { url: string; body: unknown } {
  const text = (name: string): string => {
    const value = data.get(name);
    return typeof value === "string" ? value.trim() : "";
  };
  if (action === "block" || action === "unblock")
    return {
      url: `/api/admin/streamers/${target.page.id}/blocks`,
      body: {
        action,
        userId: target.person.id,
        reason: action === "block" ? text("reason") : "",
        ...(data.has("hide") && { hide: true }),
      },
    };
  const url = `/api/admin/users/${encodeURIComponent(target.person.id)}/restriction`;
  return action === "restrict"
    ? { url, body: { action, reason: text("reason"), note: text("note") } }
    : { url, body: { action, note: text("note") } };
}

export interface AuthorCall {
  url: string;
  body: unknown;
}

/** After a failed author action: a step-up keeps the call for the key prompt; any other error goes back to the form. */
export function afterAuthorFailure(error: unknown, call: AuthorCall): { pending: AuthorCall | null; error: string } {
  return needsStepUp(error) ? { pending: call, error: "" } : { pending: null, error: errorText(error) };
}

/** The confirmation of one author action. It names the account and, for a block, the page. */
export function AuthorSheet({
  action,
  target,
  onClose,
  onDone,
}: Readonly<{
  action: AuthorAction;
  target: AuthorTarget;
  onClose: () => void;
  onDone: (message: string) => Promise<void>;
}>): ReactNode {
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [pending, setPending] = useState<AuthorCall | null>(null);
  const formId = `author-${action}-${target.person.id}`;
  const vars = { name: target.person.name, page: target.page.name };
  const danger: boolean = action === "block" || action === "restrict";

  async function send(call: AuthorCall): Promise<void> {
    setBusy(true);
    setError("");
    try {
      await adminRequest<unknown>(call.url, "POST", call.body);
      await onDone(t(copy[action].done, vars));
    } catch (error_: unknown) {
      const next = afterAuthorFailure(error_, call);
      setPending(next.pending);
      setError(next.error);
      setBusy(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (action === "restrict" && !MODERATION_REASONS.includes(data.get("reason") as ModerationReason)) {
      setError(t("moderation.chooseReason"));
      return;
    }
    void send(request(action, target, data));
  }

  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      title={pending ? t("keys.confirmTitle") : t(copy[action].title, vars)}
      name="author-action"
      actions={
        pending ? undefined : (
          <DialogActions>
            <button className={danger ? "danger" : "gold"} type="submit" form={formId} disabled={busy}>
              <Icon name={copy[action].icon} size={18} />
              {t(copy[action].verb)}
            </button>
          </DialogActions>
        )
      }
    >
      {pending ? (
        <>
          <p>{t("admin.author.sensitive", vars)}</p>
          <KeyConfirm inDialog onConfirmed={() => send(pending)} />
        </>
      ) : (
        <>
          <div className="person">
            <Avatar url={target.person.avatar} preset={target.person.avatarPreset} className="avatar-48" />
            <div>
              <strong>
                <bdi>{target.person.name}</bdi>
              </strong>
              <p className="muted">
                {action === "block" || action === "unblock"
                  ? t("admin.author.onPage", vars)
                  : t("admin.author.wholeSite")}
              </p>
            </div>
          </div>
          <p>{t(copy[action].body, vars)}</p>
          <form id={formId} className="mod-form" onSubmit={submit}>
            {action === "restrict" && (
              <>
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
                    required
                    options={MODERATION_REASONS.map((reason: ModerationReason) => ({
                      value: reason,
                      label: t(reasonLabels[reason]),
                    }))}
                  />
                </div>
              </>
            )}
            {action === "block" && (
              <>
                <label className="field">
                  <span className="field-label">{t("block.reason")}</span>
                  <textarea name="reason" rows={2} maxLength={500} />
                </label>
                <label className="choice">
                  <input type="checkbox" name="hide" />
                  <span>
                    {t("block.hide")}
                    <small>{t("block.hideHelp")}</small>
                  </span>
                </label>
              </>
            )}
            {(action === "restrict" || action === "lift") && (
              <label className="field">
                <span className="field-label">{t("moderation.note")}</span>
                <textarea name="note" rows={3} maxLength={1000} placeholder={t("moderation.notePlaceholder")} />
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

import { useContext, useId, useState, type ReactNode } from "react";
import { t, type MessageId } from "../../i18n";
import { TIMEOUT_CHOICES, type ChatModeration, type TimeoutSeconds } from "../../lib/chat-moderation";
import { lengthText } from "../timeout-length";
import type { ActivityPlatform } from "../../lib/activity";
import { flaggedRows, careRows, type LiveChatRow, type LiveRow } from "../../lib/live-chat";
import { isViolation } from "../../lib/chat-ai-check";
import { CATEGORY_TEXT } from "../channels/chat-bot-ai-check";
import { detached } from "../../lib/detached";
import { ApiError, errorMessage } from "../api";
import { ControlApiContext, type ControlApi } from "../overlay/control-api";
import { PLATFORM_NAMES } from "../overlay/wasteland/theme";

/** The text for each refusal of the server (`moderation_<result>`, chat-moderation.server.ts). */
const PROBLEMS: Readonly<Record<string, MessageId>> = {
  moderation_off: "tools.live.mod.off",
  moderation_reconnect: "tools.live.mod.reconnect",
  moderation_paused: "tools.live.mod.paused",
  moderation_rate: "tools.live.mod.rate",
  moderation_own: "tools.live.mod.own",
  moderation_no_chat: "tools.live.mod.noChat",
  moderation_refused: "tools.live.mod.refused",
  moderation_gone: "tools.live.mod.gone",
};

function problemText(error: unknown): string {
  const id: MessageId | undefined = error instanceof ApiError && error.code ? PROBLEMS[error.code] : undefined;
  return id ? t(id) : errorMessage(error);
}

/**
 * The moderation of one chat message (docs/chat-bot.md#moderation): Delete, Time out with a length, and Ban, which
 * asks one time. The row changes when the moderation event of the platform comes back in the feed, so a success
 * only closes the bar. A refusal shows its reason in the bar.
 */
export function ModerationBar({ row, onClose }: Readonly<{ row: LiveChatRow; onClose: () => void }>): ReactNode {
  const api: ControlApi = useContext(ControlApiContext);
  const [length, setLength] = useState<TimeoutSeconds>(600);
  const [asking, setAsking] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [problem, setProblem] = useState<string | null>(null);
  const lengthId: string = useId();
  const target = { platform: row.platform, messageId: row.messageId, userId: row.userId };
  const platform: string = PLATFORM_NAMES[row.platform];

  async function run(moderation: ChatModeration): Promise<void> {
    setBusy(true);
    setProblem(null);
    try {
      await api.moderate(moderation);
      setBusy(false);
      onClose();
    } catch (error: unknown) {
      setBusy(false);
      setAsking(false);
      setProblem(problemText(error));
    }
  }

  return (
    <fieldset className="tl-mod" data-chat-mod>
      <legend className="sr-only">{t("tools.live.mod.label", { name: row.name })}</legend>
      {asking ? (
        <fieldset className="tl-mod-confirm">
          <legend>{t("tools.live.mod.banConfirm", { name: row.name, platform })}</legend>
          <button
            type="button"
            className="small-button danger"
            disabled={busy}
            onClick={() => detached(run({ ...target, action: "ban" }))}
          >
            {t("tools.live.mod.ban")}
          </button>
          <button type="button" className="small-button" disabled={busy} onClick={() => setAsking(false)}>
            {t("dialog.cancel")}
          </button>
        </fieldset>
      ) : (
        <>
          <button
            type="button"
            className="small-button"
            disabled={busy}
            onClick={() => detached(run({ ...target, action: "delete" }))}
          >
            {t("tools.live.mod.delete")}
          </button>
          <span className="tl-mod-timeout">
            <label className="sr-only" htmlFor={lengthId}>
              {t("tools.live.mod.length")}
            </label>
            <select
              id={lengthId}
              value={length}
              disabled={busy}
              onChange={(event) => {
                const picked = TIMEOUT_CHOICES.find(
                  (value: TimeoutSeconds): boolean => String(value) === event.currentTarget.value,
                );
                if (picked !== undefined) setLength(picked);
              }}
            >
              {TIMEOUT_CHOICES.map((value: TimeoutSeconds) => (
                <option key={value} value={value}>
                  {lengthText(value)}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="small-button"
              disabled={busy}
              onClick={() => detached(run({ ...target, action: "timeout", durationSec: length }))}
            >
              {t("tools.live.mod.timeout")}
            </button>
          </span>
          <button type="button" className="small-button danger" disabled={busy} onClick={() => setAsking(true)}>
            {t("tools.live.mod.ban")}
          </button>
          <button type="button" className="small-button" disabled={busy} onClick={onClose}>
            {t("tools.live.mod.close")}
          </button>
        </>
      )}
      {problem !== null && (
        <p className="tl-mod-problem" role="alert">
          {problem}
        </p>
      )}
    </fieldset>
  );
}

/**
 * One flagged message in the list of the Live panel: its category, its text, "Not a problem", and the moderation bar
 * when the owner can moderate its platform. The AI check never bans: Ban here is the owner's own click.
 */
function FlaggedItem({ row, moderated }: Readonly<{ row: LiveChatRow; moderated: boolean }>): ReactNode {
  const api: ControlApi = useContext(ControlApiContext);
  const [busy, setBusy] = useState<boolean>(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState<boolean>(false);
  const category: string = row.flag === null || !isViolation(row.flag) ? "" : t(CATEGORY_TEXT[row.flag]);

  async function release(): Promise<void> {
    setBusy(true);
    setProblem(null);
    try {
      await api.release({ platform: row.platform, messageId: row.messageId });
    } catch (error: unknown) {
      setProblem(problemText(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="tl-flagged-item" data-flagged={row.id}>
      <p>
        <strong>
          <bdi>{row.name}</bdi>
        </strong>{" "}
        <span className="muted">
          {PLATFORM_NAMES[row.platform]} · {category}
        </span>
      </p>
      <p className="tl-flagged-text" dir="auto">
        {row.fragments.map((fragment) => (fragment.type === "text" ? fragment.text : fragment.name)).join("")}
        {row.truncated && "…"}
      </p>
      <div className="tl-actions">
        <button
          type="button"
          className="small-button"
          disabled={busy}
          data-flagged-release
          onClick={() => detached(release())}
        >
          {t("tools.live.flagged.release")}
        </button>
        {moderated && !row.removed && !open && (
          <button type="button" className="small-button" onClick={() => setOpen(true)}>
            {t("tools.live.mod.open", { name: row.name })}
          </button>
        )}
      </div>
      {row.removed && <p className="muted">{t("overlay.chat.removed")}</p>}
      {moderated && !row.removed && open && <ModerationBar row={row} onClose={() => setOpen(false)} />}
      {problem !== null && (
        <p className="tl-mod-problem" role="alert">
          {problem}
        </p>
      )}
    </li>
  );
}

/** The text of a message in a list of the Live panel. */
function rowText(row: LiveChatRow): string {
  const text: string = row.fragments
    .map((fragment) => (fragment.type === "text" ? fragment.text : fragment.name))
    .join("");
  return row.truncated ? `${text}…` : text;
}

/**
 * One message with the care flag (docs/chat-bot.md#care-flag): its viewer, its text, "Show on overlay" and
 * "Dismiss". It has no moderation: the message is not a violation.
 */
function CareItem({ row, onDismiss }: Readonly<{ row: LiveChatRow; onDismiss: () => void }>): ReactNode {
  const api: ControlApi = useContext(ControlApiContext);
  const [busy, setBusy] = useState<boolean>(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function show(): Promise<void> {
    setBusy(true);
    setProblem(null);
    try {
      await api.release({ platform: row.platform, messageId: row.messageId });
    } catch (error: unknown) {
      setProblem(problemText(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="tl-care-item" data-care={row.id}>
      <p>
        <strong>
          <bdi>{row.name}</bdi>
        </strong>{" "}
        <span className="muted">{PLATFORM_NAMES[row.platform]}</span>
      </p>
      <p className="tl-flagged-text" dir="auto">
        {rowText(row)}
      </p>
      <div className="tl-actions">
        <button type="button" className="small-button" disabled={busy} data-care-show onClick={() => detached(show())}>
          {t("tools.live.care.show")}
        </button>
        <button type="button" className="small-button" disabled={busy} data-care-dismiss onClick={onDismiss}>
          {t("tools.live.care.dismiss")}
        </button>
      </div>
      {problem !== null && (
        <p className="tl-mod-problem" role="alert">
          {problem}
        </p>
      )}
    </li>
  );
}

/**
 * The messages with the care flag, the newest first, apart from the violations and in a calm style. Dismiss takes a
 * message off this list in this panel only; the message stays off the overlay. Nothing shows without one.
 */
export function CareList({ rows }: Readonly<{ rows: readonly LiveRow[] }>): ReactNode {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set<string>());
  const support: LiveChatRow[] = careRows(rows).filter((row: LiveChatRow): boolean => !dismissed.has(row.id));
  if (support.length === 0) return null;
  return (
    <section className="tl-care" aria-label={t("tools.live.care.title")} data-care-list>
      <h3 className="tl-flagged-title">{t("tools.live.care.title")}</h3>
      <p className="muted">{t("tools.live.care.note")}</p>
      <ul className="tl-flagged-items">
        {support.map((row: LiveChatRow) => (
          <CareItem
            key={row.id}
            row={row}
            onDismiss={() => setDismissed((before) => new Set<string>([...before, row.id]))}
          />
        ))}
      </ul>
    </section>
  );
}

/**
 * The messages that the AI check flagged (docs/chat-bot.md#ai-check), the newest first. They do not show on the
 * overlay. The note says that the platform's own chat can still show them. Nothing shows without a flagged message.
 */
export function FlaggedList({
  rows,
  moderated,
}: Readonly<{ rows: readonly LiveRow[]; moderated: ReadonlySet<ActivityPlatform> }>): ReactNode {
  const flagged: LiveChatRow[] = flaggedRows(rows);
  if (flagged.length === 0) return null;
  return (
    <section className="tl-flagged" aria-label={t("tools.live.flagged.title")} data-flagged-list>
      <h3 className="tl-flagged-title">{t("tools.live.flagged.title")}</h3>
      <p className="muted">{t("tools.live.flagged.note")}</p>
      <ul className="tl-flagged-items">
        {flagged.map((row: LiveChatRow) => (
          <FlaggedItem key={row.id} row={row} moderated={moderated.has(row.platform)} />
        ))}
      </ul>
    </section>
  );
}

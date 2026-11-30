import { useContext, useId, useState, type ReactNode } from "react";
import { intlLocale, t, type MessageId } from "../../i18n";
import { TIMEOUT_CHOICES, type ChatModeration, type TimeoutSeconds } from "../../lib/chat-moderation";
import type { LiveChatRow } from "../../lib/live-chat";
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

/** A timeout length in words of the locale, for example "10 minutes" or "1 hour". */
function lengthText(seconds: TimeoutSeconds): string {
  const unit: "minute" | "hour" = seconds < 3600 ? "minute" : "hour";
  const count: number = unit === "minute" ? seconds / 60 : seconds / 3600;
  return new Intl.NumberFormat(intlLocale(), { style: "unit", unit, unitDisplay: "long" }).format(count);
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

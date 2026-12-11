import { useEffect, useId, useState, type ReactNode } from "react";
import { intlLocale, t } from "../../i18n";
import { AI_CATEGORIES, type AiCategory, type NaughtyChatter } from "../../lib/chat-ai-check";
import { TIMEOUT_CHOICES, type ChatModeration, type TimeoutSeconds } from "../../lib/chat-moderation";
import { detached } from "../../lib/detached";
import { errorMessage, postJson, requestJson } from "../api";
import { CATEGORY_TEXT } from "../channels/chat-bot-ai-check";
import { PLATFORM_NAMES } from "../overlay/wasteland/theme";
import { lengthText } from "../timeout-length";
import { useToast } from "../ui/toast";

/**
 * The naughty list of Streamer tools (docs/chat-bot.md#naughty-list): the viewers with violations of the AI check in
 * the last 90 days, with their counts for each category, when they were last seen, and "Recommended: consider a ban"
 * from 3 violations. It is information only: it never starts or changes an automatic action. Ban and Time out here are
 * the owner's own clicks. A viewer that the owner bans leaves the list.
 */

function day(at: number): string {
  return new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium" }).format(at);
}

function ChatterItem({ chatter, onBanned }: Readonly<{ chatter: NaughtyChatter; onBanned: () => void }>): ReactNode {
  const [length, setLength] = useState<TimeoutSeconds>(600);
  const [asking, setAsking] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const toast = useToast();
  const lengthId: string = useId();
  const platform: string = PLATFORM_NAMES[chatter.platform];
  const target = { platform: chatter.platform, userId: chatter.userId };

  async function run(moderation: ChatModeration): Promise<void> {
    setBusy(true);
    try {
      await postJson<{ result: "done" }>("/api/chat-bot/moderate", moderation);
      toast(t("tools.naughty.done"));
      if (moderation.action === "ban") onBanned();
    } catch (error: unknown) {
      toast(errorMessage(error), { tone: "error" });
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }

  return (
    <li className="report-naughty-item" data-naughty={`${chatter.platform}:${chatter.userId}`}>
      <p>
        <strong>
          <bdi>{chatter.name}</bdi>
        </strong>{" "}
        <span className="report-meta">
          {platform} · {t("tools.naughty.lastSeen", { date: day(chatter.lastSeen) })}
        </span>
      </p>
      <p className="report-meta">
        {t("tools.naughty.total", { count: chatter.total })}
        {AI_CATEGORIES.filter((category: AiCategory): boolean => (chatter.counts[category] ?? 0) > 0).map(
          (category: AiCategory) => (
            <span key={category}>
              {" · "}
              {t("tools.naughty.count", { category: t(CATEGORY_TEXT[category]), count: chatter.counts[category] ?? 0 })}
            </span>
          ),
        )}
        {" · "}
        {t("tools.naughty.timeouts", { count: chatter.timeouts })}
      </p>
      {chatter.recommendBan && (
        <p className="report-naughty-advice" data-naughty-advice="">
          {t("tools.naughty.recommend")}
        </p>
      )}
      {asking ? (
        <fieldset className="tl-mod-confirm">
          <legend>{t("tools.live.mod.banConfirm", { name: chatter.name, platform })}</legend>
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
        <div className="tl-actions">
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
          <button type="button" className="small-button danger" disabled={busy} onClick={() => setAsking(true)}>
            {t("tools.live.mod.ban")}
          </button>
        </div>
      )}
    </li>
  );
}

/** The list without the chatter that the owner banned. */
function withoutChatter(list: NaughtyChatter[] | null, chatter: NaughtyChatter): NaughtyChatter[] {
  return (list ?? []).filter(
    (item: NaughtyChatter): boolean => !(item.platform === chatter.platform && item.userId === chatter.userId),
  );
}

export function NaughtyList(): ReactNode {
  const [chatters, setChatters] = useState<NaughtyChatter[] | null>(null);
  const [error, setError] = useState<string>("");

  useEffect((): (() => void) => {
    let current = true;
    requestJson<{ chatters: NaughtyChatter[] }>("/api/chat-bot/naughty-list").then(
      (value): void => {
        if (current) setChatters(value.chatters);
      },
      (error_: unknown): void => {
        if (current) setError(errorMessage(error_));
      },
    );
    return (): void => {
      current = false;
    };
  }, []);

  function removeChatter(chatter: NaughtyChatter): void {
    setChatters((list) => withoutChatter(list, chatter));
  }

  return (
    <section aria-labelledby="report-naughty" className="report-part report-panel" data-naughty-list="">
      <h2 id="report-naughty" className="report-h2">
        {t("tools.naughty.title")}
      </h2>
      <p className="report-meta">{t("tools.naughty.intro")}</p>
      {error !== "" && <p role="alert">{error}</p>}
      {chatters === null && error === "" && <p className="report-meta">{t("tools.reports.loading")}</p>}
      {chatters?.length === 0 && <p>{t("tools.naughty.empty")}</p>}
      {chatters !== null && chatters.length > 0 && (
        <ul className="report-list report-naughty">
          {chatters.map((chatter: NaughtyChatter) => (
            <ChatterItem
              key={`${chatter.platform}:${chatter.userId}`}
              chatter={chatter}
              onBanned={() => removeChatter(chatter)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

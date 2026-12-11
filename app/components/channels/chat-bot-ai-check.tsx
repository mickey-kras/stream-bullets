import type { ReactNode } from "react";
import { intlLocale, t, type MessageId } from "../../i18n";
import { AI_CATEGORIES, AI_MODES, type AiCategory, type AiCheckSettings, type AiMode } from "../../lib/chat-ai-check";
import { detached } from "../../lib/detached";
import type { ChatBotEditor } from "./chat-bot-lists";

/**
 * The AI check of the chatbot panel (docs/chat-bot.md#ai-check), in the part of the automatic filters: the switch,
 * what happens to a flagged message, the categories, and the delay of the overlay. The help text states the rules: the
 * check never bans, and the ladder of timeouts counts in one stream only.
 */

export const CATEGORY_TEXT: Readonly<Record<AiCategory, MessageId>> = {
  violence: "chatBot.ai.category.violence",
  sexual: "chatBot.ai.category.sexual",
  harassment: "chatBot.ai.category.harassment",
  spam: "chatBot.ai.category.spam",
};

const MODE_TEXT: Readonly<Record<AiMode, MessageId>> = {
  hide: "chatBot.ai.modeHide",
  timeout: "chatBot.ai.modeTimeout",
};

/** The delays of the overlay that the owner can pick, in milliseconds. */
export const HOLD_CHOICES: readonly number[] = [1_000, 1_500, 2_000, 3_000];

function seconds(ms: number): string {
  return new Intl.NumberFormat(intlLocale(), { style: "unit", unit: "second", unitDisplay: "long" }).format(ms / 1000);
}

export function AiCheck({ editor }: Readonly<{ editor: ChatBotEditor }>): ReactNode {
  const settings: AiCheckSettings = editor.settings.aiCheck;
  return (
    <fieldset className="ch-bot-commands" data-chat-bot-ai="">
      <legend>{t("chatBot.ai.title")}</legend>
      <p className="muted">{t("chatBot.ai.intro")}</p>
      <label className="choice">
        <input
          type="checkbox"
          role="switch"
          checked={settings.enabled}
          aria-checked={settings.enabled}
          disabled={editor.saving}
          onChange={(event) => {
            const enabled: boolean = event.currentTarget.checked;
            detached(editor.save({ aiCheck: { enabled } }));
          }}
        />
        <span>{t("chatBot.ai.enable")}</span>
      </label>
      <p className="muted" data-chat-bot-ai-rule="">
        {t("chatBot.ai.neverBan")}
      </p>
      {settings.enabled && (
        <>
          <label className="ch-bot-wait">
            <span>{t("chatBot.ai.mode")}</span>
            <select
              value={settings.mode}
              disabled={editor.saving}
              onChange={(event) => {
                const mode: AiMode | undefined = AI_MODES.find(
                  (item: AiMode): boolean => item === event.currentTarget.value,
                );
                if (mode !== undefined) detached(editor.save({ aiCheck: { mode } }));
              }}
            >
              {AI_MODES.map((mode: AiMode) => (
                <option key={mode} value={mode}>
                  {t(MODE_TEXT[mode])}
                </option>
              ))}
            </select>
          </label>
          <p className="muted" data-chat-bot-ai-ladder="">
            {t("chatBot.ai.timeoutHelp")}
          </p>
          <fieldset className="ch-bot-commands">
            <legend>{t("chatBot.ai.categories")}</legend>
            {AI_CATEGORIES.map((category: AiCategory) => (
              <label key={category} className="choice" data-chat-bot-ai-category={category}>
                <input
                  type="checkbox"
                  checked={settings.categories[category]}
                  disabled={editor.saving}
                  onChange={(event) => {
                    const on: boolean = event.currentTarget.checked;
                    detached(editor.save({ aiCheck: { categories: { [category]: on } } }));
                  }}
                />
                <span>{t(CATEGORY_TEXT[category])}</span>
              </label>
            ))}
          </fieldset>
          <p className="muted" data-chat-bot-ai-support="">
            {t("chatBot.ai.support")}
          </p>
          <label className="ch-bot-wait">
            <span>{t("chatBot.ai.hold")}</span>
            <select
              value={settings.holdMs}
              disabled={editor.saving}
              onChange={(event) => {
                const holdMs: number | undefined = HOLD_CHOICES.find(
                  (ms: number): boolean => String(ms) === event.currentTarget.value,
                );
                if (holdMs !== undefined) detached(editor.save({ aiCheck: { holdMs } }));
              }}
            >
              {HOLD_CHOICES.map((ms: number) => (
                <option key={ms} value={ms}>
                  {seconds(ms)}
                </option>
              ))}
            </select>
          </label>
          <p className="muted">{t("chatBot.ai.holdHelp")}</p>
        </>
      )}
    </fieldset>
  );
}

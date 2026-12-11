import { useState, type ReactNode } from "react";
import { t, type MessageId } from "../../i18n";
import type { ChatBotPatch } from "../../lib/chat-bot";
import {
  BLOCKED_WORDS_MAX,
  BLOCKED_WORD_MAX,
  CAPS_MIN_LETTERS,
  CHAT_FILTERS,
  REPEAT_COUNT,
  blockedWordKey,
  type ChatFilter,
  type ChatFilterSettings,
} from "../../lib/chat-filters";
import { TIMEOUT_CHOICES, type TimeoutSeconds } from "../../lib/chat-moderation";
import { detached } from "../../lib/detached";
import { lengthText } from "../timeout-length";
import { AiCheck } from "./chat-bot-ai-check";
import { DeleteItem, ItemRows, Section, type ChatBotEditor } from "./chat-bot-lists";

/**
 * The automatic filters of the chatbot panel (docs/chat-bot.md#automatic-filters): a switch for each filter, the
 * action of a filter that is on, and the list of blocked words. Each change saves only what changed.
 */

const FILTER_TEXT: Readonly<Record<ChatFilter, MessageId>> = {
  words: "chatBot.filters.words",
  links: "chatBot.filters.links",
  repeats: "chatBot.filters.repeats",
  caps: "chatBot.filters.caps",
};

/** The value of the action list: `delete`, or `timeout:<seconds>`. */
function actionValue(filter: ChatFilterSettings): string {
  return filter.action === "delete" ? "delete" : `timeout:${filter.durationSec}`;
}

/** The change of the settings of a filter for a value of the action list, or null for an unknown value. */
function actionPatch(value: string): Partial<ChatFilterSettings> | null {
  if (value === "delete") return { action: "delete" };
  const seconds = TIMEOUT_CHOICES.find((choice: TimeoutSeconds): boolean => `timeout:${choice}` === value);
  return seconds === undefined ? null : { action: "timeout", durationSec: seconds };
}

function FilterRow({ editor, filter }: Readonly<{ editor: ChatBotEditor; filter: ChatFilter }>): ReactNode {
  const settings: ChatFilterSettings = editor.settings.filters[filter];
  const name: string = t(FILTER_TEXT[filter], { count: filter === "caps" ? CAPS_MIN_LETTERS : REPEAT_COUNT });
  return (
    <div className="ch-bot-command" data-chat-bot-filter={filter}>
      <label className="choice">
        <input
          type="checkbox"
          role="switch"
          checked={settings.enabled}
          aria-checked={settings.enabled}
          disabled={editor.saving}
          onChange={(event) => {
            const enabled: boolean = event.currentTarget.checked;
            detached(editor.save({ filters: { [filter]: { enabled } } }));
          }}
        />
        <span>{name}</span>
      </label>
      {settings.enabled && (
        <label className="ch-bot-wait">
          <span>{t("chatBot.filters.action")}</span>
          <select
            value={actionValue(settings)}
            disabled={editor.saving}
            aria-label={t("chatBot.filters.actionFor", { filter: name })}
            onChange={(event) => {
              const change: Partial<ChatFilterSettings> | null = actionPatch(event.currentTarget.value);
              if (change !== null) detached(editor.save({ filters: { [filter]: change } }));
            }}
          >
            <option value="delete">{t("chatBot.filters.delete")}</option>
            {TIMEOUT_CHOICES.map((seconds: TimeoutSeconds) => (
              <option key={seconds} value={`timeout:${seconds}`}>
                {t("chatBot.filters.timeout", { length: lengthText(seconds) })}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}

function BlockedWords({ editor }: Readonly<{ editor: ChatBotEditor }>): ReactNode {
  const [word, setWord] = useState<string>("");
  const items: string[] = Object.keys(editor.settings.blockedWords);

  function add(): void {
    const key: string | null = blockedWordKey(word);
    if (key === null) {
      editor.notify(t("chatBot.words.invalid", { max: BLOCKED_WORD_MAX }));
      return;
    }
    if (items.includes(key)) {
      editor.notify(t("chatBot.words.twice", { word: key }));
      return;
    }
    const patch: ChatBotPatch = { blockedWords: { [key]: true } };
    detached(
      editor.save(patch).then((saved: boolean): void => {
        if (saved) setWord("");
      }),
    );
  }

  return (
    <fieldset className="ch-bot-commands" data-chat-bot-list="words">
      <legend>
        {t("chatBot.words.title")}{" "}
        <span className="muted">{t("chatBot.count", { count: items.length, max: BLOCKED_WORDS_MAX })}</span>
      </legend>
      <ItemRows
        editor={editor}
        count={items.length}
        max={BLOCKED_WORDS_MAX}
        empty={t("chatBot.words.empty")}
        fullText={t("chatBot.words.full", { max: BLOCKED_WORDS_MAX })}
        addLabel={t("chatBot.words.add")}
        intro={<p className="muted">{t("chatBot.words.intro")}</p>}
        rows={items.map((key: string) => (
          <li key={key} className="ch-bot-item" data-chat-bot-word={key}>
            <div className="ch-bot-item-head">
              <span>{key}</span>
              <DeleteItem
                editor={editor}
                label={t("chatBot.words.delete", { word: key })}
                question={t("chatBot.words.confirm", { word: key })}
                patch={{ blockedWords: { [key]: null } }}
              />
            </div>
          </li>
        ))}
        fields={
          <label className="ch-bot-wide">
            <span>{t("chatBot.words.word")}</span>
            <input
              type="text"
              value={word}
              maxLength={BLOCKED_WORD_MAX * 2}
              aria-label={t("chatBot.words.new")}
              onChange={(event) => setWord(event.currentTarget.value)}
            />
          </label>
        }
        onAdd={add}
      />
    </fieldset>
  );
}

/**
 * The automatic filters: they act only on a platform where moderation is on and the authorization allows it. The list
 * of blocked words shows while its filter is on, and while it has words.
 */
export function ChatFilters({ editor }: Readonly<{ editor: ChatBotEditor }>): ReactNode {
  const { filters, blockedWords } = editor.settings;
  const on: number =
    CHAT_FILTERS.filter((filter: ChatFilter): boolean => filters[filter].enabled).length +
    (editor.settings.aiCheck.enabled ? 1 : 0);
  return (
    <Section data="filters" title={t("chatBot.filters.title")} status={t("chatBot.active", { count: on })}>
      <p className="muted">{t("chatBot.filters.intro")}</p>
      {CHAT_FILTERS.map((filter: ChatFilter) => (
        <FilterRow key={filter} editor={editor} filter={filter} />
      ))}
      {(filters.words.enabled || Object.keys(blockedWords).length > 0) && <BlockedWords editor={editor} />}
      <AiCheck editor={editor} />
    </Section>
  );
}

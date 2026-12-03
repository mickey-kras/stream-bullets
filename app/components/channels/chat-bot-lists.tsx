import { useState, type FormEvent, type ReactNode } from "react";
import { t } from "../../i18n";
import {
  COMMAND_COOLDOWN_MAX_SEC,
  COMMAND_COOLDOWN_MIN_SEC,
  CUSTOM_MAX,
  REPLY_MAX,
  TIMER_INTERVAL_DEFAULT,
  TIMER_INTERVAL_MAX,
  TIMER_INTERVAL_MIN,
  TIMER_MAX,
  TIMER_MESSAGES_MIN,
  chatTextProblem,
  commandNameProblem,
  type ChatBotCustom,
  type ChatBotPatch,
  type ChatBotSettings,
  type ChatBotTimer,
  type ChatTextProblem,
} from "../../lib/chat-bot";
import { detached } from "../../lib/detached";

/**
 * The custom commands and the timers of the chatbot panel (docs/chat-bot.md). Each change of an item saves only that
 * item, under its id, so a second tab keeps its changes of the other items.
 */

/** What the lists need from the panel. */
export interface ChatBotEditor {
  settings: ChatBotSettings;
  saving: boolean;
  /** The text of a field: the draft that the owner typed, else the saved value. */
  value: (key: string, saved: string) => string;
  edit: (key: string, value: string) => void;
  /** Saves the draft of a field when `check` finds no problem (else the toast shows it, and the field goes back). */
  commit: (
    key: string,
    saved: string,
    check: (value: string) => string | null,
    patch: (value: string) => ChatBotPatch,
  ) => void;
  save: (patch: ChatBotPatch) => Promise<boolean>;
  /** Shows a problem with what the owner wrote. */
  notify: (problem: string) => void;
}

/** True when `value` is a whole number from `min` to `max`. */
export function wholeIn(value: string, min: number, max: number): boolean {
  const number: number = Number(value);
  return value.trim() !== "" && Number.isInteger(number) && number >= min && number <= max;
}

/**
 * A new id for an item: `i`, then 15 hex digits of a random UUID. The id starts with a letter, so the order of the
 * items stays. The digits come straight from the UUID, so they are even: no modulo of random bytes.
 */
function newId(): string {
  return `i${crypto.randomUUID().replaceAll("-", "").slice(0, 15)}`;
}

/** The name as a command takes it: no `!` before it, no spaces around it, in lowercase. */
function commandOf(value: string): string {
  return value
    .trim()
    .replace(/^[!！]+/u, "")
    .toLowerCase();
}

function textCheck(value: string): string | null {
  const problem: ChatTextProblem | null = chatTextProblem(value.trim());
  if (problem === null) return null;
  if (problem === "long") return t("chatBot.text.long", { max: REPLY_MAX });
  return t(`chatBot.text.${problem}`);
}

function nameCheck(settings: ChatBotSettings, id: string | null): (value: string) => string | null {
  return (value: string): string | null => {
    const name: string = commandOf(value);
    const problem = commandNameProblem(name, settings, id);
    if (problem === "reserved") return t("chatBot.name.reserved", { command: `!${name}` });
    if (problem === "twice") return t("chatBot.name.twice", { command: `!${name}` });
    return problem === "invalid" ? t("chatBot.name.invalid") : null;
  };
}

export const cooldownCheck = (value: string): string | null =>
  wholeIn(value, COMMAND_COOLDOWN_MIN_SEC, COMMAND_COOLDOWN_MAX_SEC)
    ? null
    : t("chatBot.cooldownInvalid", { min: COMMAND_COOLDOWN_MIN_SEC, max: COMMAND_COOLDOWN_MAX_SEC });

const intervalCheck = (value: string): string | null =>
  wholeIn(value, TIMER_INTERVAL_MIN, TIMER_INTERVAL_MAX)
    ? null
    : t("chatBot.timers.intervalInvalid", { min: TIMER_INTERVAL_MIN, max: TIMER_INTERVAL_MAX });

/** A field that saves on Enter and when it loses focus. */
function Field({
  editor,
  field,
  saved,
  label,
  check,
  patch,
  number,
}: Readonly<{
  editor: ChatBotEditor;
  field: string;
  saved: string;
  label: string;
  check: (value: string) => string | null;
  patch: (value: string) => ChatBotPatch;
  number?: { min: number; max: number };
}>): ReactNode {
  const commit = (): void => editor.commit(field, saved, check, patch);
  return (
    <input
      type={number ? "number" : "text"}
      inputMode={number ? "numeric" : undefined}
      min={number?.min}
      max={number?.max}
      step={number ? 1 : undefined}
      maxLength={number ? undefined : REPLY_MAX}
      value={editor.value(field, saved)}
      disabled={editor.saving}
      aria-label={label}
      onChange={(event) => editor.edit(field, event.currentTarget.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
      }}
    />
  );
}

/** The Delete button of an item, which asks one time before it deletes. */
export function DeleteItem({
  editor,
  label,
  question,
  patch,
}: Readonly<{ editor: ChatBotEditor; label: string; question: string; patch: ChatBotPatch }>): ReactNode {
  const [asking, setAsking] = useState<boolean>(false);
  if (!asking)
    return (
      <button type="button" className="small-button" disabled={editor.saving} onClick={() => setAsking(true)}>
        {label}
      </button>
    );
  return (
    <fieldset className="ch-bot-confirm">
      <legend>{question}</legend>
      <button
        type="button"
        className="small-button danger"
        disabled={editor.saving}
        onClick={() => detached(editor.save(patch).then((): void => setAsking(false)))}
      >
        {t("common.delete")}
      </button>
      <button type="button" className="small-button" onClick={() => setAsking(false)}>
        {t("dialog.cancel")}
      </button>
    </fieldset>
  );
}

function CustomCommand({
  editor,
  id,
  item,
}: Readonly<{ editor: ChatBotEditor; id: string; item: ChatBotCustom }>): ReactNode {
  const command = `!${item.name}`;
  return (
    <li className="ch-bot-item" data-chat-bot-custom={id}>
      <div className="ch-bot-item-head">
        <label className="choice">
          <input
            type="checkbox"
            role="switch"
            checked={item.enabled}
            aria-checked={item.enabled}
            disabled={editor.saving}
            aria-label={t("chatBot.custom.on", { command })}
            onChange={(event) => {
              const enabled: boolean = event.currentTarget.checked;
              detached(editor.save({ custom: { [id]: { enabled } } }));
            }}
          />
          <code>{command}</code>
        </label>
        <DeleteItem
          editor={editor}
          label={t("chatBot.custom.delete", { command })}
          question={t("chatBot.custom.confirm", { command })}
          patch={{ custom: { [id]: null } }}
        />
      </div>
      <div className="ch-bot-item-fields">
        <label>
          <span>{t("chatBot.custom.name")}</span>
          <Field
            editor={editor}
            field={`custom:${id}:name`}
            saved={item.name}
            label={t("chatBot.custom.nameFor", { command })}
            check={nameCheck(editor.settings, id)}
            patch={(value: string): ChatBotPatch => ({ custom: { [id]: { name: commandOf(value) } } })}
          />
        </label>
        <label className="ch-bot-wide">
          <span>{t("chatBot.custom.reply")}</span>
          <Field
            editor={editor}
            field={`custom:${id}:reply`}
            saved={item.reply}
            label={t("chatBot.custom.replyFor", { command })}
            check={textCheck}
            patch={(value: string): ChatBotPatch => ({ custom: { [id]: { reply: value } } })}
          />
        </label>
        <label className="ch-bot-wait">
          <span>{t("chatBot.cooldown")}</span>
          <Field
            editor={editor}
            field={`custom:${id}:cooldownSec`}
            saved={String(item.cooldownSec)}
            label={t("chatBot.cooldownFor", { command })}
            check={cooldownCheck}
            patch={(value: string): ChatBotPatch => ({ custom: { [id]: { cooldownSec: Number(value) } } })}
            number={{ min: COMMAND_COOLDOWN_MIN_SEC, max: COMMAND_COOLDOWN_MAX_SEC }}
          />
        </label>
      </div>
    </li>
  );
}

/** A part of the panel that stays closed until the owner opens it. Its line shows the title and a short status. */
export function Section({
  data,
  title,
  status,
  children,
}: Readonly<{
  data: string;
  title: string;
  status: string;
  children: ReactNode;
}>): ReactNode {
  return (
    <details className="ch-more ch-bot-section" aria-label={title} data-chat-bot-section={data}>
      <summary>
        {title} <span className="muted">{status}</span>
      </summary>
      <div className="ch-bot-section-body">{children}</div>
    </details>
  );
}

/** The rows of a list, and the form that adds an item until the list is full. */
export function ItemRows({
  editor,
  count,
  max,
  empty,
  fullText,
  addLabel,
  intro,
  rows,
  fields,
  onAdd,
}: Readonly<{
  editor: ChatBotEditor;
  count: number;
  max: number;
  empty: string;
  fullText: string;
  addLabel: string;
  intro?: ReactNode;
  rows: ReactNode;
  fields: ReactNode;
  onAdd: () => void;
}>): ReactNode {
  return (
    <>
      {intro}
      {count === 0 && <p className="muted">{empty}</p>}
      <ul className="ch-bot-items">{rows}</ul>
      {count >= max ? (
        <p className="muted">{fullText}</p>
      ) : (
        <form
          className="ch-bot-add"
          onSubmit={(event: FormEvent<HTMLFormElement>): void => {
            event.preventDefault();
            onAdd();
          }}
        >
          {fields}
          <button type="submit" className="small-button" disabled={editor.saving}>
            {addLabel}
          </button>
        </form>
      )}
    </>
  );
}

export function CustomCommands({ editor }: Readonly<{ editor: ChatBotEditor }>): ReactNode {
  const [name, setName] = useState<string>("");
  const [reply, setReply] = useState<string>("");
  const items: [string, ChatBotCustom][] = Object.entries(editor.settings.custom);

  function add(): void {
    const problem: string | null = nameCheck(editor.settings, null)(name) ?? textCheck(reply);
    if (problem !== null) {
      editor.notify(problem);
      return;
    }
    const id: string = newId();
    detached(
      editor.save({ custom: { [id]: { name: commandOf(name), reply: reply.trim() } } }).then((saved: boolean): void => {
        if (!saved) return;
        setName("");
        setReply("");
      }),
    );
  }

  return (
    <Section
      data="custom"
      title={t("chatBot.custom.title")}
      status={t("chatBot.count", { count: items.length, max: CUSTOM_MAX })}
    >
      <ItemRows
        editor={editor}
        count={items.length}
        max={CUSTOM_MAX}
        empty={t("chatBot.custom.empty")}
        fullText={t("chatBot.custom.full", { max: CUSTOM_MAX })}
        addLabel={t("chatBot.custom.add")}
        rows={items.map(([id, item]) => (
          <CustomCommand key={id} editor={editor} id={id} item={item} />
        ))}
        fields={
          <>
            <label>
              <span>{t("chatBot.custom.name")}</span>
              <input
                type="text"
                value={name}
                maxLength={33}
                placeholder="!hello"
                aria-label={t("chatBot.custom.newName")}
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </label>
            <label className="ch-bot-wide">
              <span>{t("chatBot.custom.reply")}</span>
              <input
                type="text"
                value={reply}
                maxLength={REPLY_MAX}
                aria-label={t("chatBot.custom.newReply")}
                onChange={(event) => setReply(event.currentTarget.value)}
              />
            </label>
          </>
        }
        onAdd={add}
      />
    </Section>
  );
}

function Timer({
  editor,
  id,
  timer,
  number,
}: Readonly<{ editor: ChatBotEditor; id: string; timer: ChatBotTimer; number: number }>): ReactNode {
  return (
    <li className="ch-bot-item" data-chat-bot-timer={id}>
      <div className="ch-bot-item-head">
        <label className="choice">
          <input
            type="checkbox"
            role="switch"
            checked={timer.enabled}
            aria-checked={timer.enabled}
            disabled={editor.saving}
            onChange={(event) => {
              const enabled: boolean = event.currentTarget.checked;
              detached(editor.save({ timers: { [id]: { enabled } } }));
            }}
          />
          <span>{t("chatBot.timers.label", { number })}</span>
        </label>
        <DeleteItem
          editor={editor}
          label={t("chatBot.timers.delete", { number })}
          question={t("chatBot.timers.confirm", { number })}
          patch={{ timers: { [id]: null } }}
        />
      </div>
      <div className="ch-bot-item-fields">
        <label className="ch-bot-wide">
          <span>{t("chatBot.timers.message")}</span>
          <Field
            editor={editor}
            field={`timer:${id}:message`}
            saved={timer.message}
            label={t("chatBot.timers.messageFor", { number })}
            check={textCheck}
            patch={(value: string): ChatBotPatch => ({ timers: { [id]: { message: value } } })}
          />
        </label>
        <label className="ch-bot-wait">
          <span>{t("chatBot.timers.interval")}</span>
          <Field
            editor={editor}
            field={`timer:${id}:intervalMin`}
            saved={String(timer.intervalMin)}
            label={t("chatBot.timers.intervalFor", { number })}
            check={intervalCheck}
            patch={(value: string): ChatBotPatch => ({ timers: { [id]: { intervalMin: Number(value) } } })}
            number={{ min: TIMER_INTERVAL_MIN, max: TIMER_INTERVAL_MAX }}
          />
        </label>
      </div>
    </li>
  );
}

export function Timers({ editor, youtube }: Readonly<{ editor: ChatBotEditor; youtube: boolean }>): ReactNode {
  const [message, setMessage] = useState<string>("");
  const [minutes, setMinutes] = useState<string>(String(TIMER_INTERVAL_DEFAULT));
  const items: [string, ChatBotTimer][] = Object.entries(editor.settings.timers);

  function add(): void {
    const problem: string | null = textCheck(message) ?? intervalCheck(minutes);
    if (problem !== null) {
      editor.notify(problem);
      return;
    }
    const id: string = newId();
    detached(
      editor
        .save({ timers: { [id]: { message: message.trim(), intervalMin: Number(minutes) } } })
        .then((saved: boolean): void => {
          if (!saved) return;
          setMessage("");
          setMinutes(String(TIMER_INTERVAL_DEFAULT));
        }),
    );
  }

  return (
    <Section
      data="timers"
      title={t("chatBot.timers.title")}
      status={t("chatBot.count", { count: items.length, max: TIMER_MAX })}
    >
      <ItemRows
        editor={editor}
        count={items.length}
        max={TIMER_MAX}
        empty={t("chatBot.timers.empty")}
        fullText={t("chatBot.timers.full", { max: TIMER_MAX })}
        addLabel={t("chatBot.timers.add")}
        intro={
          <>
            <p className="muted">{t("chatBot.timers.intro", { count: TIMER_MESSAGES_MIN })}</p>
            {(youtube || editor.settings.timersOnYoutube) && (
              <label className="choice">
                <input
                  type="checkbox"
                  role="switch"
                  checked={editor.settings.timersOnYoutube}
                  aria-checked={editor.settings.timersOnYoutube}
                  disabled={editor.saving}
                  onChange={(event) => {
                    const on: boolean = event.currentTarget.checked;
                    detached(editor.save({ timersOnYoutube: on }));
                  }}
                />
                <span>{t("chatBot.timers.youtube")}</span>
              </label>
            )}
          </>
        }
        rows={items.map(([id, timer], index: number) => (
          <Timer key={id} editor={editor} id={id} timer={timer} number={index + 1} />
        ))}
        fields={
          <>
            <label className="ch-bot-wide">
              <span>{t("chatBot.timers.message")}</span>
              <input
                type="text"
                value={message}
                maxLength={REPLY_MAX}
                aria-label={t("chatBot.timers.newMessage")}
                onChange={(event) => setMessage(event.currentTarget.value)}
              />
            </label>
            <label className="ch-bot-wait">
              <span>{t("chatBot.timers.interval")}</span>
              <input
                type="number"
                inputMode="numeric"
                min={TIMER_INTERVAL_MIN}
                max={TIMER_INTERVAL_MAX}
                step={1}
                value={minutes}
                aria-label={t("chatBot.timers.newInterval")}
                onChange={(event) => setMinutes(event.currentTarget.value)}
              />
            </label>
          </>
        }
        onAdd={add}
      />
    </Section>
  );
}

import { DropdownMenu } from "radix-ui";
import { useState, type FormEvent, type ReactNode } from "react";
import { intlLocale, t, tn, type MessageId } from "../i18n";
import type { AnswerRange, AnswerRangeLink, CommentAnswer, TopicOnStream } from "../types";
import { errorMessage, sendJson } from "./api";
import { platformLabel } from "./schedule/format";
import { Icon } from "./ui/icon";

/** A time code as h:mm:ss. */
export function clock(seconds: number): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${Math.floor(seconds / 3600)}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`;
}

/** The largest time code of a range: 48 hours, as the server takes it. */
const MAX_TIME_CODE = 172_800;
/** The step of the buttons beside a time code. */
const NUDGE_S = 5;

/** A typed time code in seconds: h:mm:ss, m:ss or seconds alone. Null for any other text or one past the limit. */
export function parseClock(text: string): number | null {
  const match: RegExpExecArray | null = /^\s*(?:(\d+):)?(?:(\d+):)?(\d+)\s*$/.exec(text);
  if (!match) return null;
  const parts: number[] = [match[1], match[2], match[3]].filter((part) => part !== undefined).map(Number);
  // The last part is the seconds, then the minutes, then the hours.
  const seconds: number = parts.at(-1) ?? 0;
  const minutes: number = parts.at(-2) ?? 0;
  const hours: number = parts.at(-3) ?? 0;
  if (parts.length > 1 && seconds > 59) return null;
  if (parts.length > 2 && minutes > 59) return null;
  const total: number = hours * 3600 + minutes * 60 + seconds;
  return total <= MAX_TIME_CODE ? total : null;
}

/** The length of a range in words: "45 s", "1 min 8 s", or "1 h 2 min". */
export function lengthText(seconds: number): string {
  const whole: number = Math.max(0, Math.round(seconds));
  if (whole >= 3600)
    return t("discussion.lengthHours", { h: Math.floor(whole / 3600), m: Math.floor((whole % 3600) / 60) });
  if (whole >= 60) return t("discussion.lengthMinutes", { m: Math.floor(whole / 60), s: whole % 60 });
  return t("discussion.lengthSeconds", { s: whole });
}

/**
 * The time of a range as its first link has it: "from" the start while the owner replies, else the start and the
 * end, with the length apart. Null: the range has no link, or it is a mark from before the end time code was kept.
 */
function rangeTime(range: AnswerRange): { time: string; length: string | null } | null {
  const link: AnswerRangeLink | undefined = range.links[0];
  if (!link) return null;
  if (range.endedAt === null)
    return { time: t("discussion.answerFrom", { time: clock(link.offsetSeconds) }), length: null };
  if (link.endOffsetSeconds === null) return null;
  return {
    time: `${clock(link.offsetSeconds)}–${clock(link.endOffsetSeconds)}`,
    length: lengthText(link.endOffsetSeconds - link.offsetSeconds),
  };
}

/** The title of a row: for a range in progress and for a range that ended. */
interface RangeWords {
  now: MessageId;
  done: MessageId;
}

const COMMENT_WORDS: RangeWords = { now: "discussion.replyingNow", done: "discussion.answeredTitle" };
const TOPIC_WORDS: RangeWords = { now: "entry.onStream.now", done: "entry.onStream.discussed" };

/** The address of a link to a stream, or null when it must not open: only HTTP and HTTPS. */
function watchHref(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
  } catch {
    return null;
  }
}

/** The stream and its date, in the language of the reader. Empty for a range without a stream. */
function streamText(range: AnswerRange): string[] {
  if (!range.stream) return [];
  return [
    range.stream.titleTranslation ?? range.stream.title,
    new Date(range.stream.startedAt).toLocaleDateString(intlLocale(), { dateStyle: "medium" }),
  ];
}

/** A button for each platform of a range, to its moment in the stream. */
function WatchLinks({ range }: Readonly<{ range: AnswerRange }>): ReactNode {
  const start: string | null = range.links[0] ? clock(range.links[0].offsetSeconds) : null;
  return range.links.map(
    (link: AnswerRangeLink): ReactNode => (
      <a
        key={link.platform}
        className="button-link answer-watch"
        href={watchHref(link.url) ?? undefined}
        target="_blank"
        rel="noopener noreferrer"
        // Each range has a link with this name, so the time tells them apart.
        aria-label={
          start === null ? undefined : t("discussion.watchOn", { platform: platformLabel[link.platform], time: start })
        }
        data-answer-watch={link.platform}
      >
        <Icon name="play" size={14} />
        {platformLabel[link.platform]}
      </a>
    ),
  );
}

/** What the page owner can do with an answered range. */
interface RangeActions {
  busy: boolean;
  /** The comment has another range, so this one can go alone. */
  removable: boolean;
  /** Null: the range has no link, so it has no time code to change. */
  edit: (() => void) | null;
  /** Null: a reply is in progress, and the server takes one reply at a time. */
  again: (() => void) | null;
  remove: () => void;
  unmark: () => void;
}

/** The menu of the actions of a range: change its time, reply again, remove it, or remove the mark. */
function ActionsMenu({ actions }: Readonly<{ actions: RangeActions }>): ReactNode {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild disabled={actions.busy}>
        <button type="button" className="answer-menu-button" aria-label={t("discussion.answerActions")}>
          <Icon name="more" size={18} />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="answer-menu" align="end" sideOffset={4}>
          {actions.edit && (
            <DropdownMenu.Item className="answer-menu-item" onSelect={actions.edit}>
              <Icon name="sort-new" size={18} />
              {t("discussion.editTimeRange")}
            </DropdownMenu.Item>
          )}
          {actions.again && (
            <DropdownMenu.Item className="answer-menu-item" onSelect={actions.again}>
              <Icon name="mic" size={18} />
              {t("discussion.startReplyingAgain")}
            </DropdownMenu.Item>
          )}
          {(actions.edit || actions.again) && <DropdownMenu.Separator className="answer-menu-line" />}
          {actions.removable && (
            <DropdownMenu.Item className="answer-menu-item" data-danger onSelect={actions.remove}>
              <Icon name="trash" size={18} />
              {t("discussion.removeAnswerRange")}
            </DropdownMenu.Item>
          )}
          <DropdownMenu.Item className="answer-menu-item" data-danger onSelect={actions.unmark}>
            <Icon name="trash" size={18} />
            {t("discussion.unmarkAnswered")}
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/**
 * One line for one range: a badge, the title, the stream with its date, the time range with its length, a button
 * to that moment on each platform, and at the end `actions`, the menu of the page owner for a range that ended, or
 * `reply`, the buttons of a reply in progress. On a narrow screen the buttons wrap under the time.
 */
function AnswerRow({
  range,
  words,
  actions,
  reply,
}: Readonly<{
  range: AnswerRange;
  words: RangeWords;
  actions?: RangeActions;
  reply?: ReactNode;
}>): ReactNode {
  const replying: boolean = range.endedAt === null;
  const title: string = t(replying ? words.now : words.done);
  const time = rangeTime(range);
  const meta: string[] = streamText(range);
  return (
    <section className="answer-row" aria-label={title} data-replying={replying || undefined}>
      <span className="answer-row-badge" aria-hidden="true">
        {!replying && <Icon name="check" size={14} />}
      </span>
      <span className="answer-row-text">
        <strong className="answer-row-title">{title}</strong>{" "}
        {(meta.length > 0 || time) && (
          <span className="answer-row-meta">
            {meta.map(
              (part: string, index: number): ReactNode => (
                <span key={part} className={index === 0 ? "answer-row-stream" : undefined}>
                  {part}
                </span>
              ),
            )}
            {time && (
              <span className="answer-row-time" data-answer-range>
                {time.time}
              </span>
            )}
            {time?.length && <span>{time.length}</span>}
          </span>
        )}
      </span>
      {(range.links.length > 0 || actions || reply) && (
        <span className="answer-row-actions">
          <WatchLinks range={range} />
          {actions && !replying && <ActionsMenu actions={actions} />}
          {reply}
        </span>
      )}
    </section>
  );
}

/** One time code of the form, with the buttons that move it by five seconds. */
function TimeCodeField({
  id,
  label,
  value,
  invalid,
  hint,
  earlier,
  later,
  onChange,
}: Readonly<{
  id: string;
  label: string;
  value: string;
  invalid: boolean;
  hint: string;
  earlier: string;
  later: string;
  onChange: (value: string) => void;
}>): ReactNode {
  const nudge = (by: number): void => {
    const seconds: number | null = parseClock(value);
    if (seconds !== null) onChange(clock(Math.min(MAX_TIME_CODE, Math.max(0, seconds + by))));
  };
  const step: string = t("discussion.lengthSeconds", { s: NUDGE_S });
  return (
    <div className="answer-edit-time">
      <div className="answer-edit-field">
        <label htmlFor={id}>{label}</label>
        <input
          id={id}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          required
          value={value}
          aria-invalid={invalid || undefined}
          aria-describedby={hint}
          onChange={(event) => onChange(event.target.value)}
        />
      </div>
      <button type="button" className="answer-nudge" aria-label={earlier} onClick={() => nudge(-NUDGE_S)}>
        −{step}
      </button>
      <button type="button" className="answer-nudge" aria-label={later} onClick={() => nudge(NUDGE_S)}>
        +{step}
      </button>
    </div>
  );
}

/**
 * The time codes of one range, which the page owner can change, as h:mm:ss with steps of five seconds. The links
 * of every platform move together.
 */
function RangeTimeForm({
  range,
  busy,
  send,
  close,
}: Readonly<{
  range: AnswerRange;
  busy: boolean;
  send: (body: unknown) => Promise<boolean>;
  close: () => void;
}>): ReactNode {
  const link: AnswerRangeLink = range.links[0];
  const hasEnd: boolean = link.endOffsetSeconds !== null;
  const [start, setStart] = useState<string>(clock(link.offsetSeconds));
  const [end, setEnd] = useState<string>(clock(link.endOffsetSeconds ?? 0));
  const [checked, setChecked] = useState<boolean>(false);
  const startAt: number | null = parseClock(start);
  const endAt: number | null = hasEnd ? parseClock(end) : null;
  let problem: string = "";
  if (startAt === null || (hasEnd && endAt === null)) problem = t("discussion.timeInvalid");
  else if (endAt !== null && endAt < startAt) problem = t("discussion.endBeforeStart");
  const hint: string = `answer-hint-${range.id}`;
  const meta: string[] = streamText(range);
  return (
    <form
      className="answer-edit"
      aria-label={t("discussion.editTimeRange")}
      noValidate
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        setChecked(true);
        if (problem !== "" || startAt === null) return;
        void send({
          action: "offset",
          rangeId: range.id,
          offsetSeconds: startAt,
          ...(endAt === null ? {} : { endOffsetSeconds: endAt }),
        }).then((saved: boolean) => {
          if (saved) close();
        });
      }}
    >
      <div className="answer-edit-head">
        <span className="answer-card-badge">
          <Icon name="check" size={18} />
        </span>
        <div className="answer-card-text">
          <strong className="answer-card-title">{t("discussion.editTimeRange")}</strong>
          {meta.length > 0 && <span className="answer-card-meta">{meta.join(" · ")}</span>}
        </div>
      </div>
      <div className="answer-edit-times">
        <TimeCodeField
          id={`answer-start-${range.id}`}
          label={t("discussion.answerTime")}
          value={start}
          invalid={checked && startAt === null}
          hint={hint}
          earlier={t("discussion.startEarlier")}
          later={t("discussion.startLater")}
          onChange={setStart}
        />
        {hasEnd && (
          <TimeCodeField
            id={`answer-end-${range.id}`}
            label={t("discussion.answerEndTime")}
            value={end}
            invalid={checked && problem !== "" && startAt !== null}
            hint={hint}
            earlier={t("discussion.endEarlier")}
            later={t("discussion.endLater")}
            onChange={setEnd}
          />
        )}
      </div>
      <p id={hint} className="answer-edit-note">
        {t("discussion.timeHint")}
        {startAt !== null && endAt !== null && endAt >= startAt && (
          <> · {t("discussion.answerLength", { length: lengthText(endAt - startAt) })}</>
        )}
      </p>
      <p className="answer-edit-note">
        {t("discussion.checkMoment")}{" "}
        {range.links.map(
          (item: AnswerRangeLink, index: number): ReactNode => (
            <span key={item.platform}>
              {index > 0 && " · "}
              <a href={watchHref(item.url) ?? undefined} target="_blank" rel="noopener noreferrer">
                {t("discussion.platformAt", {
                  platform: platformLabel[item.platform],
                  time: clock(item.offsetSeconds),
                })}
              </a>
            </span>
          ),
        )}
        . {t("discussion.linksMoveTogether")}
      </p>
      <p className="form-error" role="alert">
        {checked ? problem : ""}
      </p>
      <div className="answer-edit-buttons">
        <button type="button" disabled={busy} onClick={close}>
          {t("dialog.cancel")}
        </button>
        <button type="submit" className="gold" disabled={busy}>
          {t("discussion.saveTimeRange")}
        </button>
      </div>
    </form>
  );
}

/**
 * The time of a topic on stream, for every reader: each time that its card was on a live stream, with the stream,
 * the time range and a link to that moment on each platform, as the mark of a comment has them. The last line
 * tells how many comments of the topic have an answer on stream.
 */
export function TopicOnStreamLine({ onStream }: Readonly<{ onStream: TopicOnStream }>): ReactNode {
  // Only a reply to a reply has a range: the topic has nothing to tell.
  if (onStream.ranges.length === 0 && onStream.answered === 0) return null;
  return (
    <div className="comment-answer topic-on-stream" data-topic-on-stream={onStream.live ? "live" : "done"}>
      {onStream.ranges.length > 0 && (
        <div className="answer-rows">
          {onStream.ranges.map(
            (range: AnswerRange): ReactNode => (
              <AnswerRow key={range.id} range={range} words={TOPIC_WORDS} />
            ),
          )}
        </div>
      )}
      {onStream.answered > 0 && (
        <p className="comment-answer-line" data-topic-answered>
          {tn("entry.onStream.answered", onStream.total, { answered: onStream.answered })}
        </p>
      )}
    </div>
  );
}

/**
 * The "Answered" mark of a comment (#984). Every reader sees each time that the page owner replied: the stream, the
 * time range, and a link to that moment on each platform where the stream was live. The page owner (`owner`) starts
 * and ends a reply, starts again for a further range, removes the mark, and can change the time codes of a range.
 */
export function CommentAnswerLine({
  commentId,
  initial,
  owner,
}: Readonly<{ commentId: string; initial: CommentAnswer | undefined; owner: boolean }>): ReactNode {
  const [answer, setAnswer] = useState<CommentAnswer | null>(initial ?? null);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  // The range whose time codes the owner changes.
  const [editing, setEditing] = useState<string | null>(null);
  async function send(body: unknown): Promise<boolean> {
    setBusy(true);
    setError("");
    try {
      const result = await sendJson<{ answer: CommentAnswer | null }>(
        "POST",
        `/api/comments/${commentId}/answer`,
        body,
      );
      setAnswer(result.answer);
      return true;
    } catch (error_: unknown) {
      setError(errorMessage(error_));
      return false;
    } finally {
      setBusy(false);
    }
  }
  const ranges: readonly AnswerRange[] = answer?.ranges ?? [];
  const open: AnswerRange | undefined = ranges.find((range: AnswerRange): boolean => range.endedAt === null);
  const actions = (range: AnswerRange): RangeActions => ({
    busy,
    removable: ranges.length > 1,
    edit: range.links.length > 0 ? () => setEditing(range.id) : null,
    again: open ? null : () => void send({ action: "start" }),
    remove: () => void send({ action: "unmark", rangeId: range.id }),
    unmark: () => void send({ action: "unmark" }),
  });
  // End or cancel the reply in progress, in its row.
  const replyButtons = (range: AnswerRange): ReactNode => (
    <>
      <button type="button" className="gold" disabled={busy} onClick={() => void send({ action: "end" })}>
        {t("discussion.endReplying")}
      </button>
      <button
        type="button"
        className="text-button"
        disabled={busy}
        onClick={() => void send({ action: "unmark", rangeId: range.id })}
      >
        {t("discussion.cancelReplying")}
      </button>
    </>
  );
  return (
    <div className="comment-answer">
      {ranges.length > 0 && (
        <div className="answer-rows">
          {ranges.map(
            (range: AnswerRange): ReactNode =>
              owner && range.id === editing && range.links.length > 0 ? (
                <RangeTimeForm
                  // A saved time code starts the fields again.
                  key={`${range.id}:${range.links[0].offsetSeconds}:${range.links[0].endOffsetSeconds}`}
                  range={range}
                  busy={busy}
                  send={send}
                  close={() => setEditing(null)}
                />
              ) : (
                <AnswerRow
                  key={range.id}
                  range={range}
                  words={COMMENT_WORDS}
                  actions={owner ? actions(range) : undefined}
                  reply={owner && range.endedAt === null ? replyButtons(range) : undefined}
                />
              ),
          )}
        </div>
      )}
      {owner && !answer && (
        <div className="comment-answer-controls">
          <button type="button" className="text-button" disabled={busy} onClick={() => void send({ action: "start" })}>
            {t("discussion.startReplying")}
          </button>
        </div>
      )}
      {owner && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

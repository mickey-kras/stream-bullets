import { useState, type FormEvent, type ReactNode } from "react";
import { intlLocale, t } from "../i18n";
import type { AnswerRange, AnswerRangeLink, CommentAnswer } from "../types";
import { errorMessage, sendJson } from "./api";
import { platformLabel } from "./schedule/format";
import { Icon } from "./ui/icon";

/** A time code as h:mm:ss. */
export function clock(seconds: number): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${Math.floor(seconds / 3600)}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`;
}

function TimeCodeField({
  label,
  value,
  onChange,
}: Readonly<{ label: string; value: string; onChange: (value: string) => void }>): ReactNode {
  return (
    <label>
      {label}
      <input
        type="number"
        min={0}
        max={172_800}
        step={1}
        required
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}

/**
 * The time of a range as its first link has it: "from" the start while the owner replies, else the start and the
 * end. Null: the range has no link, or it is a mark from before the end time code was kept.
 */
function rangeTime(range: AnswerRange): string | null {
  const link: AnswerRangeLink | undefined = range.links[0];
  if (!link) return null;
  if (range.endedAt === null) return t("discussion.answerFrom", { time: clock(link.offsetSeconds) });
  if (link.endOffsetSeconds === null) return null;
  return `${clock(link.offsetSeconds)}–${clock(link.endOffsetSeconds)}`;
}

/** The ranges that one line shows: a reply in progress alone, else the ranges in a row that have the same stream. */
function rangeLines(ranges: readonly AnswerRange[]): AnswerRange[][] {
  // The UTC day, so the server and the browser make the same lines.
  const day = (range: AnswerRange): string =>
    range.stream ? `${range.stream.title}\n${Math.floor(range.stream.startedAt / 86_400_000)}` : "";
  const lines: AnswerRange[][] = [];
  for (const range of ranges) {
    const line: AnswerRange[] | undefined = lines.at(-1);
    if (line && range.endedAt !== null && line[0].endedAt !== null && day(line[0]) === day(range)) line.push(range);
    else lines.push([range]);
  }
  return lines;
}

function RangeLine({ ranges }: Readonly<{ ranges: readonly AnswerRange[] }>): ReactNode {
  const stream = ranges[0].stream;
  const replying: boolean = ranges[0].endedAt === null;
  const first: AnswerRangeLink | undefined = ranges[0].links[0];
  const text: string = stream
    ? t(replying ? "discussion.replyingOnStream" : "discussion.answeredOnStream", {
        title: stream.titleTranslation ?? stream.title,
        date: new Date(stream.startedAt).toLocaleDateString(intlLocale()),
      })
    : t(replying ? "discussion.replyingNow" : "discussion.answered");
  return (
    <p className="comment-answer-line" data-replying={replying || undefined}>
      <Icon name={replying ? "play" : "check"} size={14} />
      {first ? (
        <a href={first.url} target="_blank" rel="noopener noreferrer">
          {text}
        </a>
      ) : (
        text
      )}
      {ranges.map((range: AnswerRange): ReactNode => {
        const time: string | null = rangeTime(range);
        return (
          range.links.length > 0 && (
            <span className="comment-answer-watch" key={range.id}>
              {time !== null && (
                <span className={replying ? undefined : "comment-answer-range"} data-answer-range>
                  {time}
                </span>
              )}
              <span className="comment-answer-links">
                {range.links.map(
                  (link: AnswerRangeLink): ReactNode => (
                    <a
                      key={link.platform}
                      href={link.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      // Each range has a link with this name, so the time tells them apart.
                      aria-label={time === null ? undefined : `${platformLabel[link.platform]}, ${time}`}
                    >
                      {platformLabel[link.platform]}
                    </a>
                  ),
                )}
              </span>
            </span>
          )
        );
      })}
    </p>
  );
}

/** The time codes of one range, which the page owner can change. `removable`: the comment has another range. */
function RangeTimeForm({
  range,
  removable,
  busy,
  send,
}: Readonly<{
  range: AnswerRange;
  removable: boolean;
  busy: boolean;
  send: (body: unknown) => Promise<void>;
}>): ReactNode {
  const link: AnswerRangeLink = range.links[0];
  const hasEnd: boolean = link.endOffsetSeconds !== null;
  const [start, setStart] = useState<string>(String(link.offsetSeconds));
  const [end, setEnd] = useState<string>(String(link.endOffsetSeconds ?? 0));
  return (
    <form
      className="comment-answer-time"
      aria-label={rangeTime(range) ?? clock(link.offsetSeconds)}
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        void send({
          action: "offset",
          rangeId: range.id,
          offsetSeconds: Number(start),
          ...(hasEnd ? { endOffsetSeconds: Number(end) } : {}),
        });
      }}
    >
      <TimeCodeField label={t("discussion.answerTime")} value={start} onChange={setStart} />
      {hasEnd && <TimeCodeField label={t("discussion.answerEndTime")} value={end} onChange={setEnd} />}
      <button type="submit" disabled={busy}>
        {t("common.save")}
      </button>
      {removable && range.endedAt !== null && (
        <button
          type="button"
          className="text-button"
          disabled={busy}
          onClick={() => void send({ action: "unmark", rangeId: range.id })}
        >
          {t("discussion.removeAnswerRange")}
        </button>
      )}
    </form>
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
  async function send(body: unknown): Promise<void> {
    setBusy(true);
    setError("");
    try {
      const result = await sendJson<{ answer: CommentAnswer | null }>(
        "POST",
        `/api/comments/${commentId}/answer`,
        body,
      );
      setAnswer(result.answer);
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    } finally {
      setBusy(false);
    }
  }
  const ranges: readonly AnswerRange[] = answer?.ranges ?? [];
  const open: AnswerRange | undefined = ranges.find((range: AnswerRange): boolean => range.endedAt === null);
  return (
    <div className="comment-answer">
      {rangeLines(ranges).map(
        (line: AnswerRange[]): ReactNode => (
          <RangeLine key={line[0].id} ranges={line} />
        ),
      )}
      {owner && (
        <div className="comment-answer-controls">
          {open ? (
            <>
              <button type="button" className="gold" disabled={busy} onClick={() => void send({ action: "end" })}>
                {t("discussion.endReplying")}
              </button>
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() => void send({ action: "unmark", rangeId: open.id })}
              >
                {t("discussion.cancelReplying")}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => void send({ action: "start" })}
            >
              {t(answer ? "discussion.startReplyingAgain" : "discussion.startReplying")}
            </button>
          )}
          {answer && !open && (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => void send({ action: "unmark" })}
            >
              {t("discussion.unmarkAnswered")}
            </button>
          )}
          {ranges.map(
            (range: AnswerRange): ReactNode =>
              range.links.length > 0 && (
                <RangeTimeForm
                  // A saved time code starts the fields again.
                  key={`${range.id}:${range.links[0].offsetSeconds}:${range.links[0].endOffsetSeconds}`}
                  range={range}
                  removable={ranges.length > 1}
                  busy={busy}
                  send={send}
                />
              ),
          )}
          <p className="form-error" role="alert">
            {error}
          </p>
        </div>
      )}
    </div>
  );
}

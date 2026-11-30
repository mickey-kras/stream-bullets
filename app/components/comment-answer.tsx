import { useState, type FormEvent, type ReactNode } from "react";
import { intlLocale, t } from "../i18n";
import type { CommentAnswer } from "../types";
import { errorMessage, sendJson } from "./api";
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

function AnswerText({ answer }: Readonly<{ answer: CommentAnswer }>): ReactNode {
  const stream = answer.stream;
  const replying: boolean = answer.endedAt === null;
  if (!stream) return t(replying ? "discussion.replyingNow" : "discussion.answered");
  const values = {
    title: stream.titleTranslation ?? stream.title,
    date: new Date(stream.startedAt).toLocaleDateString(intlLocale()),
  };
  return (
    <>
      <a href={stream.link} target="_blank" rel="noopener noreferrer">
        {t(replying ? "discussion.replyingOnStream" : "discussion.answeredOnStream", values)}
      </a>
      {stream.endOffsetSeconds !== null && (
        <span data-answer-range>
          {clock(stream.offsetSeconds)}–{clock(stream.endOffsetSeconds)}
        </span>
      )}
    </>
  );
}

/**
 * The "Answered" mark of a comment (#984). Every reader sees the mark, and the stream with its time codes when the
 * page was live. The page owner (`owner`) starts and ends the reply, removes the mark, and can change the time codes.
 */
export function CommentAnswerLine({
  commentId,
  initial,
  owner,
}: Readonly<{ commentId: string; initial: CommentAnswer | undefined; owner: boolean }>): ReactNode {
  const [answer, setAnswer] = useState<CommentAnswer | null>(initial ?? null);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [start, setStart] = useState<string>(String(initial?.stream?.offsetSeconds ?? 0));
  const [end, setEnd] = useState<string>(String(initial?.stream?.endOffsetSeconds ?? 0));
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
      setStart(String(result.answer?.stream?.offsetSeconds ?? 0));
      setEnd(String(result.answer?.stream?.endOffsetSeconds ?? 0));
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    } finally {
      setBusy(false);
    }
  }
  const stream = answer?.stream ?? null;
  const replying: boolean = answer !== null && answer.endedAt === null;
  const hasEnd: boolean = stream !== null && stream.endOffsetSeconds !== null;
  return (
    <div className="comment-answer">
      {answer && (
        <p className="comment-answer-line" data-replying={replying || undefined}>
          <Icon name={replying ? "play" : "check"} size={14} />
          <AnswerText answer={answer} />
        </p>
      )}
      {owner && (
        <div className="comment-answer-controls">
          {replying ? (
            <>
              <button type="button" className="gold" disabled={busy} onClick={() => void send({ action: "end" })}>
                {t("discussion.endReplying")}
              </button>
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() => void send({ action: "unmark" })}
              >
                {t("discussion.cancelReplying")}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => void send({ action: answer ? "unmark" : "start" })}
            >
              {t(answer ? "discussion.unmarkAnswered" : "discussion.startReplying")}
            </button>
          )}
          {stream && (
            <form
              className="comment-answer-time"
              onSubmit={(event: FormEvent<HTMLFormElement>) => {
                event.preventDefault();
                void send({
                  action: "offset",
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
            </form>
          )}
          <p className="form-error" role="alert">
            {error}
          </p>
        </div>
      )}
    </div>
  );
}

import { useContext, type ReactNode } from "react";
import { getLocale, t, type MessageId } from "../../i18n";
import { COMMENT_TEXTS, type CommentText, type TopicItem } from "../../lib/overlay-layers";
import { allAnswered, nextStep, previousStep, useShowAnswered } from "../../lib/show-answered";
import type { AnswerRange, AnswerRangeLink, OverlayComment, OverlayData } from "../../types";
import { clock } from "../comment-answer";
import { CommentMarkdown } from "../comment-markdown";
import { useCommentTranslation } from "../comment-translation";
import { ControlApiContext } from "../overlay/control-api";
import type { ControlAction } from "../overlay/use-overlay-state";
import { Icon } from "../ui/icon";

type CardComments = NonNullable<OverlayData["topicComments"]>;

const TEXT_NAMES: Readonly<Record<CommentText, MessageId>> = {
  original: "tools.live.card.text.original",
  translated: "tools.live.card.text.translated",
};

/** The time of a reply in progress as m:ss, and as h:mm:ss from one hour. */
export function elapsed(milliseconds: number): string {
  const time: string = clock(Math.max(0, Math.floor(milliseconds / 1000)));
  return time.startsWith("0:") ? time.slice(2).replace(/^0(\d)/, "$1") : time;
}

/** The state of the reply to what the card shows. */
export type ReplyState = "replying" | "answered" | "stopped" | "notLive";

/**
 * `replying`: the stream is live and the time range is in progress. `answered`: after "Stop replying", with a range
 * that ended. `stopped`: after "Stop replying", without a range. `notLive`: the card wants a range and has none in
 * progress, so no stream is live.
 */
export function replyState(item: Pick<TopicItem, "replying">, reply: AnswerRange | null): ReplyState {
  if (reply?.endedAt === null) return "replying";
  if (item.replying) return "notLive";
  return reply ? "answered" : "stopped";
}

/** The start and the end of a range as its first link has them, or null without the two time codes. */
function rangeTime(range: AnswerRange): string | null {
  const link: AnswerRangeLink | undefined = range.links[0];
  const end: number | null = link?.endOffsetSeconds ?? null;
  return link && end !== null ? `${clock(link.offsetSeconds)}–${clock(end)}` : null;
}

/** The line of the reply: "Replying" with its time, or "Answered" with the time range in the stream. */
function ReplyLine({
  state,
  reply,
  now,
}: Readonly<{ state: ReplyState; reply: AnswerRange | null; now: number }>): ReactNode {
  if (!reply || (state !== "replying" && state !== "answered")) return null;
  const time: string | null = state === "replying" ? elapsed(now - reply.startedAt) : rangeTime(reply);
  let text: string = t("discussion.answered");
  if (state === "replying") text = t("tools.live.card.replying", { time: time ?? "" });
  else if (time !== null) text = t("tools.live.card.answeredAt", { time });
  return (
    <span className="muted tl-now-reply" data-card-reply={state}>
      <Icon name={state === "replying" ? "play" : "check"} size={14} />
      {text}
    </span>
  );
}

/** The comment on the card, in the language of the owner. The overlay has its own text setting. */
function CardComment({ comment, canAsk }: Readonly<{ comment: OverlayComment; canAsk: boolean }>): ReactNode {
  const { text, mentions, control } = useCommentTranslation(comment, canAsk);
  return (
    <div className="tl-now-comment" data-card-comment={comment.id}>
      <span className="muted">{t("tools.live.topics.by", { author: comment.author })}</span>
      <div className="comment-text">
        <CommentMarkdown text={text} mentions={mentions} />
      </div>
      {control}
    </div>
  );
}

/**
 * The topic card on stream, for the owner: the comment that it shows, the steps through the comments of the topic,
 * the text of the comment on the overlay, and the reply. The time range of a reply starts by itself on a live
 * stream. "Stop replying" ends it while the card stays on stream. Without "Show answered", the steps skip the
 * comments with an answer; the numbers count every comment.
 */
export function LiveTopicCard({
  item,
  comments,
  now,
  busy,
  run,
}: Readonly<{
  item: TopicItem;
  comments: CardComments;
  now: number;
  busy: boolean;
  run: (action: ControlAction) => void;
}>): ReactNode {
  // The dock has no session, so it cannot ask for a translation.
  const canAsk: boolean = useContext(ControlApiContext).key === null;
  const showAnswered: boolean = useShowAnswered();
  const { items, total, reply } = comments;
  const at: number = items.findIndex((comment: OverlayComment): boolean => comment.id === item.comment);
  // -1 has no comment before it: "Back to topic" goes there.
  const previous: number = previousStep(items, at, showAnswered);
  const next: number | null = nextStep(items, at, showAnswered);
  const shown: OverlayComment | undefined = items[at];
  const state: ReplyState = replyState(item, reply);
  const set = (patch: Partial<TopicItem>): void => run({ action: "layers", items: { topic: patch } });
  const step = (to: OverlayComment | undefined): void => {
    if (to) set({ comment: to.id });
  };
  let title: string = t("tools.live.card.topic");
  if (shown) title = t("tools.live.card.comment", { n: at + 1, total });
  else if (item.comment !== null) title = t("tools.live.card.commentOther");
  let startLabel: MessageId = "discussion.startReplying";
  if (reply) startLabel = "discussion.startReplyingAgain";
  return (
    <section className="tl-now" aria-label={t("tools.live.card.group")} data-live-card={state}>
      <div className="tl-now-head">
        <span className="tl-state" data-on-air={state === "notLive" ? undefined : true}>
          {t(state === "notLive" ? "tools.live.card.notLive" : "tools.live.onAir")}
        </span>
        <strong data-card-title>{title}</strong>
        <ReplyLine state={state} reply={reply} now={now} />
        {state !== "notLive" && (
          <button
            type="button"
            className="small-button"
            disabled={busy}
            onClick={() => set({ replying: state !== "replying" })}
            data-card-reply-switch
          >
            {t(state === "replying" ? "tools.live.card.stop" : startLabel)}
          </button>
        )}
      </div>
      {shown && <CardComment key={shown.id} comment={shown} canAsk={canAsk} />}
      {total === 0 ? (
        <p className="muted tl-note">{t("tools.live.card.noComments")}</p>
      ) : (
        <div className="tl-now-steps">
          <button
            type="button"
            className="small-button"
            disabled={busy || previous < 0}
            onClick={() => step(items[previous])}
            data-card-step="previous"
          >
            <Icon name="chevron-left" size={16} />
            {t("tools.live.card.previous")}
          </button>
          <button
            type="button"
            className="small-button"
            disabled={busy || next === null}
            onClick={() => step(next === null ? undefined : items[next])}
            data-card-step="next"
          >
            {t("tools.live.card.next")}
            <Icon name="chevron-right" size={16} />
          </button>
          <button
            type="button"
            className="small-button"
            disabled={busy || item.comment === null}
            onClick={() => set({ comment: null })}
            data-card-step="topic"
          >
            {t("tools.live.card.back")}
          </button>
          <fieldset className="ov-seg-field">
            <legend className="field-label">{t("tools.live.card.text")}</legend>
            <div className="seg">
              {COMMENT_TEXTS.map((value: CommentText) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={item.commentText === value}
                  disabled={busy}
                  // The translation on stream is in the language that the owner reads at this moment.
                  onClick={() =>
                    set(
                      value === "translated"
                        ? { commentText: value, commentLocale: getLocale() }
                        : { commentText: value },
                    )
                  }
                  data-card-text={value}
                >
                  {t(TEXT_NAMES[value])}
                </button>
              ))}
            </div>
          </fieldset>
        </div>
      )}
      {allAnswered(comments, showAnswered) && (
        <p className="muted tl-note" data-card-all-answered>
          {t("tools.live.card.allAnswered")}
        </p>
      )}
      <p className="muted tl-note" data-card-note>
        {t(state === "notLive" ? "tools.live.card.notLiveNote" : "tools.live.card.replyNote")}
      </p>
    </section>
  );
}

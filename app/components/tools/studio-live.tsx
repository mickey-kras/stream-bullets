import { ScrollArea } from "radix-ui";
import { useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { getLocale, t, tn } from "../../i18n";
import { copyText } from "../../lib/clipboard";
import { onAnyOutput, type OverlayLayers, type TopicItem } from "../../lib/overlay-layers";
import { MESSAGE_HIDE_PRESETS, shownMessage } from "../../lib/overlay-message";
import { paths } from "../../lib/shell";
import { allAnswered, nextStep, previousStep, useShowAnswered } from "../../lib/show-answered";
import type { OverlayComment, OverlayMessageStyle, OverlayState } from "../../types";
import { errorMessage } from "../api";
import { CommentMarkdown } from "../comment-markdown";
import { useCommentTranslation } from "../comment-translation";
import { ControlApiContext, type ControlApi } from "../overlay/control-api";
import { OVERLAY_MESSAGE_MAX } from "../overlay/layer-properties";
import { overlayPoll, qrTarget, type OverlayPoll, type OverlayScene } from "../overlay/overlay-stage";
import type { ControlAction } from "../overlay/use-overlay-state";
import { PollStatus } from "../poll";
import { Dialog, DialogActions } from "../ui/dialog";
import { IconButton } from "../ui/icon-button";
import { Select, type SelectOption } from "../ui/select";
import { useToast } from "../ui/toast";
import { pollSource } from "./live-poll";
import { elapsed, replyState, type ReplyState } from "./live-topic-card";
import { timeText } from "./live-message";

/*
 * The live controls of the poll, the topic and the message banner in the details panel of the studio. The eye in
 * the head of the panel puts each layer on stream and takes it off, so these controls have no on-air buttons. The
 * OBS dock keeps its own parts (live-poll.tsx, live-topics.tsx, live-message.tsx).
 */

/** True while viewers can vote: the owner did not close the poll and its time is not over. */
function votingOpen(poll: OverlayPoll, now: number): boolean {
  return !poll.revealed && (poll.endsAt === null || poll.endsAt > now);
}

/**
 * The poll of the poll layer: its title, status and votes, then icons to copy the voting link and to show the results
 * on stream, and **Close voting**, which asks first because it does not undo.
 */
export function StudioPoll({
  scene,
  state,
  busy,
  run,
}: Readonly<{
  scene: OverlayScene;
  state: OverlayState;
  busy: boolean;
  run: (action: ControlAction) => void;
}>): ReactNode {
  const toast = useToast();
  const api: ControlApi = useContext(ControlApiContext);
  const [confirming, setConfirming] = useState<boolean>(false);
  const [closing, setClosing] = useState<boolean>(false);
  const layers: OverlayLayers = state.layers;
  const poll: OverlayPoll | undefined = overlayPoll(pollSource(layers), scene.polls, scene.now);
  if (!poll)
    return (
      <p className="muted" data-live-poll-none>
        {t("tools.live.poll.none")}{" "}
        <a className="text-link" href={`${paths.streamer(scene.handle)}?view=polls`}>
          {t("tools.live.poll.open")}
        </a>
      </p>
    );
  const link: string | null = qrTarget(scene, pollSource(layers));

  async function copy(url: string): Promise<void> {
    const copied: boolean = await copyText(url);
    toast(t(copied ? "tools.live.poll.copied" : "contact.copyFallback"), copied ? undefined : { tone: "error" });
  }
  async function close(id: string): Promise<void> {
    setClosing(true);
    try {
      await api.closePoll(scene.handle, id);
      setConfirming(false);
    } catch (error: unknown) {
      toast(errorMessage(error), { tone: "error" });
    } finally {
      setClosing(false);
    }
  }
  return (
    <div className="tl-studio" data-live-part="poll">
      <p className="tl-title" data-live-poll-title>
        {poll.title}
      </p>
      <div className="tl-meta" data-live-poll-status>
        <PollStatus poll={poll} now={scene.now} />
        <span>{tn("poll.votes", poll.total)}</span>
      </div>
      <div className="tl-studio-row" data-live-poll-actions>
        {link && <IconButton label={t("tools.live.poll.copyLink")} icon="copy" onClick={() => void copy(link)} />}
        <IconButton
          label={t("tools.live.poll.results")}
          icon="results"
          aria-pressed={state.showResults}
          disabled={busy}
          onClick={() => run({ action: "showResults", on: !state.showResults })}
          data-live-poll-results
        />
        {poll.mash === null && votingOpen(poll, scene.now) && (
          <button
            type="button"
            className="small-button tl-studio-end"
            disabled={closing}
            onClick={() => setConfirming(true)}
            data-live-poll-close
          >
            {t("tools.live.poll.close")}
          </button>
        )}
      </div>
      <Dialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t("tools.live.poll.closeTitle")}
        description={t("tools.live.poll.closeBody")}
        actions={
          <DialogActions>
            <button
              type="button"
              className="danger"
              aria-disabled={closing}
              onClick={() => {
                if (!closing) void close(poll.id);
              }}
              data-live-poll-close-confirm
            >
              {t("tools.live.poll.close")}
            </button>
          </DialogActions>
        }
      />
    </div>
  );
}

/** No comment: the translation hook asks for nothing while the card shows the topic. */
const NO_COMMENT: Parameters<typeof useCommentTranslation>[0] = { id: "", text: "", mentions: [], translation: null };

/**
 * The topic card of the topic layer. One line names what the card shows ("Topic" or "Comment 3 of 12"), with the
 * translation toggle of a comment with a translation and the reply switch. A comment without a stored translation
 * asks for one, as the comments of the page do. Below it, the text of the card sits between two
 * arrows: the left arrow goes back to the previous comment and then to the topic, the right arrow to the next
 * comment. The text box has a fixed height and scrolls, so the arrows stay in place. The overlay shows the same card.
 * A step shows its comment at once from the loaded list. The saves go one after another, and quick steps save only
 * the last one.
 */
export function StudioTopic({
  scene,
  state,
  busy,
  send,
  titles = {},
}: Readonly<{
  scene: OverlayScene;
  state: OverlayState;
  busy: boolean;
  send: (action: ControlAction) => Promise<boolean>;
  /** The titles in the language of the owner, by topic id. */
  titles?: Readonly<Record<string, string>>;
}>): ReactNode {
  const item: TopicItem = state.layers.items.topic;
  const topic = scene.data.topics.find((entry) => entry.id === item.ref);
  const comments = scene.data.topicComments;
  const items: readonly OverlayComment[] = comments?.items ?? [];
  // Without "Show answered", the arrows skip the comments with an answer. The numbers count every comment.
  const showAnswered: boolean = useShowAnswered();
  // The comment of the last step while its save runs. Undefined: the card shows the saved comment.
  const [stepped, setStepped] = useState<string | null | undefined>(undefined);
  const steps = useRef<Promise<unknown>>(Promise.resolve());
  const lastStep = useRef<number>(0);
  // A step that waits in the queue does not save after the panel closes: a later panel may have saved a newer step.
  useEffect(
    () => (): void => {
      lastStep.current += 1;
    },
    [],
  );
  const current: string | null = stepped === undefined ? item.comment : stepped;
  // -1 for the topic, else the index of the comment. A comment that the list does not hold reads as the topic.
  const at: number = items.findIndex((comment: OverlayComment): boolean => comment.id === current);
  const shown: OverlayComment | undefined = items[at];
  // The dock has no session, so it cannot ask for a translation.
  const canAsk: boolean = useContext(ControlApiContext).key === null;
  const asked = useCommentTranslation(shown ?? NO_COMMENT, canAsk && shown !== undefined);
  // The hook gives a control only when the comment has a translation: stored, or the one that it asked for.
  const hasTranslation: boolean = shown !== undefined && asked.control !== null;
  if (!topic || !comments) return null;
  const { total, reply } = comments;
  const previous: number = previousStep(items, at, showAnswered);
  const next: number | null = nextStep(items, at, showAnswered);
  const replying: ReplyState = replyState(item, reply);
  const set = (patch: Partial<TopicItem>): Promise<boolean> => send({ action: "layers", items: { topic: patch } });
  const go = (index: number): void => {
    const comment: string | null = index < 0 ? null : (items[index]?.id ?? null);
    lastStep.current += 1;
    const step: number = lastStep.current;
    setStepped(comment);
    steps.current = steps.current.then(async (): Promise<void> => {
      if (step !== lastStep.current) return;
      await set({ comment });
      // A failed save shows the saved comment again; the toast of `send` gives the reason.
      if (step === lastStep.current) setStepped(undefined);
    });
  };
  const translated: boolean = item.commentText === "translated";
  const title: string = shown ? t("tools.live.card.comment", { n: at + 1, total }) : t("tools.live.card.topic");
  let body: { text: string; mentions: OverlayComment["mentions"] } | null = null;
  if (shown) body = translated && hasTranslation ? { text: asked.text, mentions: asked.mentions ?? [] } : shown;
  return (
    <div className="tl-studio" data-live-part="topics" data-live-card={replying}>
      <div className="tl-studio-row">
        <strong className="tl-studio-title" data-card-title>
          {title}
        </strong>
        {hasTranslation && (
          <IconButton
            label={t("tools.live.card.translate")}
            icon="translate"
            aria-pressed={translated}
            disabled={busy}
            // The translation on stream is in the language that the owner reads at this moment.
            onClick={() =>
              void set(
                translated ? { commentText: "original" } : { commentText: "translated", commentLocale: getLocale() },
              )
            }
            data-card-text={translated ? "translated" : "original"}
          />
        )}
        {replying !== "notLive" && (
          <button
            type="button"
            className="small-button tl-studio-end"
            disabled={busy}
            onClick={() => void set({ replying: replying !== "replying" })}
            data-card-reply-switch
          >
            {t(replying === "replying" ? "tools.live.card.stop" : "discussion.startReplying")}
          </button>
        )}
      </div>
      <div className="tl-viewer">
        <IconButton
          label={t("tools.live.card.previous")}
          icon="chevron-left"
          disabled={!shown}
          onClick={() => go(previous)}
          data-card-step="previous"
        />
        {/* The box scrolls with the keyboard too, so it takes the focus. */}
        <ScrollArea.Root className="tl-viewer-root">
          <ScrollArea.Viewport asChild tabIndex={0} style={{ overflowY: "auto" }}>
            <div className="tl-viewer-text" aria-label={title} data-card-text-box>
              {shown && body ? (
                <>
                  <span className="muted">{t("tools.live.topics.by", { author: shown.author })}</span>
                  <div className="comment-text" data-card-comment={shown.id}>
                    <CommentMarkdown text={body.text} mentions={body.mentions} />
                  </div>
                </>
              ) : (
                <>
                  <span className="muted">{t("tools.live.topics.by", { author: topic.author })}</span>
                  <p className="tl-viewer-topic">{titles[topic.id] ?? topic.title}</p>
                </>
              )}
            </div>
          </ScrollArea.Viewport>
        </ScrollArea.Root>
        <IconButton
          label={t("tools.live.card.next")}
          icon="chevron-right"
          disabled={next === null}
          onClick={() => {
            if (next !== null) go(next);
          }}
          data-card-step="next"
        />
      </div>
      {allAnswered(comments, showAnswered) && (
        <p className="muted tl-note" data-card-all-answered>
          {t("tools.live.card.allAnswered")}
        </p>
      )}
    </div>
  );
}

/** The two looks of the banner, with their names. The stored values stay `info` and `hype`. */
const LOOKS: readonly (readonly [OverlayMessageStyle, "tools.live.message.calm" | "tools.live.message.loud"])[] = [
  ["info", "tools.live.message.calm"],
  ["hype", "tools.live.message.loud"],
];

/** The wait after the last key before the text goes to the overlay. */
const TYPING_MS = 300;

/**
 * The message banner. The overlay follows the text as the owner types: each pause of TYPING_MS sends it. Without a
 * text the banner does not show on stream. The two looks show a small picture of the banner. "Hide after" is a time
 * of the list, or 0 for a banner that stays. A time that the owner typed in the dock shows as its own entry. Below
 * it, a timed banner on stream counts down, and a banner whose time ended says so: a new text shows it again.
 */
export function StudioMessage({
  state,
  now,
  send,
}: Readonly<{
  state: OverlayState;
  /** Server time. */
  now: number;
  send: (action: ControlAction) => Promise<boolean>;
}>): ReactNode {
  const [text, setText] = useState<string>(state.message);
  const [style, setStyle] = useState<OverlayMessageStyle>(state.messageStyle);
  const [hideAfter, setHideAfter] = useState<number>(state.messageHideAfter);
  const [seen, setSeen] = useState<string>(state.message);
  const [seenStyle, setSeenStyle] = useState<OverlayMessageStyle>(state.messageStyle);
  const [seenHide, setSeenHide] = useState<number>(state.messageHideAfter);
  const [typing, setTyping] = useState<boolean>(false);
  const inputId: string = useId();
  const hideId: string = useId();
  // A text that waits for its pause goes at once when the panel closes.
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const waiting = useRef<(() => void) | null>(null);
  if (state.message !== seen) {
    setSeen(state.message);
    if (!typing) setText(state.message);
  }
  // A look or a time set in another panel shows here, so the next text does not send the old one back.
  if (state.messageStyle !== seenStyle) {
    setSeenStyle(state.messageStyle);
    if (!typing) setStyle(state.messageStyle);
  }
  if (state.messageHideAfter !== seenHide) {
    setSeenHide(state.messageHideAfter);
    if (!typing) setHideAfter(state.messageHideAfter);
  }
  useEffect(
    () => (): void => {
      if (timer.current !== null) clearTimeout(timer.current);
      waiting.current?.();
    },
    [],
  );
  // Saves go one after another, so an older text cannot reach the server last.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const saving = useRef<number>(0);
  const save = (next: { text: string; style: OverlayMessageStyle; hideAfter: number }): void => {
    saving.current += 1;
    setTyping(true);
    const run: Promise<boolean> = queue.current.then(() => send({ action: "message", ...next }));
    queue.current = run;
    // The field stays the owner's while a newer text waits for its pause or its save.
    void run.finally(() => {
      saving.current -= 1;
      setTyping(timer.current !== null || saving.current > 0);
    });
  };
  // A change of the look or the time saves the latest text with it, so a text that waits for its pause does not
  // bring back the old setting.
  const cancelWaiting = (): void => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    waiting.current = null;
  };
  const type = (value: string): void => {
    setText(value);
    setTyping(true);
    if (timer.current !== null) clearTimeout(timer.current);
    const go = (): void => {
      timer.current = null;
      waiting.current = null;
      save({ text: value, style, hideAfter });
    };
    waiting.current = go;
    timer.current = setTimeout(go, TYPING_MS);
  };
  const layerOn: boolean = onAnyOutput(state.layers, "message");
  const onAir: boolean = layerOn && shownMessage(state, now) !== "";
  const ended: boolean = layerOn && state.message !== "" && !onAir;
  const times: number[] = [0, ...MESSAGE_HIDE_PRESETS];
  if (!times.includes(hideAfter)) times.push(hideAfter);
  const options: SelectOption[] = times.map(
    (value: number): SelectOption => ({
      value: String(value),
      label: value === 0 ? t("tools.live.message.hide.stay") : timeText(value),
    }),
  );
  return (
    <div className="tl-studio tl-message" data-live-part="message">
      <div className="tl-field">
        <label className="field-label" htmlFor={inputId}>
          {t("tools.live.message.label")}
        </label>
        <input
          id={inputId}
          maxLength={OVERLAY_MESSAGE_MAX}
          value={text}
          placeholder={t("tools.live.message.typeToShow")}
          onChange={(event) => type(event.currentTarget.value)}
          data-live-message
        />
      </div>
      <fieldset className="ov-seg-field">
        <legend className="field-label">{t("overlay.messageStyle")}</legend>
        <div className="tl-looks">
          {LOOKS.map(([value, name]) => (
            <button
              key={value}
              type="button"
              className="tl-look"
              aria-pressed={style === value}
              onClick={() => {
                setStyle(value);
                cancelWaiting();
                save({ text, style: value, hideAfter });
              }}
              data-live-message-style={value}
            >
              <span className={`tl-look-sample style-${value}`} aria-hidden="true">
                {t("tools.live.message.sample")}
              </span>
              <span>{t(name)}</span>
            </button>
          ))}
        </div>
      </fieldset>
      <div className="tl-field" data-live-message-hide={hideAfter}>
        <span className="field-label" id={hideId}>
          {t("tools.live.message.hide")}
        </span>
        <Select
          labelledBy={hideId}
          options={options}
          value={String(hideAfter)}
          onValueChange={(value: string) => {
            const seconds: number = Number(value);
            setHideAfter(seconds);
            cancelWaiting();
            save({ text, style, hideAfter: seconds });
          }}
        />
      </div>
      {onAir && state.messageUntil > 0 && (
        <p className="muted" data-live-message-left>
          {t("tools.live.message.hidesIn", { time: elapsed(state.messageUntil - now) })}
        </p>
      )}
      {ended && (
        <p className="muted" data-live-message-ended>
          {t("tools.live.message.ended")}
        </p>
      )}
    </div>
  );
}

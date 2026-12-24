import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { createDraftStore, type DiscussionDraft } from "../lib/discussion-draft";
import { CommentAnswerLine } from "./comment-answer";
import { CommentHistory } from "./comment-history";
import { CommentInput } from "./comment-input";
import { useCommentTranslation } from "./comment-translation";
import type { MentionSelection } from "./mention-input";
import { intlLocale, t } from "../i18n";
import { useShell } from "../lib/shell";
import {
  atEdge,
  keepReplyWindows,
  orderReplies,
  orderThreads,
  replyCursor,
  replyParent,
  visibleReplies,
  withPage,
  type ReplyPage,
} from "../lib/threads";
import type {
  Comment,
  CommentThread,
  Participation,
  SortOrder,
  StreamerStatus,
  ThreadSnapshot,
  Viewer,
} from "../types";
import { BlockAuthorButton, ParticipationNotice, participationPlaceholder } from "./block-author";
import { AwaitingReview } from "./awaiting-review";
import { useToast } from "./ui/toast";
import { KeyConfirm } from "./admin/key-confirm";
import { errorMessage, needsStepUp, postJson, requestJson } from "./api";
import { CommentMarkdown } from "./comment-markdown";
import { Avatar, Modal } from "./common";
import { ReportButton } from "./report";
import { SignInDialog } from "./shell/sign-in-dialog";
import { Icon } from "./ui/icon";
import { IconButton } from "./ui/icon-button";
import { Select } from "./ui/select";

export function DeleteButton({
  label,
  onDelete,
  disabled = false,
  text,
}: Readonly<{
  label: string;
  onDelete: () => Promise<void>;
  disabled?: boolean;
  // Visible label when different from the accessible name.
  text?: string;
}>): ReactNode {
  const [open, setOpen] = useState<boolean>(false);
  const [pending, setPending] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  // Admin removals can require fresh step-up.
  const [stepUp, setStepUp] = useState<boolean>(false);
  async function remove(): Promise<void> {
    setPending(true);
    setError("");
    try {
      await onDelete();
      setStepUp(false);
      setOpen(false);
    } catch (error_: unknown) {
      if (needsStepUp(error_)) setStepUp(true);
      else setError(errorMessage(error_));
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      <button type="button" disabled={disabled} aria-label={text ? label : undefined} onClick={() => setOpen(true)}>
        <Icon name="trash" size={16} />
        {text ?? label}
      </button>
      <Modal
        open={open}
        onOpenChange={(next: boolean) => {
          if (!pending) setOpen(next);
        }}
        title={`${label}?`}
        description={t("discussion.deleteBody")}
      >
        <p role="alert" className="form-error">
          {error}
        </p>
        {stepUp && <KeyConfirm inDialog label={label} onConfirmed={remove} />}
        <div className="modal-actions">
          <button type="button" disabled={pending} onClick={() => setOpen(false)}>
            {t("dialog.cancel")}
          </button>
          {!stepUp && (
            <button className="gold" type="button" disabled={pending} onClick={() => void remove()}>
              {pending ? t("discussion.deleting") : label}
            </button>
          )}
        </div>
      </Modal>
    </>
  );
}

const timeUnits: [number, number, Intl.RelativeTimeFormatUnit][] = [
  [60, 1, "second"],
  [3600, 60, "minute"],
  [86_400, 3600, "hour"],
  [2_592_000, 86_400, "day"],
  [31_536_000, 2_592_000, "month"],
  [Number.POSITIVE_INFINITY, 31_536_000, "year"],
];

const relativeFormats = new Map<string, Intl.RelativeTimeFormat>();

function relativeTime(time: number): string {
  const seconds = Math.round((time - Date.now()) / 1000);
  const [, size, unit] = timeUnits.find(([limit]) => Math.abs(seconds) < limit) ?? timeUnits[5];
  const locale: string = intlLocale();
  let formatter: Intl.RelativeTimeFormat | undefined = relativeFormats.get(locale);
  if (formatter === undefined) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    relativeFormats.set(locale, formatter);
  }
  return formatter.format(Math.round(seconds / size), unit);
}

// One shared timer moves every comment age each minute, without rendering the rest of the page.
const minuteListeners = new Set<() => void>();
let minuteTimer: ReturnType<typeof setInterval> | undefined;

function subscribeMinute(listener: () => void): () => void {
  minuteListeners.add(listener);
  minuteTimer ??= setInterval((): void => {
    for (const notify of minuteListeners) notify();
  }, 60_000);
  return (): void => {
    minuteListeners.delete(listener);
    if (minuteListeners.size > 0) return;
    clearInterval(minuteTimer);
    minuteTimer = undefined;
  };
}

const currentMinute = (): number => Math.floor(Date.now() / 60_000);

function CommentTime({ time }: Readonly<{ time: number }>): ReactNode {
  useSyncExternalStore(subscribeMinute, currentMinute, currentMinute);
  return (
    <time dateTime={new Date(time).toISOString()} title={new Date(time).toLocaleString(intlLocale())}>
      {relativeTime(time)}
    </time>
  );
}

function Composer({
  viewer,
  label,
  placeholder,
  disabled,
  value,
  busy,
  onChange,
  onSubmit,
  entryId,
  mentions,
  onMentionsChange,
}: Readonly<{
  viewer: Viewer;
  label: string;
  placeholder: string;
  disabled: boolean;
  value: string;
  busy: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
  entryId: string;
  mentions: MentionSelection[];
  onMentionsChange: (mentions: MentionSelection[]) => void;
}>): ReactNode {
  return (
    <form
      className="composer"
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <Avatar name={viewer.name} url={viewer.avatar} preset={viewer.avatarPreset} />
      <CommentInput
        entryId={entryId}
        value={value}
        mentions={mentions}
        onChange={onChange}
        onMentionsChange={onMentionsChange}
        label={label}
        placeholder={placeholder}
        disabled={disabled || busy}
      />
      <button className="gold" type="submit" disabled={disabled || busy || !value.trim()}>
        <Icon name="send" size={18} />
        {t("discussion.post")}
      </button>
    </form>
  );
}

interface CommentRules {
  viewer: Viewer | null;
  ownerId: string;
  moderator: boolean;
  writable: boolean;
  // Writable, and the viewer is neither blocked on the page nor restricted.
  canPost: boolean;
  busy: boolean;
  reported: Set<string>;
  entryId: string;
  onEdit: (comment: Comment, text: string, mentions: MentionSelection[]) => Promise<void>;
  onLike: (comment: Comment) => void;
  onReply: (comment: Comment) => void;
  onDelete: (comment: Comment) => Promise<void>;
  onReported: (id: string) => void;
  onBlocked: () => void;
}

function CommentActions({
  comment,
  rules,
  onEdit,
}: Readonly<{
  comment: Comment;
  rules: CommentRules;
  onEdit: () => void;
}>): ReactNode {
  const { viewer } = rules;
  const reported = comment.reported || rules.reported.has(comment.id);
  // Only admins can remove content from moderated pages.
  const canDelete = Boolean(
    viewer && (rules.moderator || (rules.writable && (comment.authorId === viewer.id || rules.ownerId === viewer.id))),
  );
  const canReport = Boolean(viewer && comment.authorId !== viewer.id && !reported);
  const report = canReport && (
    <ReportButton
      targetKind="comment"
      targetId={comment.id}
      label={t("discussion.reportBy", { name: comment.author })}
      description={t("discussion.reportBody", { name: comment.author })}
      onReported={() => rules.onReported(comment.id)}
    />
  );
  const remove = canDelete && (
    <DeleteButton
      label={t("discussion.deleteComment")}
      text={t("common.delete")}
      disabled={rules.busy}
      onDelete={() => rules.onDelete(comment)}
    />
  );
  // The page owner can block the author of a comment on the own page.
  const canBlock: boolean =
    viewer?.id === rules.ownerId && comment.authorId !== "" && comment.authorId !== rules.ownerId;
  const block = canBlock && (
    <BlockAuthorButton userId={comment.authorId} name={comment.author} onBlocked={rules.onBlocked} />
  );
  const actions: number = [report, remove, block].filter(Boolean).length;
  return (
    <div className="comment-actions">
      <button
        type="button"
        disabled={!viewer || rules.busy || !rules.canPost}
        aria-pressed={comment.liked}
        aria-label={t("discussion.likeBy", { name: comment.author })}
        onClick={() => rules.onLike(comment)}
      >
        <Icon name={comment.liked ? "thumbs-up-filled" : "thumbs-up"} size={16} />
        {t("discussion.like")} <span className="count">{comment.likes}</span>
      </button>
      <button type="button" disabled={!viewer || !rules.canPost} onClick={() => rules.onReply(comment)}>
        <Icon name="reply" size={16} />
        {t("discussion.reply")}
      </button>
      {viewer?.id === comment.authorId && rules.canPost && (
        <button type="button" disabled={rules.busy} onClick={onEdit}>
          {t("common.edit")}
        </button>
      )}
      {actions > 1 ? (
        <details className="more-actions">
          <summary aria-label={t("discussion.moreActions", { name: comment.author })}>
            <Icon name="more" size={18} />
          </summary>
          <div className="more-menu">
            {report}
            {block}
            {remove}
          </div>
        </details>
      ) : (
        actions === 1 && (
          <span className="comment-direct">
            {report}
            {block}
            {remove}
          </span>
        )
      )}
    </div>
  );
}

function CommentArticle({
  comment,
  parent,
  rules,
}: Readonly<{
  comment: Comment;
  parent: Pick<Comment, "author" | "removed"> | null | undefined;
  rules: CommentRules;
}>): ReactNode {
  const [, setSearch] = useSearchParams();
  const [editing, setEditing] = useState<boolean>(false);
  const [draft, setDraft] = useState<string>(comment.text);
  const [mentions, setMentions] = useState<MentionSelection[]>(comment.mentions ?? []);
  const [error, setError] = useState<string>("");
  const editButton = useRef<HTMLDivElement | null>(null);
  const shown = useCommentTranslation(comment, rules.viewer !== null);
  const focusActions = (): void => {
    requestAnimationFrame(() =>
      editButton.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true }),
    );
  };
  if (comment.removed)
    return (
      <article className="comment removed" id={`cm-${comment.id}`} aria-label={t("discussion.removed")}>
        <span className="removed-avatar" aria-hidden="true">
          <Icon name="eye-off" size={18} />
        </span>
        <div className="comment-body">
          <p className="removed-note">{t("discussion.removed")}</p>
        </div>
      </article>
    );
  let parentName: string | null = null;
  if (parent !== undefined) parentName = parent && !parent.removed ? parent.author : t("discussion.removedParent");
  const reported = comment.reported || rules.reported.has(comment.id);
  return (
    <article className="comment" tabIndex={-1} id={`cm-${comment.id}`}>
      <Avatar name={comment.author} url={comment.avatar} preset={comment.avatarPreset} />
      <div className="comment-body">
        <div className="comment-meta">
          <strong>{comment.author}</strong>
          <CommentTime time={comment.createdAt} />
          {reported && (
            <span className="reported-note">
              <Icon name="flag" size={14} />
              {t("discussion.reported")}
            </span>
          )}
        </div>
        {parentName !== null && (
          <a
            className="replying reply-mention"
            href={`#cm-${comment.parentId}`}
            onClick={(event) => {
              // A parent outside the loaded replies: open it as a linked comment, which loads and focuses it.
              if (!comment.parentId || document.getElementById(`cm-${comment.parentId}`)) return;
              event.preventDefault();
              const parentId: string = comment.parentId;
              setSearch(
                (current: URLSearchParams) => {
                  const next = new URLSearchParams(current);
                  next.set("comment", parentId);
                  return next;
                },
                { preventScrollReset: true },
              );
            }}
          >
            <Icon name="reply" size={16} />
            {t("discussion.replyTo", { name: parentName })}
          </a>
        )}
        {editing ? (
          <form
            className="comment-editor"
            onSubmit={(event: FormEvent<HTMLFormElement>) => {
              event.preventDefault();
              setError("");
              void rules
                .onEdit(comment, draft, mentions)
                .then(() => {
                  setEditing(false);
                  focusActions();
                })
                .catch((error_: unknown) => setError(errorMessage(error_)));
            }}
          >
            <CommentInput
              entryId={rules.entryId}
              value={draft}
              mentions={mentions}
              onChange={setDraft}
              onMentionsChange={setMentions}
              label={t("discussion.editComment")}
              placeholder={t("discussion.placeholder")}
              disabled={rules.busy}
            />
            <p className="form-error" role="alert">
              {error}
            </p>
            <div className="comment-edit-actions">
              <button type="submit" className="gold" disabled={rules.busy || !draft.trim()}>
                {t("common.save")}
              </button>
              <button
                type="button"
                disabled={rules.busy}
                onClick={() => {
                  setEditing(false);
                  focusActions();
                }}
              >
                {t("dialog.cancel")}
              </button>
            </div>
          </form>
        ) : (
          <>
            <div className="comment-text">
              <CommentMarkdown text={shown.text} mentions={shown.mentions} videos />
            </div>
            {shown.control}
          </>
        )}
        {comment.editedAt &&
          (rules.viewer && (rules.ownerId === rules.viewer.id || rules.moderator) ? (
            <CommentHistory commentId={comment.id} />
          ) : (
            <span className="muted">{t("discussion.edited")}</span>
          ))}
        {(comment.answer || (rules.writable && rules.viewer?.id === rules.ownerId)) && (
          <CommentAnswerLine
            // A refresh with a different time code, title or title translation starts the line again.
            key={JSON.stringify(comment.answer ?? null)}
            commentId={comment.id}
            initial={comment.answer}
            owner={rules.writable && rules.viewer?.id === rules.ownerId}
          />
        )}
        <div ref={editButton}>
          <CommentActions
            comment={comment}
            rules={rules}
            onEdit={() => {
              setDraft(comment.text);
              setMentions(comment.mentions ?? []);
              setEditing(true);
              requestAnimationFrame(() =>
                document
                  .querySelector<HTMLElement>(`#cm-${comment.id} [data-composer]`)
                  ?.focus({ preventScroll: true }),
              );
            }}
          />
        </div>
      </div>
    </article>
  );
}

function Thread({
  thread,
  rules,
  replyTo,
  replyBox,
  targetId,
  onLoadReplies,
}: Readonly<{
  thread: CommentThread;
  rules: CommentRules;
  replyTo: Comment | null;
  replyBox: ReactNode;
  targetId: string | null;
  // Loads the page of replies before or after the loaded ones.
  onLoadReplies: (thread: CommentThread, before: boolean) => Promise<void>;
}>): ReactNode {
  const [expanded, setExpanded] = useState<boolean>(false);
  const [hidden, setHidden] = useState<boolean>(false);
  const [loadingReplies, setLoadingReplies] = useState<boolean>(false);
  const { shown, earlier, later, unloaded } = visibleReplies(
    thread,
    expanded || Boolean(targetId && thread.replies.some((reply: Comment) => reply.id === targetId)),
  );
  const replying =
    replyTo !== null && (replyTo.id === thread.id || thread.replies.some((reply: Comment) => reply.id === replyTo.id));
  const [opened, setOpened] = useState<string | null>(targetId);
  if (opened !== targetId) {
    setOpened(targetId);
    if (targetId !== null && (targetId === thread.id || thread.replies.some((reply: Comment) => reply.id === targetId)))
      setHidden(false);
  }
  const threadRules: CommentRules = {
    ...rules,
    onReply: (comment: Comment) => {
      setHidden(false);
      rules.onReply(comment);
    },
  };
  const load = (before: boolean): void => {
    setLoadingReplies(true);
    void onLoadReplies(thread, before).finally(() => setLoadingReplies(false));
  };
  const count = thread.replyCount;
  const listId = `replies-${thread.id}`;
  const showRepliesLabel: string = t(count === 1 ? "discussion.showReply" : "discussion.showReplies", { count });
  return (
    <li className={`thread${count ? " has-replies" : ""}`}>
      <CommentArticle comment={thread} parent={undefined} rules={threadRules} />
      {count > 0 && (
        <button
          type="button"
          className="thread-toggle"
          aria-expanded={!hidden}
          aria-controls={listId}
          onClick={() => setHidden(!hidden)}
        >
          <Icon name={hidden ? "chevron-right" : "chevron-down"} size={16} />
          {hidden ? showRepliesLabel : t("discussion.hideReplies", { count })}
        </button>
      )}
      {(count > 0 || replying) && (
        <ul
          className="replies"
          id={listId}
          hidden={hidden}
          aria-busy={loadingReplies}
          aria-label={t("discussion.repliesTo", {
            name: thread.removed ? t("discussion.removedParent") : thread.author,
          })}
        >
          {earlier > 0 && (
            <li className="thread-more">
              <button
                type="button"
                className="text-button"
                disabled={loadingReplies}
                aria-controls={listId}
                onClick={() => load(true)}
              >
                <Icon name="chevron-up" size={16} />
                {t(earlier === 1 ? "discussion.viewEarlierOne" : "discussion.viewEarlier", { count: earlier })}
              </button>
            </li>
          )}
          {shown.map((reply: Comment) => (
            <li key={reply.id}>
              <CommentArticle comment={reply} parent={replyParent(thread, reply)} rules={threadRules} />
            </li>
          ))}
          {later > 0 && (
            <li className="thread-more">
              <button
                type="button"
                className="text-button"
                disabled={loadingReplies}
                aria-expanded={false}
                aria-controls={listId}
                onClick={() => {
                  setExpanded(true);
                  if (unloaded > 0) load(false);
                }}
              >
                <Icon name="chevron-down" size={16} />
                {t(later === 1 ? "discussion.viewMoreOne" : "discussion.viewMore", { count: later })}
              </button>
            </li>
          )}
          {replying && !hidden && <li className="inline-reply">{replyBox}</li>}
        </ul>
      )}
    </li>
  );
}

type ReplyDirection = "after" | "before" | "from";

// The replies the reader loaded in a thread: from the place of its first one (null: the first reply of the thread)
// and how many. A refresh of the discussion loads the same ones again.
interface LoadedReplies {
  from: string | null;
  count: number;
}

// One page of replies of thread `rootId` at a place (`replyCursor`); the first page without one.
async function fetchReplies(
  rootId: string,
  anchor: { direction: ReplyDirection; cursor: string } | null,
  signal?: AbortSignal,
): Promise<ReplyPage> {
  const query: string = anchor ? `?${anchor.direction}=${encodeURIComponent(anchor.cursor)}` : "";
  return requestJson<ReplyPage>(`/api/comments/${encodeURIComponent(rootId)}/replies${query}`, { signal });
}

// The pages of replies of thread `rootId` from `anchor` on, in order: a page is read only after the caller took the
// previous one, because its request needs the last reply of that page.
async function* replyPages(
  rootId: string,
  anchor: { direction: ReplyDirection; cursor: string } | null,
  signal: AbortSignal,
): AsyncGenerator<ReplyPage, void, undefined> {
  const page: ReplyPage = await fetchReplies(rootId, anchor, signal);
  yield page;
  const last: Comment | undefined = orderReplies(page.replies).at(-1);
  if (last) yield* replyPages(rootId, { direction: "after", cursor: replyCursor(last) }, signal);
}

// After a refresh, the threads whose replies the reader had loaded get the same window again. Each thread loads its
// own replies, so the threads load at once; the first failure fails the refresh, as before.
function restoreReplies(
  threads: CommentThread[],
  loaded: ReadonlyMap<string, LoadedReplies>,
  signal: AbortSignal,
): Promise<CommentThread[]> {
  return Promise.all(
    threads.map((thread: CommentThread): Promise<CommentThread> => {
      const window: LoadedReplies | undefined = loaded.get(thread.id);
      if (!window) return Promise.resolve(thread);
      const first: Comment | undefined = orderReplies(thread.replies)[0];
      const sameStart: boolean =
        window.from === null ? thread.earlierReplies === 0 : first !== undefined && replyCursor(first) === window.from;
      if (sameStart && thread.replies.length >= Math.min(window.count, thread.replyCount))
        return Promise.resolve(thread);
      return repliesFrom(thread, window, signal);
    }),
  );
}

// Shows comment `id` of thread `exact`. A reply just after the reader's loaded replies extends them by one page;
// otherwise the thread shows the window around the comment, which `exact` holds.
async function withComment(
  values: CommentThread[],
  exact: CommentThread,
  id: string,
  loaded: Map<string, LoadedReplies>,
  signal: AbortSignal,
  sort: SortOrder,
): Promise<CommentThread[]> {
  const current: CommentThread | undefined = values.find((thread: CommentThread) => thread.id === exact.id);
  const last: Comment | undefined = current ? orderReplies(current.replies).at(-1) : undefined;
  if (current && last && loaded.has(current.id)) {
    const page = await fetchReplies(current.id, { direction: "after", cursor: replyCursor(last) }, signal);
    const next: CommentThread = withPage(current, page, false);
    if (next.replies.some((reply: Comment) => reply.id === id)) {
      loaded.set(next.id, { from: loaded.get(next.id)?.from ?? null, count: next.replies.length });
      return values.map((thread: CommentThread) => (thread.id === next.id ? next : thread));
    }
  }
  return mergeThreads(values, [exact], sort);
}

// `window.count` replies of a thread from the place where the reader's window started.
async function repliesFrom(thread: CommentThread, window: LoadedReplies, signal: AbortSignal): Promise<CommentThread> {
  const from = window.from === null ? null : { direction: "from" as const, cursor: window.from };
  let loaded: CommentThread | null = null;
  for await (const page of replyPages(thread.id, from, signal)) {
    // Nothing is left from that place on: keep the thread as the refresh sent it.
    if (loaded === null && page.replies.length === 0) return thread;
    loaded = withPage(loaded ?? { ...thread, replies: [], earlierReplies: 0 }, page, false);
    if (loaded.replies.length >= Math.min(window.count, loaded.replyCount)) break;
  }
  return loaded ?? thread;
}

// The pages of threads of an entry from `cursor` on, in order: a page is read only after the caller took the
// previous one, because its request needs that page's cursor.
async function* threadPages(
  entryId: string,
  sort: SortOrder,
  cursor: string | null,
  signal?: AbortSignal,
): AsyncGenerator<ThreadSnapshot, void, undefined> {
  const cursorQuery: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
  const query: string = `sort=${sort}&view=thread${cursorQuery}`;
  const snapshot: ThreadSnapshot = await requestJson<ThreadSnapshot>(
    `/api/entries/${encodeURIComponent(entryId)}/comments?${query}`,
    { signal },
  );
  yield snapshot;
  if (snapshot.nextCursor) yield* threadPages(entryId, sort, snapshot.nextCursor, signal);
}

// `pages` pages of threads from `from` on (at least one), or fewer when the entry has no more.
async function fetchThreads(
  entryId: string,
  sort: SortOrder,
  pages: number,
  signal?: AbortSignal,
  from: string | null = null,
): Promise<{ threads: CommentThread[]; cursor: string | null; pages: number }> {
  const threads: CommentThread[] = [];
  let cursor: string | null = from;
  let loaded = 0;
  for await (const snapshot of threadPages(entryId, sort, from, signal)) {
    threads.push(...snapshot.comments);
    cursor = snapshot.nextCursor;
    loaded += 1;
    if (loaded >= pages) break;
  }
  return { threads: mergeThreads([], threads, sort), cursor, pages: loaded };
}

// The results of promises that already run, in their order: each as soon as it and the ones before it settled.
async function* inOrder<T>(running: readonly Promise<T>[]): AsyncGenerator<T, void, undefined> {
  for (const result of running) yield result;
}

// The thread of a comment that a link, the draft or the viewer's last reply points at: settled, so that a failure
// shows only when the list takes that comment.
type TargetLookup = { ok: true; thread: CommentThread } | { ok: false; error: unknown };

async function lookUpTarget(id: string, entryId: string, signal: AbortSignal): Promise<TargetLookup> {
  try {
    const exact = await requestJson<{ thread: CommentThread; entryId: string }>(
      `/api/comments/${encodeURIComponent(id)}`,
      { signal },
    );
    if (exact.entryId !== entryId) throw new Error(t("discussion.commentUnavailable"));
    return { ok: true, thread: exact.thread };
  } catch (error: unknown) {
    return { ok: false, error };
  }
}

// Append threads without duplicates; preserve list order.
function mergeThreads(current: CommentThread[], page: CommentThread[], sort: SortOrder): CommentThread[] {
  const unique = [...new Map([...current, ...page].map((thread: CommentThread) => [thread.id, thread])).values()];
  return orderThreads(unique, sort);
}

function findComment(threads: CommentThread[], id: string): Comment | null {
  for (const thread of threads) {
    if (thread.id === id) return thread;
    const reply = thread.replies.find((comment: Comment) => comment.id === id);
    if (reply) return reply;
  }
  return null;
}

function updateComment(threads: CommentThread[], id: string, change: (comment: Comment) => Comment): CommentThread[] {
  return threads.map((thread: CommentThread) => ({
    ...(thread.id === id ? { ...thread, ...change(thread) } : thread),
    replies: thread.replies.map((reply: Comment) => (reply.id === id ? change(reply) : reply)),
  }));
}

// Root comments with oldest-first replies; collapse after two. Keep deleted-parent placeholders. Moderated
// pages are read-only.
export function Discussion({
  entryId,
  viewer,
  ownerId,
  moderator = false,
  status = "active",
  participation = "ok",
  refreshKey,
  onChanged,
  handle,
}: Readonly<{
  entryId: string;
  handle: string;
  viewer: Viewer | null;
  ownerId: string;
  // Admin may remove any comment.
  moderator?: boolean;
  status?: StreamerStatus;
  // A blocked or restricted viewer reads the discussion but cannot post, reply, like, or edit.
  participation?: Participation;
  refreshKey: number;
  onChanged: () => void;
}>): ReactNode {
  const { providers } = useShell();
  const [search] = useSearchParams();
  const targetId = search.get("comment");
  const writable = status === "active";
  const canPost: boolean = writable && participation === "ok";
  const [sort, setSort] = useState<SortOrder>("newest");
  const [revision, setRevision] = useState<number>(0);
  const toast = useToast();
  const [threads, setThreads] = useState<CommentThread[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadedKey, setLoadedKey] = useState<string>("");
  const [busy, setBusy] = useState<boolean>(false);
  const draftKey = `discussion:${viewer?.id ?? "anonymous"}:${entryId}`;
  const [error, setError] = useState<string>("");
  const draftStore = useMemo(() => createDraftStore(draftKey), [draftKey]);
  const { draft, unavailable: draftUnavailable } = useSyncExternalStore(
    draftStore.subscribe,
    draftStore.getSnapshot,
    draftStore.getServerSnapshot,
  );
  const { text, mentions, replyText, replyMentions, replyId } = draft;
  const changeDraft: (change: Partial<DiscussionDraft>) => void = draftStore.update;
  const [reported, setReported] = useState<Set<string>>(new Set());
  const [signIn, setSignIn] = useState<boolean>(false);
  const pages = useRef<number>(1);
  // Threads whose replies the reader loaded from the start, with how many: a refresh loads as many again.
  const loadedReplies = useRef<Map<string, LoadedReplies>>(new Map());
  // The reply the viewer posted last: a refresh loads the replies around it, so it shows in a long thread.
  const postedReply = useRef<string | null>(null);
  const focusedTarget = useRef<string | null>(null);
  const restoredPosition = useRef<boolean>(false);
  const requestController = useRef<AbortController | null>(null);
  const [loadingMoreKey, setLoadingMoreKey] = useState<string>("");
  // A change of the languages the reader reads loads the comments again, with or without their translations.
  const keep: string = viewer?.keepOriginal.join(",") ?? "";
  const requestKey = `${entryId}:${sort}:${refreshKey}:${revision}:${keep}`;
  const loading = loadedKey !== requestKey;
  const loadingMore = loadingMoreKey === requestKey;

  useEffect(() => {
    const controller = new AbortController();
    requestController.current = controller;
    fetchThreads(entryId, sort, pages.current, controller.signal)
      .then(async (result) => {
        let values = result.threads;
        let targetError = "";
        values = await restoreReplies(values, loadedReplies.current, controller.signal);
        const listed = new Set<string>(values.map((thread: CommentThread) => thread.id));
        const targets: string[] = [
          ...new Set([targetId, draftStore.getSnapshot().draft.replyId, postedReply.current]),
        ].filter((id: string | null): id is string => id !== null);
        // The linked comment, and the others that the refreshed list does not show, are looked up at once.
        const refreshed: CommentThread[] = values;
        const lookups: Promise<{ id: string; lookup: TargetLookup | null }>[] = targets.map(async (id: string) => ({
          id,
          lookup:
            id === targetId || !findComment(refreshed, id) ? await lookUpTarget(id, entryId, controller.signal) : null,
        }));
        // They join the list in this order, one after another: each can change the thread of the one before.
        for await (const { id, lookup } of inOrder(lookups)) {
          if (id !== targetId && findComment(values, id)) continue;
          try {
            // A comment that an earlier one took out of the list is looked up now.
            const found: TargetLookup = lookup ?? (await lookUpTarget(id, entryId, controller.signal));
            if (!found.ok) throw found.error;
            // A comment that the refreshed list already shows keeps its thread, with the replies loaded again.
            if (!findComment(values, id))
              values = await withComment(values, found.thread, id, loadedReplies.current, controller.signal, sort);
          } catch (error_: unknown) {
            // The viewer's own reply can be gone by now: that is no error to show.
            if (id === postedReply.current) postedReply.current = null;
            else targetError = errorMessage(error_);
          }
        }
        // A thread that only a link brought in gets the replies the reader had loaded in it too.
        const linked = values.filter((thread: CommentThread) => !listed.has(thread.id));
        const restored = new Map<string, CommentThread>(
          (await restoreReplies(linked, loadedReplies.current, controller.signal)).map(
            (thread: CommentThread): [string, CommentThread] => [thread.id, thread],
          ),
        );
        values = values.map((thread: CommentThread) => restored.get(thread.id) ?? thread);
        if (controller.signal.aborted) return;
        pages.current = result.pages;
        setThreads(values);
        setCursor(result.cursor);
        setError(targetError);
        setLoadedKey(requestKey);
        setLoadingMoreKey("");
      })
      .catch((error_: unknown) => {
        if (controller.signal.aborted) return;
        setError(errorMessage(error_));
        setLoadedKey(requestKey);
        setLoadingMoreKey("");
      });
    return () => controller.abort();
  }, [entryId, sort, requestKey, targetId, draftStore]);

  useEffect(() => {
    if (!targetId) {
      focusedTarget.current = null;
      return;
    }
    if (focusedTarget.current === targetId || !findComment(threads, targetId)) return;
    const frame = requestAnimationFrame(() => {
      const element = document.getElementById(`cm-${targetId}`);
      focusedTarget.current = targetId;
      element?.scrollIntoView({ block: "center" });
      element?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [targetId, threads]);

  useEffect(() => {
    const scroller = document.getElementById("detail");
    if (!scroller) return;
    const key = `${draftKey}:scroll`;
    const save = (): void => {
      try {
        sessionStorage.setItem(key, String(scroller.scrollTop));
      } catch {
        /* Draft storage reports unavailable storage. */
      }
    };
    if (!loading && !restoredPosition.current && !targetId) {
      try {
        const position = Number(sessionStorage.getItem(key));
        if (Number.isFinite(position) && position >= 0) scroller.scrollTop = position;
      } catch {
        /* Draft storage reports unavailable storage. */
      }
      restoredPosition.current = true;
    }
    scroller.addEventListener("scroll", save, { passive: true });
    return () => scroller.removeEventListener("scroll", save);
  }, [draftKey, loading, targetId]);

  const replyTo = replyId ? findComment(threads, replyId) : null;

  async function run(action: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setError("");
    try {
      await action();
      setRevision((value: number) => value + 1);
      onChanged();
    } catch (error_: unknown) {
      // The delete dialog handles step-up locally, not as a page error.
      if (!needsStepUp(error_)) setError(errorMessage(error_));
      throw error_;
    } finally {
      setBusy(false);
    }
  }

  async function loadReplies(thread: CommentThread, before: boolean): Promise<void> {
    const ordered: Comment[] = thread.replies.length ? orderReplies(thread.replies) : [];
    const edge: Comment | undefined = before ? ordered[0] : ordered.at(-1);
    try {
      const page = await fetchReplies(
        thread.id,
        edge ? { direction: before ? "before" : "after", cursor: replyCursor(edge) } : null,
      );
      setThreads((current: CommentThread[]) =>
        current.map((value: CommentThread) => {
          if (value.id !== thread.id) return value;
          // A page for a window that a link or a refresh replaced meanwhile would leave a gap: drop it.
          if (!atEdge(value, edge?.id, before)) return value;
          // The page brings the counts of the server, also when other readers deleted replies since.
          const next = withPage(value, page, before);
          const first: Comment | undefined = orderReplies(next.replies)[0];
          loadedReplies.current.set(next.id, {
            from: next.earlierReplies === 0 || !first ? null : replyCursor(first),
            count: next.replies.length,
          });
          return next;
        }),
      );
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    }
  }

  function post(value: string, parentId: string | null): void {
    void run(async () => {
      const result = await postJson<{ id: string; held?: true }>(`/api/streamers/${encodeURIComponent(handle)}`, {
        action: "comment",
        id: entryId,
        text: value,
        mentions: parentId ? replyMentions : mentions,
        parentId,
      });
      // A held comment is only in the "Awaiting review" list of its author (docs/moderation.md#ai-review).
      if (result.held) toast(t("review.heldComment"));
      else if (parentId) postedReply.current = result.id;
      return result;
    })
      .then(() => {
        if (parentId) {
          changeDraft({ replyText: "", replyMentions: [], replyId: null });
        } else if (draftStore.getSnapshot().draft.text === value) changeDraft({ text: "", mentions: [] });
      })
      .catch(() => undefined);
  }

  const rules: CommentRules = {
    entryId,
    onEdit: (comment: Comment, value: string, selected: MentionSelection[]) =>
      run(async () => {
        const result = await postJson<{ held?: true }>("/api/comments", {
          action: "edit",
          id: comment.id,
          text: value,
          mentions: selected,
        });
        if (result.held) toast(t("review.heldEdit"));
      }),
    viewer,
    ownerId,
    moderator,
    writable,
    canPost,
    busy,
    reported,
    onLike: (comment: Comment) => {
      const liked = !comment.liked;
      setThreads((current) =>
        updateComment(current, comment.id, (value: Comment) => ({
          ...value,
          liked,
          likes: value.likes + (liked ? 1 : -1),
        })),
      );
      postJson("/api/comments", { action: "like", id: comment.id, liked })
        .then(onChanged)
        .catch((error_: unknown) => {
          setError(errorMessage(error_));
          setRevision((value: number) => value + 1);
        });
    },
    onReply: (comment: Comment) => changeDraft({ replyId: comment.id }),
    onDelete: (comment: Comment) => run(() => postJson("/api/comments", { action: "delete", id: comment.id })),
    onReported: (id: string) => setReported((current) => new Set(current).add(id)),
    onBlocked: onChanged,
  };

  const replyBox = viewer && replyTo && (
    <>
      <div className="replying">
        {t("discussion.replyingTo", {
          name: replyTo.removed ? t("discussion.removedParent") : replyTo.author,
        })}{" "}
        <button
          type="button"
          className="small-button"
          aria-label={t("discussion.cancelReply")}
          onClick={() => changeDraft({ replyId: null })}
        >
          <Icon name="close" size={16} />
          {t("dialog.cancel")}
        </button>
      </div>
      <Composer
        entryId={entryId}
        mentions={replyMentions}
        onMentionsChange={(selected: MentionSelection[]) => changeDraft({ replyMentions: selected })}
        viewer={viewer}
        label={t("discussion.writeReply", {
          name: replyTo.removed ? t("discussion.removedParent") : replyTo.author,
        })}
        placeholder={t("discussion.replyPlaceholder")}
        disabled={!canPost}
        value={replyText}
        busy={busy}
        onChange={(value: string) => changeDraft({ replyText: value })}
        onSubmit={() => post(replyText, replyTo.id)}
      />
    </>
  );

  const unavailablePlaceholder: string =
    (writable && participationPlaceholder(participation)) ||
    t(status === "frozen" ? "discussion.frozen" : "discussion.suspended");
  return (
    <section className="discussion" aria-labelledby={`discussion-${entryId}`}>
      <div className="discussion-head">
        <h3 id={`discussion-${entryId}`}>{t("discussion.title")}</h3>
        <Select
          className="comment-sort"
          label={t("discussion.sort")}
          value={sort}
          onValueChange={(value: string) => {
            pages.current = 1;
            setSort(value as SortOrder);
          }}
          options={[
            { value: "newest", label: t("discussion.newest") },
            { value: "top", label: t("discussion.top") },
          ]}
        />
        <IconButton
          label={t("discussion.refresh")}
          icon="refresh"
          spin={revision}
          disabled={loading}
          onClick={() => setRevision((value: number) => value + 1)}
        />
      </div>
      {viewer && writable && <ParticipationNotice participation={participation} />}
      {viewer && <AwaitingReview handle={handle} entryId={entryId} version={revision} />}
      {viewer ? (
        <Composer
          entryId={entryId}
          mentions={mentions}
          onMentionsChange={(selected: MentionSelection[]) => changeDraft({ mentions: selected })}
          viewer={viewer}
          label={t("discussion.write")}
          placeholder={canPost ? t("discussion.placeholder") : unavailablePlaceholder}
          disabled={!canPost}
          value={text}
          busy={busy}
          onChange={(value: string) => changeDraft({ text: value })}
          onSubmit={() => post(text, null)}
        />
      ) : (
        <p className="join-discussion">
          <button type="button" className="gold" onClick={() => setSignIn(true)}>
            <Icon name="comment" size={18} />
            {t("discussion.signIn")}
          </button>
          <SignInDialog open={signIn} onOpenChange={setSignIn} providers={providers} />
        </p>
      )}
      <p className="form-error" role="alert">
        {[draftUnavailable ? t("discussion.draftUnavailable") : "", error].filter(Boolean).join(" ")}
      </p>
      {loading && threads.length === 0 && <output className="muted">{t("discussion.loading")}</output>}
      {!loading && threads.length === 0 && <p className="empty">{t("discussion.empty")}</p>}
      <ul className="thread-list" aria-label={t("discussion.comments")}>
        {threads.map((thread: CommentThread) => (
          <Thread
            key={thread.id}
            thread={thread}
            rules={rules}
            replyTo={replyTo}
            replyBox={replyBox}
            targetId={targetId}
            onLoadReplies={loadReplies}
          />
        ))}
      </ul>
      {cursor && (
        <button
          type="button"
          className="load-more"
          disabled={loading || loadingMore}
          onClick={() => {
            // Bind pagination to the current request, including refreshes.
            const controller = requestController.current;
            if (!controller || controller.signal.aborted) return;
            setLoadingMoreKey(requestKey);
            fetchThreads(entryId, sort, 1, controller.signal, cursor)
              .then((result) => {
                if (controller.signal.aborted) return;
                pages.current += 1;
                setThreads((current: CommentThread[]) =>
                  mergeThreads(current, keepReplyWindows(current, result.threads), sort),
                );
                setCursor(result.cursor);
              })
              .catch((error_: unknown) => {
                if (!controller.signal.aborted) setError(errorMessage(error_));
              })
              .finally(() => {
                if (!controller.signal.aborted) setLoadingMoreKey("");
              });
          }}
        >
          {t("discussion.loadMore")}
        </button>
      )}
    </section>
  );
}

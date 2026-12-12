import type { AppEnv } from "../env";
import {
  POST_REVIEW_CATEGORIES,
  POST_REVIEW_TEXT_MAX,
  POST_REVIEW_TIMEOUT_MS,
  needsReview,
  reviewText,
  type HeldFlag,
  type HeldKind,
  type HeldText,
} from "../lib/post-review";
import { HttpError } from "./http.server";
import { assertCanParticipate } from "./page-blocks.server";
import { consumeMutationQuota } from "./quota.server";
import { classifySafety } from "./safety-check.server";
import type { CommentAction, EntryAction } from "./validation";

/**
 * The AI review of posts on the server (docs/moderation.md#ai-review): the check of a new post before it publishes,
 * and the row of a held post. A held post is not in `entries` or `entry_comments`, so no list, count, overlay, vote,
 * translation, notification or live message of the page can show it.
 */

/** The result of a post: its ID, and `held` when the review holds it for the page owner. */
export interface Posted {
  id: string;
  held?: true;
}

/**
 * How a post is written. `review: false`: the check does not read it (the approval of a held post, and the assistant
 * tools of a streamer). `quota: false`: it counts no quota (the approval: the post counted it). `id`: the ID to use
 * (the approval publishes a held post with its ID, so a second approval cannot publish it again).
 */
export interface PostOptions {
  review?: boolean;
  quota?: boolean;
  id?: string;
  /** The write publishes an approved held post. */
  approval?: boolean;
}

/**
 * Counts the quota of a write: one write, and one post for a new post. Nothing for the approval of a held post: the
 * post counted it when it was sent.
 */
export async function chargePost(env: AppEnv, viewerId: string, post: PostOptions, creates: boolean): Promise<void> {
  if (post.quota === false) return;
  await consumeMutationQuota(env, viewerId);
  if (creates) await consumeMutationQuota(env, viewerId, true);
}

/** Counts one post of the quota, as `chargePost` does for a new post. */
export async function chargeContent(env: AppEnv, viewerId: string, post: PostOptions): Promise<void> {
  if (post.quota !== false) await consumeMutationQuota(env, viewerId, true);
}

/** The most held posts of one page. Past it, a flagged post gets an error and does not publish. */
export const MAX_HELD_PER_PAGE = 1000;

/**
 * The flag of a post of `authorId` on the page, or null to publish it. Null without Workers AI, for the page owner,
 * for a clean answer, and when the model fails or times out (fail open, with the log code `post_review_failed`).
 */
export async function reviewPost(
  env: AppEnv,
  authorId: string,
  streamerId: string,
  text: HeldText,
): Promise<HeldFlag | null> {
  if (!env.AI) return null;
  const page = await env.DB.prepare("SELECT owner_id FROM streamers WHERE id=?")
    .bind(streamerId)
    .first<{ owner_id: string }>();
  if (!needsReview(authorId, page?.owner_id ?? null)) return null;
  const verdict = await classifySafety(env.AI, reviewText(text), {
    categories: POST_REVIEW_CATEGORIES,
    maxChars: POST_REVIEW_TEXT_MAX,
    timeoutMs: POST_REVIEW_TIMEOUT_MS,
    log: "post_review_failed",
  });
  // A block or a restriction can arrive while the model reads the post.
  await assertCanParticipate(env, streamerId, authorId);
  return verdict === "failed" ? null : verdict;
}

/** Who posts where. */
interface Author {
  id: string;
  authorId: string;
  streamerId: string;
}

/** A new post for the check, and where it goes. */
interface NewHeld extends Author {
  kind: HeldKind;
  /** The topic or poll of a comment or an edit. */
  entryId?: string;
  /** The comment of an edit. */
  commentId?: string;
  /** The parent of a reply. */
  parentId?: string | null;
  payload: object;
  text: HeldText;
}

/** Checks the post, and stores it as held when the check flags it. Null: publish the post. */
async function holdIfFlagged(env: AppEnv, post: NewHeld, options: PostOptions): Promise<Posted | null> {
  if (options.review === false) return null;
  const flag: HeldFlag | null = await reviewPost(env, post.authorId, post.streamerId, post.text);
  if (flag === null) return null;
  // The topic or poll must be on the page, and the parent of a reply or the edited comment must still be there.
  const target: string | null = post.commentId ?? post.parentId ?? null;
  const insert = env.DB.prepare(
    `INSERT INTO held_posts (id,streamer_id,author_id,kind,entry_id,comment_id,payload,flag,created_at)
      SELECT ?1,s.id,?2,?3,?4,?5,?6,?7,?8 FROM streamers s WHERE s.id=?9
        AND (?4 IS NULL OR EXISTS(SELECT 1 FROM entries e WHERE e.id=?4 AND e.streamer_id=s.id))
        AND (?10 IS NULL OR EXISTS(SELECT 1 FROM entry_comments c WHERE c.id=?10 AND c.entry_id=?4 AND c.removed_at IS NULL))
        AND (SELECT count(*) FROM held_posts h WHERE h.streamer_id=s.id) < ?11
        AND NOT EXISTS(SELECT 1 FROM page_blocks b WHERE b.streamer_id=s.id AND b.user_id=?2)
        AND NOT EXISTS(SELECT 1 FROM account_restrictions r WHERE r.user_id=?2)`,
  ).bind(
    post.id,
    post.authorId,
    post.kind,
    post.entryId ?? null,
    post.commentId ?? null,
    JSON.stringify(post.payload),
    flag,
    Date.now(),
    post.streamerId,
    target,
    MAX_HELD_PER_PAGE,
  );
  // Drop the other held edits of the comment.
  const replace = env.DB.prepare(
    `DELETE FROM held_posts WHERE kind='edit' AND comment_id=?1 AND id<>?2
      AND EXISTS(SELECT 1 FROM held_posts WHERE id=?2)`,
  ).bind(post.commentId ?? null, post.id);
  const [result] = await env.DB.batch(post.kind === "edit" ? [insert, replace] : [insert]);
  if (!result?.meta.changes)
    throw new HttpError(409, "This post can't be saved right now. Check the topic and try again later.");
  return { id: post.id, held: true };
}

/** The text of a new topic or poll: the title, the details of a topic, and the options of a poll. */
export function entryText(action: Extract<EntryAction, { action: "create" }>): HeldText {
  return {
    title: action.title,
    body: action.kind === "topic" ? (action.body ?? "") : "",
    options: action.kind === "topic" ? [] : (action.options ?? []),
  };
}

/** The text of a comment or an edit. */
function commentText(text: string): HeldText {
  return { title: "", body: text, options: [] };
}

/** The review of a new topic or poll. */
export function holdEntry(
  env: AppEnv,
  author: Author,
  action: Extract<EntryAction, { action: "create" }>,
  options: PostOptions,
): Promise<Posted | null> {
  const kind: HeldKind = action.kind === "topic" ? "topic" : "poll";
  return holdIfFlagged(env, { ...author, kind, payload: action, text: entryText(action) }, options);
}

/** The review of a new Mash Battle: its title and the names of its sides. */
export function holdMash(
  env: AppEnv,
  author: Author,
  input: { title: string; options: string[] },
  options: PostOptions,
): Promise<Posted | null> {
  const text: HeldText = { title: input.title, body: "", options: input.options };
  return holdIfFlagged(env, { ...author, kind: "mash", payload: input, text }, options);
}

/** The review of a new comment or reply. */
export function holdComment(
  env: AppEnv,
  author: Author,
  action: Extract<EntryAction, { action: "comment" }>,
  options: PostOptions,
): Promise<Posted | null> {
  const where = { entryId: action.id, parentId: action.parentId ?? null };
  return holdIfFlagged(
    env,
    { ...author, ...where, kind: "comment", payload: action, text: commentText(action.text) },
    options,
  );
}

/**
 * The review of a comment edit. A held edit leaves the comment as it was: "Approve" saves the edit. The comment
 * keeps its ID, so the held row gets a new one.
 */
export function holdEdit(
  env: AppEnv,
  authorId: string,
  comment: { streamer_id: string; entry_id: string },
  action: Extract<CommentAction, { action: "edit" }>,
  options: PostOptions,
): Promise<Posted | null> {
  const author: Author = { id: crypto.randomUUID(), authorId, streamerId: comment.streamer_id };
  const where = { entryId: comment.entry_id, commentId: action.id };
  return holdIfFlagged(
    env,
    { ...author, ...where, kind: "edit", payload: action, text: commentText(action.text) },
    options,
  );
}

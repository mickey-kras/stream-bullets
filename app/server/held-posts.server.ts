import { z } from "zod";
import { LOCALES } from "../../db/enums";
import type { AppEnv } from "../env";
import type { Locale } from "../i18n";
import {
  HELD_PAGE_SIZE,
  HELD_RETENTION_MS,
  heldText,
  isCare,
  reviewText,
  type HeldFlag,
  type HeldKind,
  type HeldText,
} from "../lib/post-review";
import { loadLanguageDetector, readsOriginal, sourceLanguage } from "../lib/text-language";
import type { EntryKind, HeldPost, OwnHeldPost, ReportTranslation } from "../types";
import { mutateComment } from "./comments.server";
import { mutateEntry, publicAvatar } from "./data.server";
import { mapLimit } from "./concurrency";
import { isAdmin } from "./access.server";
import { currentMentions } from "./discussion-notifications.server";
import { HttpError } from "./http.server";
import { createMash, mashCreateSchema } from "./mash.server";
import { ownerBlock } from "./page-blocks.server";
import type { PostOptions } from "./post-review.server";
import { needsTranslation, reserveStart, sha256, translateText } from "./translation.server";

/**
 * The review queue of the AI review of posts (docs/moderation.md#ai-review): the held posts of the own page for the
 * owner, the own held posts for their author, and the actions on them. "Approve" publishes a post as if it was
 * posted now, with its ID. "Remove" deletes it. "Block author" blocks the author on the page and deletes the held
 * posts of the author there. A care post has no "Block author". Only the owner acts: nothing here runs on its own.
 */

export const heldActionSchema = z
  .object({ action: z.enum(["approve", "remove", "block", "withdraw"]), id: z.uuid() })
  .strict();
export type HeldAction = z.infer<typeof heldActionSchema>;

export const heldTranslationSchema = z.object({ id: z.uuid(), locale: z.enum(LOCALES) }).strict();

const CURSOR = /^(\d{1,15})\.([0-9a-f-]{36})$/u;
// The held posts of one page that read their stored translations at once.
const TRANSLATION_READS = 4;

interface HeldRow {
  id: string;
  streamer_id: string;
  author_id: string;
  kind: HeldKind;
  entry_id: string | null;
  comment_id: string | null;
  payload: string;
  flag: HeldFlag;
  created_at: number;
}

/** 1 when the account may review the official Ideas board: an administrator. The system principal cannot sign in. */
async function officialReviewer(env: AppEnv, viewerId: string): Promise<number> {
  return (await isAdmin(env, viewerId)) ? 1 : 0;
}

/**
 * The admin session check (with its step-up) for a held post of the official Ideas board. It throws when the
 * administrator may not act now. The default refuses each such post.
 */
export type OfficialGate = () => Promise<void>;

const DENY_OFFICIAL: OfficialGate = () =>
  Promise.reject(new HttpError(403, "Confirm with your security key to continue.", "step_up_required"));

// The pages that an account reviews: the own page, and the official Ideas board for an administrator.
const REVIEWS = "(s.owner_id=?1 OR (?5=1 AND s.is_official=1))";

function avatarPreset(value: number | null): number | null {
  return typeof value === "number" && value >= 0 && value <= 17 ? value : null;
}

// The stored translation of a held text, without a model start. Null: none is necessary. Undefined: none is stored.
async function storedTranslation(
  env: AppEnv,
  text: string,
  locale: Locale,
  keep: readonly Locale[],
): Promise<ReportTranslation | null | undefined> {
  if (readsOriginal(keep, text) || !needsTranslation(text, locale)) return null;
  // The held text shares the cache of the report snapshots: one text in one language is translated one time.
  const row = await env.DB.prepare("SELECT text FROM report_translations WHERE source_hash=? AND locale=?")
    .bind(await sha256(text), locale)
    .first<{ text: string | null }>();
  if (!row) return undefined;
  if (row.text === null) return null;
  const from: Locale | undefined = sourceLanguage(text);
  return from ? { text: row.text, from } : { text: row.text };
}

/**
 * One page of the review queue of the own page, and of the official Ideas board for an administrator, newest first,
 * with the stored translations in `locale`.
 */
export async function listHeldQueue(
  env: AppEnv,
  ownerId: string,
  locale: Locale,
  keep: readonly Locale[],
  cursor: string | null = null,
  /** True only for an administrator who passed the admin session check. */
  official = false,
): Promise<{ items: HeldPost[]; next: string | null }> {
  const after = cursor === null ? null : CURSOR.exec(cursor);
  if (cursor !== null && after === null) throw new HttpError(400, "Invalid cursor.");
  const { results } = await env.DB.prepare(
    `SELECT h.id,h.kind,h.flag,h.payload,h.created_at,h.author_id,u.name,u.image,u.avatar_preset,
        s.handle AS page_handle,s.name AS page_name,s.is_official AS page_official,
        e.id AS entry_id,e.kind AS entry_kind,e.title AS entry_title,
        EXISTS(SELECT 1 FROM entry_mash m WHERE m.entry_id=e.id) AS entry_mash
      FROM held_posts h JOIN streamers s ON s.id=h.streamer_id JOIN user u ON u.id=h.author_id
        LEFT JOIN entries e ON e.id=h.entry_id
      WHERE ${REVIEWS} AND (?2 IS NULL OR h.created_at<?2 OR (h.created_at=?2 AND h.id<?3))
      ORDER BY h.created_at DESC,h.id DESC LIMIT ?4`,
  )
    .bind(ownerId, after ? Number(after[1]) : null, after ? after[2] : null, HELD_PAGE_SIZE + 1, Number(official))
    .all<
      Pick<HeldRow, "id" | "kind" | "flag" | "payload" | "created_at" | "author_id"> & {
        name: string;
        image: string | null;
        avatar_preset: number | null;
        entry_id: string | null;
        entry_kind: "topic" | "choice" | "binary" | null;
        entry_title: string | null;
        entry_mash: number;
        page_handle: string;
        page_name: string;
        page_official: number;
      }
    >();
  await loadLanguageDetector();
  const items: HeldPost[] = [];
  const texts: string[] = [];
  for (const row of results.slice(0, HELD_PAGE_SIZE)) {
    const text: HeldText = heldText(row.kind, row.payload);
    const entryKind: EntryKind | null = row.entry_mash ? "mash" : row.entry_kind;
    const item: HeldPost = {
      id: row.id,
      kind: row.kind,
      flag: row.flag,
      care: isCare(row.flag),
      author: {
        id: row.author_id,
        name: row.name,
        avatar: publicAvatar(row.author_id, row.image),
        avatarPreset: avatarPreset(row.avatar_preset),
      },
      ...text,
      entry:
        row.entry_id && entryKind && row.entry_title !== null
          ? { id: row.entry_id, kind: entryKind, title: row.entry_title }
          : null,
      page: { handle: row.page_handle, name: row.page_name, official: row.page_official === 1 },
      createdAt: row.created_at,
    };
    items.push(item);
    texts.push(reviewText(text));
  }
  // Each post reads its own stored translation, a few at once.
  await mapLimit(items, TRANSLATION_READS, async (item: HeldPost, index: number): Promise<void> => {
    const translation = await storedTranslation(env, texts[index], locale, keep);
    if (translation !== undefined) item.translation = translation;
  });
  const last = items.at(-1);
  return { items, next: results.length > HELD_PAGE_SIZE && last ? `${last.createdAt}.${last.id}` : null };
}

/** One place of a page: its topics, polls and Mash Battles (null), or the comments of one entry. */
export interface OwnHeldScope {
  entryId: string | null;
  cursor?: string | null;
}

/**
 * The own held posts of an account in one place of a page, newest first, 50 on each page: they show as "Awaiting
 * review" to the author only. Without a scope, the board. Send `next` as the cursor to get older posts.
 */
export async function listOwnHeld(
  env: AppEnv,
  authorId: string,
  streamerId: string,
  scope?: OwnHeldScope,
): Promise<{ items: OwnHeldPost[]; next: string | null }> {
  const cursor: string | null = scope?.cursor ?? null;
  const after = cursor === null ? null : CURSOR.exec(cursor);
  if (cursor !== null && after === null) throw new HttpError(400, "Invalid cursor.");
  const { results } = await env.DB.prepare(
    `SELECT id,kind,entry_id,comment_id,payload,created_at FROM held_posts
      WHERE author_id=?1 AND streamer_id=?2 AND entry_id IS ?3
        AND (?4 IS NULL OR created_at<?4 OR (created_at=?4 AND id<?5))
      ORDER BY created_at DESC,id DESC LIMIT ?6`,
  )
    .bind(
      authorId,
      streamerId,
      scope?.entryId ?? null,
      after ? Number(after[1]) : null,
      after ? after[2] : null,
      HELD_PAGE_SIZE + 1,
    )
    .all<Pick<HeldRow, "id" | "kind" | "entry_id" | "comment_id" | "payload" | "created_at">>();
  const items: OwnHeldPost[] = results.slice(0, HELD_PAGE_SIZE).map(
    (row): OwnHeldPost => ({
      id: row.id,
      kind: row.kind,
      entryId: row.entry_id,
      commentId: row.comment_id,
      ...heldText(row.kind, row.payload),
      createdAt: row.created_at,
    }),
  );
  const last = items.at(-1);
  return { items, next: results.length > HELD_PAGE_SIZE && last ? `${last.createdAt}.${last.id}` : null };
}

/** A held post of a page that the account reviews. 404 for every other account, as for a missing post. */
async function ownedHeld(
  env: AppEnv,
  ownerId: string,
  id: string,
  gate: OfficialGate,
): Promise<HeldRow & { owner_id: string }> {
  const row = await env.DB.prepare(
    `SELECT h.id,h.streamer_id,h.author_id,h.kind,h.entry_id,h.comment_id,h.payload,h.flag,h.created_at,s.owner_id
      FROM held_posts h JOIN streamers s ON s.id=h.streamer_id WHERE h.id=?2 AND ${REVIEWS}`,
  )
    .bind(ownerId, id, null, null, await officialReviewer(env, ownerId))
    .first<HeldRow & { owner_id: string }>();
  if (!row) throw new HttpError(404, "This post is no longer waiting for review.");
  if (row.owner_id !== ownerId) await gate();
  return row;
}

/** Puts back a claimed post after its publication failed. It stays gone when its page, topic or comment went. */
async function restoreHeld(env: AppEnv, row: HeldRow): Promise<void> {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO held_posts (id,streamer_id,author_id,kind,entry_id,comment_id,payload,flag,created_at)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9 WHERE EXISTS(SELECT 1 FROM streamers WHERE id=?2)
        AND EXISTS(SELECT 1 FROM user WHERE id=?3)
        AND (?5 IS NULL OR EXISTS(SELECT 1 FROM entries WHERE id=?5))
        AND (?6 IS NULL OR EXISTS(SELECT 1 FROM entry_comments WHERE id=?6 AND removed_at IS NULL))
        AND (json_extract(?7,'$.parentId') IS NULL
          OR EXISTS(SELECT 1 FROM entry_comments WHERE id=json_extract(?7,'$.parentId') AND removed_at IS NULL))`,
  )
    .bind(
      row.id,
      row.streamer_id,
      row.author_id,
      row.kind,
      row.entry_id,
      row.comment_id,
      row.payload,
      row.flag,
      row.created_at,
    )
    .run();
}

// The approval writes as the author, without the check and without the quota of the author.
const APPROVAL: PostOptions = { review: false, quota: false, approval: true };

const mentionPayload = z.object({
  text: z.string(),
  mentions: z.array(z.object({ userId: z.string(), start: z.number(), end: z.number() })),
});

/** A held comment or edit keeps only the mentions that still name their account: a rename must not stop it. */
async function withCurrentMentions(env: AppEnv, row: HeldRow, payload: unknown): Promise<unknown> {
  const value = mentionPayload.safeParse(payload);
  if (!value.success || (row.kind !== "comment" && row.kind !== "edit")) return payload;
  const previous: string | undefined = row.kind === "edit" ? (row.comment_id ?? undefined) : undefined;
  const mentions = await currentMentions(env, row.streamer_id, value.data.text, value.data.mentions, previous);
  return { ...(payload as object), mentions };
}

/** Publishes a held post as its author, with its ID. An edit changes its comment. */
async function publish(env: AppEnv, row: HeldRow): Promise<void> {
  const payload: unknown = await withCurrentMentions(env, row, JSON.parse(row.payload));
  const post: PostOptions = { ...APPROVAL, id: row.id };
  if (row.kind === "edit") await mutateComment(env, row.author_id, payload, undefined, APPROVAL);
  else if (row.kind === "mash")
    await createMash(env, row.author_id, row.streamer_id, mashCreateSchema.parse(payload), post);
  else await mutateEntry(env, row.author_id, row.streamer_id, payload, undefined, () => [], post);
}

/** What changed: the published post (its kind, ID, and the topic or poll of a comment), or nothing. */
export interface HeldResult {
  published: { kind: HeldKind; id: string; entryId: string | null; streamerId: string; authorId: string } | null;
}

/** An action of the page owner on a held post, or the withdrawal of the author. */
export async function resolveHeld(
  env: AppEnv,
  viewerId: string,
  input: HeldAction,
  gate: OfficialGate = DENY_OFFICIAL,
): Promise<HeldResult> {
  if (input.action === "withdraw") {
    const result = await env.DB.prepare("DELETE FROM held_posts WHERE id=? AND author_id=?")
      .bind(input.id, viewerId)
      .run();
    if (result.meta.changes === 0) throw new HttpError(404, "This post is no longer waiting for review.");
    return { published: null };
  }
  const row = await ownedHeld(env, viewerId, input.id, gate);
  if (input.action === "remove") {
    await env.DB.prepare("DELETE FROM held_posts WHERE id=?").bind(row.id).run();
    return { published: null };
  }
  if (input.action === "block") {
    if (isCare(row.flag))
      throw new HttpError(400, "This post may need support. It isn't a violation, so it can't block its author.");
    if (row.owner_id !== viewerId) throw new HttpError(400, "Block this account from the admin area.");
    await ownerBlock(env, viewerId, { action: "block", userId: row.author_id, reason: "" });
    // A blocked account cannot post on the page, so its other held posts there go too.
    await env.DB.prepare("DELETE FROM held_posts WHERE streamer_id=? AND author_id=?")
      .bind(row.streamer_id, row.author_id)
      .run();
    return { published: null };
  }
  // Take the post from the queue first, so a withdrawal or removal cannot race the publication.
  const claimed = await env.DB.prepare("DELETE FROM held_posts WHERE id=?").bind(row.id).run();
  if (claimed.meta.changes === 0) throw new HttpError(404, "This post is no longer waiting for review.");
  try {
    await publish(env, row);
  } catch (error: unknown) {
    await restoreHeld(env, row);
    if (error instanceof HttpError && (error.code === "blocked_on_page" || error.code === "account_restricted"))
      throw new HttpError(
        409,
        "The author can't post on this page now: the account is blocked or restricted. Remove the post instead.",
        "author_cannot_post",
      );
    throw error;
  }
  return {
    published: {
      kind: row.kind,
      id: row.kind === "edit" ? (row.comment_id ?? row.id) : row.id,
      entryId: row.entry_id,
      streamerId: row.streamer_id,
      authorId: row.author_id,
    },
  };
}

/**
 * The text of a held post in the language of the owner. A stored result starts no model. A new one counts toward the
 * daily translation limits of the owner and of the site.
 */
export async function translateHeld(
  env: AppEnv,
  ownerId: string,
  input: z.input<typeof heldTranslationSchema>,
  keep: readonly Locale[],
  gate: OfficialGate = DENY_OFFICIAL,
  now = Date.now(),
): Promise<ReportTranslation | null> {
  const value = heldTranslationSchema.safeParse(input);
  if (!value.success) throw new HttpError(400, "Invalid translation request.");
  const row: HeldRow = await ownedHeld(env, ownerId, value.data.id, gate);
  const { locale } = value.data;
  await loadLanguageDetector();
  const text: string = reviewText(heldText(row.kind, row.payload));
  const stored = await storedTranslation(env, text, locale, keep);
  if (stored !== undefined) return stored;
  if (!env.AI) throw new HttpError(503, "Translation is not available.");
  const hash: string = await sha256(text);
  await reserveStart(env, ownerId, `held:${hash}`, locale, hash, now);
  const translated: string | null = await translateText(env.AI, locale, text);
  await env.DB.prepare(
    `INSERT INTO report_translations (source_hash, locale, author_id, text, created_at) VALUES (?,?,?,?,?)
      ON CONFLICT(source_hash, locale) DO UPDATE SET text=excluded.text, created_at=excluded.created_at`,
  )
    .bind(hash, locale, row.author_id, translated, now)
    .run();
  if (translated === null) return null;
  const from: Locale | undefined = sourceLanguage(text);
  return from ? { text: translated, from } : { text: translated };
}

/** The hourly cleanup: held posts that waited longer than the retention time leave. Nothing publishes them. */
export function pruneHeldPosts(env: AppEnv, now: number): D1PreparedStatement {
  return env.DB.prepare(
    "DELETE FROM held_posts WHERE rowid IN (SELECT rowid FROM held_posts WHERE created_at < ? LIMIT 5000)",
  ).bind(now - HELD_RETENTION_MS);
}

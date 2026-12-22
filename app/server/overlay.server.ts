import { z } from "zod";
import { OVERLAY_MESSAGE_STYLES } from "../../db/enums";
import type { AppEnv } from "../env";
import type { Locale } from "../i18n";
import { CHAT_TEST_MS } from "../lib/chat-test";
import { legacyLayersText } from "../lib/overlay-legacy";
import {
  ORIENTATIONS,
  STORED_LAYERS_LENGTH,
  layersPatchSchema,
  mergeLayers,
  testable,
  overlappingPair,
  storedLayersText,
  type ContentLayer,
  type ContentSource,
  type OverlayLayers,
  type TopicItem,
} from "../lib/overlay-layers";
import { MESSAGE_HIDE, validHideAfter } from "../lib/overlay-message";
import { featuredTopic } from "../lib/topic-credit";
import type { AnswerRange, CardIcon, OverlayComment, OverlayData, OverlayState, SupportLinkKind } from "../types";
import { assertStreamerWritable } from "./access.server";
import { ON_STREAM_COLUMN, answerValue, onStreamValue, rangesColumn } from "./answer-sql";
import { publicAvatar } from "./data.server";
import { HttpError } from "./http.server";
import { notifyOverlay } from "./live.server";
import { hiddenComment, hiddenEntry } from "./hidden-sql";
import { byOwner, notHeld } from "./poll-sql";
import { attachTranslations } from "./translation.server";
import {
  OVERLAY_COLUMNS,
  OVERLAY_MESSAGE_LENGTH,
  messageEnd,
  overlayValue,
  placedLayerSql,
  type OverlayRow,
} from "./overlay-state";

// Owners control one OBS URL per page.

// An editor's random id and the number of its layer write. Numbers go up for each write of the editor.
const layersWriteSchema = z
  .object({
    writer: z.string().regex(/^[\w-]{8,64}$/),
    seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
type LayersWrite = z.infer<typeof layersWriteSchema>;

// `POST /api/overlay`. Every action returns the whole new state.
export const overlayActionSchema = z.discriminatedUnion("action", [
  // Shows (`on`) or hides the results of the poll on the overlay.
  z.object({ action: z.literal("showResults"), on: z.boolean() }).strict(),
  z
    .object({
      action: z.literal("message"),
      text: z
        .string()
        .trim()
        .max(OVERLAY_MESSAGE_LENGTH)
        .regex(/^[^\p{Cc}]*$/u, "Use a single line."),
      style: z.enum(OVERLAY_MESSAGE_STYLES),
      // The seconds that the banner stays on stream. 0: until the owner hides it. Absent: the stored time.
      hideAfter: z
        .number()
        .refine(validHideAfter, `Use 0, or whole seconds from ${MESSAGE_HIDE.min} to ${MESSAGE_HIDE.max}.`)
        .optional(),
    })
    .strict(),
  // Layer edits go live at once. `write` orders the writes of one editor (see updateOverlay).
  layersPatchSchema.extend({ action: z.literal("layers"), write: layersWriteSchema.optional() }),
  // Starts (`on`) or stops the test. The overlay pages show sample data in each layer until the stored end time.
  z.object({ action: z.literal("chatTest"), on: z.boolean() }).strict(),
]);
export type OverlayAction = z.infer<typeof overlayActionSchema>;

const LIST_LIMIT = 50;

// An old `layers` text reads as its converted layers (overlayValue). The first read here stores them, so the
// conversion happens once. The state does not change, so the revision stays. A save at the same time wins: it also
// stores the current version.
export async function getOverlayState(env: AppEnv, streamerId: string): Promise<OverlayState> {
  const row = await env.DB.prepare(`SELECT ${OVERLAY_COLUMNS} FROM overlay_state WHERE streamer_id=?`)
    .bind(streamerId)
    .first<OverlayRow>();
  const state: OverlayState = overlayValue(row);
  if (row && legacyLayersText(row.layers))
    await env.DB.prepare("UPDATE overlay_state SET layers=?1 WHERE streamer_id=?2 AND revision=?3 AND layers=?4")
      .bind(storedLayersText(state.layers), streamerId, row.revision, row.layers)
      .run();
  return state;
}

/** A poll or topic of this page. A poll that moderation holds, or a post that the page hides, is not selectable. */
async function checkedEntry(env: AppEnv, streamerId: string, type: "poll" | "topic", ref: string): Promise<void> {
  const topic: boolean = type === "topic";
  const kind: string = topic ? `= 'topic' AND NOT ${hiddenEntry()}` : `!= 'topic' AND ${notHeld()}`;
  const found = await env.DB.prepare(`SELECT 1 FROM entries WHERE id=? AND streamer_id=? AND kind ${kind}`)
    .bind(ref, streamerId)
    .first();
  if (!found) throw new HttpError(404, topic ? "Topic not found." : "Poll not found.");
}

async function checkedCard(env: AppEnv, streamerId: string, ref: string): Promise<void> {
  const found = await env.DB.prepare("SELECT 1 FROM community_cards WHERE id=? AND streamer_id=?")
    .bind(ref, streamerId)
    .first();
  if (!found) throw new HttpError(404, "Community card not found.");
}

/** A comment that the topic card can show: a top-level comment of the topic `ref`, not removed and not hidden. */
async function checkedComment(env: AppEnv, streamerId: string, ref: string | null, comment: string): Promise<void> {
  const found = await env.DB.prepare(`SELECT 1 FROM entry_comments c JOIN entries e ON e.id=c.entry_id
      WHERE c.id=?1 AND c.entry_id=?2 AND c.parent_id IS NULL AND c.removed_at IS NULL AND e.streamer_id=?3
        AND e.kind='topic' AND NOT ${hiddenComment("c")}`)
    .bind(comment, ref, streamerId)
    .first();
  if (!found) throw new HttpError(404, "Comment not found.");
}

type LayersAction = Extract<OverlayAction, { action: "layers" }>;

// A new ref of a content layer must name a poll, topic or card of this page. A new comment of the topic layer must
// be a comment of the topic that the layer has after the change (`topic`).
async function checkItemRefs(
  env: AppEnv,
  streamerId: string,
  items: LayersAction["items"],
  topic: string | null,
): Promise<void> {
  const checks: Promise<void>[] = [];
  for (const layer of ["poll", "topic"] as const) {
    const ref: string | null | undefined = items?.[layer]?.ref;
    if (typeof ref === "string") checks.push(checkedEntry(env, streamerId, layer, ref));
  }
  const card: string | null | undefined = items?.card?.ref;
  if (typeof card === "string") checks.push(checkedCard(env, streamerId, card));
  const comment: string | null | undefined = items?.topic?.comment;
  if (typeof comment === "string") checks.push(checkedComment(env, streamerId, topic, comment));
  // The reads run at once; the error is still the first failed check in the order above.
  const failed = (await Promise.allSettled(checks)).find(
    (result: PromiseSettledResult<void>): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failed) throw failed.reason;
}

// Merged layers must not overlap in either orientation: a patch can move a cell onto a saved cell. They must also
// fit the `layers` column.
async function mergedLayers(
  env: AppEnv,
  streamerId: string,
  current: OverlayLayers,
  patch: LayersAction,
): Promise<OverlayLayers> {
  const next: OverlayLayers = mergeLayers(current, patch);
  for (const orientation of ORIENTATIONS)
    if (overlappingPair(next.cells[orientation]) !== null) throw new HttpError(400, "Layers must not overlap.");
  if (storedLayersText(next).length > STORED_LAYERS_LENGTH)
    throw new HttpError(400, "The layers are too large to save. Take a layer off the grid.");
  await checkItemRefs(env, streamerId, patch.items, next.items.topic.ref);
  return next;
}

// The state after an action at server time `now`. Pure apart from the ref check, so the rules read in one place.
export async function nextOverlayState(
  env: AppEnv,
  streamerId: string,
  current: OverlayState,
  action: OverlayAction,
  now: number = Date.now(),
): Promise<OverlayState> {
  const next: OverlayState = { ...current, revision: current.revision + 1 };
  if (action.action === "showResults") next.showResults = action.on;
  if (action.action === "message") {
    next.message = action.text;
    next.messageStyle = action.style;
    next.messageHideAfter = action.hideAfter ?? current.messageHideAfter;
  }
  if (action.action === "layers") next.layers = await mergedLayers(env, streamerId, current.layers, action);
  next.messageUntil = messageEnd(current, next, now, action.action === "message");
  // The test plays in the layers on stream, so taking the last of them off stream also ends a running test.
  if (!testable(next.layers)) next.chatTestUntil = 0;
  if (action.action === "chatTest") {
    // The test cannot start while no layer that it plays in is on stream. Stop always works.
    if (action.on && !testable(current.layers)) throw new HttpError(400, "Put a layer on stream first.");
    next.chatTestUntil = action.on ? now + CHAT_TEST_MS : 0;
  }
  return next;
}

// When source data changes, bump overlays that have a content layer of that source on the grid in the selected
// orientation, and notify the room. Leave other overlays unchanged.
export async function refreshOverlayFor(env: AppEnv, ownerId: string, sources: readonly ContentLayer[]): Promise<void> {
  await refreshWhere(env, "(SELECT id FROM streamers WHERE owner_id=?2)", ownerId, sources);
}

// Page-ID variant for background writes such as cron top-ups.
export async function refreshPageOverlay(
  env: AppEnv,
  streamerId: string,
  sources: readonly ContentLayer[],
): Promise<void> {
  await refreshWhere(env, "?2", streamerId, sources);
}

async function refreshWhere(
  env: AppEnv,
  page: "?2" | "(SELECT id FROM streamers WHERE owner_id=?2)",
  key: string,
  sources: readonly ContentLayer[],
): Promise<void> {
  const row = await env.DB.prepare(`UPDATE overlay_state SET revision=revision+1, updated_at=?1
    WHERE streamer_id=${page}
      AND EXISTS (SELECT 1 FROM json_each(?3) source WHERE ${placedLayerSql("source.value")})
    RETURNING streamer_id`)
    .bind(Date.now(), key, JSON.stringify(sources))
    .first<{ streamer_id: string }>();
  if (row) notifyOverlay(env, row.streamer_id);
}

/**
 * After the comment `commentId` changed or went. A page whose topic card shows it moves its revision, so the
 * overlay pages load the comment again. A removed comment also leaves the card, which then shows its topic. True
 * when the page had the comment on its card.
 */
export async function refreshCardComment(env: AppEnv, streamerId: string, commentId: string): Promise<boolean> {
  const row = await env.DB.prepare(`UPDATE overlay_state SET revision=revision+1, updated_at=?1,
      layers=CASE WHEN EXISTS(SELECT 1 FROM entry_comments WHERE id=?3 AND removed_at IS NULL) THEN layers
        ELSE json_remove(layers,'$.items.topic.comment','$.items.topic.replying') END
    WHERE streamer_id=?2 AND json_extract(layers,'$.items.topic.comment')=?3 RETURNING streamer_id`)
    .bind(Date.now(), streamerId, commentId)
    .first<{ streamer_id: string }>();
  if (row) notifyOverlay(env, streamerId);
  return row !== null;
}

/**
 * After a translation of the comment `commentId` to `locale` is ready. A page whose topic card shows that
 * translation moves its revision, so the overlay pages load the comment with it.
 */
export async function refreshCardTranslation(env: AppEnv, commentId: string, locale: Locale): Promise<void> {
  const row = await env.DB.prepare(`UPDATE overlay_state SET revision=revision+1, updated_at=?1
    WHERE streamer_id=(SELECT e.streamer_id FROM entry_comments c JOIN entries e ON e.id=c.entry_id WHERE c.id=?2)
      AND json_extract(layers,'$.items.topic.comment')=?2
      AND json_extract(layers,'$.items.topic.commentText')='translated'
      AND json_extract(layers,'$.items.topic.commentLocale')=?3 RETURNING streamer_id`)
    .bind(Date.now(), commentId, locale)
    .first<{ streamer_id: string }>();
  if (row) notifyOverlay(env, row.streamer_id);
}

// Retry limit for concurrent overlay saves.
const OVERLAY_WRITE_ATTEMPTS = 3;

// The number of editors whose last applied layer write the server keeps (`overlay_state.layers_writes`).
const WRITERS_KEPT = 8;

// The last applied layer write of each recent editor, as [writer, seq] pairs, the most recent editor first.
const layersWritesSchema = z.array(z.tuple([z.string().max(64), z.number().int().positive()])).max(WRITERS_KEPT);
type LayersWrites = z.infer<typeof layersWritesSchema>;

// The stored write order. A malformed value reads as no writes and is logged, so it never blocks overlay actions:
// the next layer write replaces it.
export function storedWrites(raw: string): LayersWrites {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = undefined;
  }
  const parsed = layersWritesSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  console.warn("overlay_layers_writes_invalid");
  return [];
}

// `writes` with `write` as the most recent entry. The oldest editor drops out after WRITERS_KEPT editors.
function recordWrite(writes: LayersWrites, write: LayersWrite): LayersWrites {
  const others: LayersWrites = writes.filter(([writer]: [string, number]): boolean => writer !== write.writer);
  const latest: [string, number] = [write.writer, write.seq];
  return [latest, ...others].slice(0, WRITERS_KEPT);
}

// True when the editor of `write` already has an applied write with the same or a larger number.
function passedWrite(writes: LayersWrites, write: LayersWrite): boolean {
  return writes.some(([writer, seq]: [string, number]): boolean => writer === write.writer && write.seq <= seq);
}

/**
 * The record of a feature of a topic (docs/stream-reports.md): one `stream_features` row, in the D1 batch of the
 * overlay write that put the topic on stream. The row goes in only when that write is the stored state now: the
 * new revision, with the time and the layers that it wrote. Thus a lost compare-and-set records nothing, also when
 * another write took the same revision. A topic that is gone or of another page records nothing. Two writes of the
 * same state at the same time record one row.
 */
export function featureRecord(
  env: AppEnv,
  streamerId: string,
  entryId: string,
  write: { revision: number; at: number; layers: string },
): D1PreparedStatement {
  const sql = `INSERT OR IGNORE INTO stream_features (streamer_id,entry_id,featured_at)
    SELECT ?1,?2,?3 WHERE EXISTS (SELECT 1 FROM entries WHERE id=?2 AND streamer_id=?1 AND kind='topic')
      AND EXISTS (SELECT 1 FROM overlay_state WHERE streamer_id=?1 AND revision=?4 AND updated_at=?3 AND layers=?5)`;
  return env.DB.prepare(sql).bind(streamerId, entryId, write.at, write.revision, write.layers);
}

/**
 * The result of `updateOverlay`. `changed` is false when the server ignored an old layer write. `featured` is the
 * topic that the change put on stream (`featuredTopic`), or null. The caller then credits its author.
 */
export interface OverlayUpdate {
  overlay: OverlayState;
  changed: boolean;
  featured: string | null;
}

// Compare-and-set the revision. On conflict, reapply the action to current state; callers then `notifyOverlay` if
// `changed`. A layer write that its editor already passed (a seq not above the last applied seq of that writer)
// changes nothing and returns the current state: a request that a slower network delivers late never overwrites the
// newer layers of the same editor, also when other editors saved in between.
export async function updateOverlay(
  env: AppEnv,
  userId: string,
  streamerId: string,
  action: OverlayAction,
): Promise<OverlayUpdate> {
  const page = await assertStreamerWritable(env, streamerId, userId);
  if (page.ownerId !== userId) throw new HttpError(403, "Only the streamer can control the overlay.");
  const write: LayersWrite | undefined = action.action === "layers" ? action.write : undefined;
  for (let attempt = 0; attempt < OVERLAY_WRITE_ATTEMPTS; attempt++) {
    const row = await env.DB.prepare(`SELECT ${OVERLAY_COLUMNS},layers_writes FROM overlay_state WHERE streamer_id=?`)
      .bind(streamerId)
      .first<OverlayRow & { layers_writes: string }>();
    const current = overlayValue(row);
    const writes: LayersWrites = storedWrites(row?.layers_writes ?? "[]");
    if (write && passedWrite(writes, write)) return { overlay: current, changed: false, featured: null };
    const next = await nextOverlayState(env, streamerId, current, action);
    const applied: LayersWrites = write ? recordWrite(writes, write) : writes;
    const featured: string | null = featuredTopic(current.layers, next.layers);
    const layersText: string = storedLayersText(next.layers);
    const now: number = Date.now();
    // The columns from before the overlay studio keep their values: `air`, `preview`, `position`, `size`, `instant`.
    const upsert: D1PreparedStatement = env.DB.prepare(`INSERT INTO overlay_state (streamer_id,show_results,message,
        message_style,message_hide_s,message_until,layers,chat_test_until,layers_writes,revision,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(streamer_id) DO UPDATE SET show_results=excluded.show_results,message=excluded.message,
        message_style=excluded.message_style,message_hide_s=excluded.message_hide_s,
        message_until=excluded.message_until,layers=excluded.layers,chat_test_until=excluded.chat_test_until,
        layers_writes=excluded.layers_writes,revision=excluded.revision,updated_at=excluded.updated_at
      WHERE overlay_state.revision=?`).bind(
      streamerId,
      next.showResults ? 1 : 0,
      next.message,
      next.messageStyle,
      next.messageHideAfter,
      next.messageUntil,
      layersText,
      next.chatTestUntil,
      JSON.stringify(applied),
      next.revision,
      now,
      current.revision,
    );
    const record: D1PreparedStatement[] =
      featured === null
        ? []
        : [featureRecord(env, streamerId, featured, { revision: next.revision, at: now, layers: layersText })];
    const [result] = await env.DB.batch([upsert, ...record]);
    if (result.meta.changes > 0) return { overlay: next, changed: true, featured };
  }
  throw new HttpError(409, "The overlay changed in another tab. Try again.");
}

interface TopicRow {
  id: string;
  title: string;
  category: string;
  author_id: string;
  author: string;
  image: string | null;
  avatar_preset: number | null;
  likes: number;
  on_stream: string | null;
}

interface PollChoiceRow {
  id: string;
  title: string;
  mash: number;
  by_owner: number;
  author: string;
}

interface CardRow {
  id: string;
  icon: CardIcon | null;
  title: string;
  body: string;
  button_label: string | null;
  button_target: string | null;
}

interface CommentRow {
  id: string;
  created_at: number;
  text: string;
  author_id: string;
  author: string;
  image: string | null;
  avatar_preset: number | null;
  likes: number;
  mentions: string;
}

const mentionRanges = z.array(z.object({ userId: z.string(), start: z.number(), end: z.number() }));

/** What the topic card can show: the top-level comments of the topic `?1` of the page `?2`, not removed or hidden. */
const CARD_COMMENTS = `FROM entry_comments c JOIN user u ON u.id=c.author_id JOIN entries e ON e.id=c.entry_id
  WHERE c.entry_id=?1 AND e.streamer_id=?2 AND e.kind='topic' AND c.parent_id IS NULL AND c.removed_at IS NULL
    AND NOT ${hiddenEntry("e")} AND NOT ${hiddenComment("c")}`;
const CARD_COMMENT_SELECT = `SELECT c.id,c.created_at,c.text,c.author_id,u.name AS author,u.image,u.avatar_preset,
  (SELECT count(*) FROM comment_likes l WHERE l.comment_id=c.id) AS likes,
  coalesce((SELECT json_group_array(json_object('userId',m.user_id,'start',m.start,'end',m.end))
    FROM comment_mentions m WHERE m.comment_id=c.id),'[]') AS mentions`;
const CARD_COMMENT_COLUMNS = `${CARD_COMMENT_SELECT} ${CARD_COMMENTS}`;
/** A comment `c` with a time range has an answer, as `answered` of `ON_STREAM_COLUMN` counts it. */
const COMMENT_ANSWERED = "EXISTS(SELECT 1 FROM answer_ranges r WHERE r.comment_id=c.id)";

function cardComment(row: CommentRow): OverlayComment {
  return {
    id: row.id,
    createdAt: row.created_at,
    text: row.text,
    mentions: mentionRanges.parse(JSON.parse(row.mentions)),
    author: row.author,
    avatar: publicAvatar(row.author_id, row.image),
    avatarPreset: row.avatar_preset,
    likes: row.likes,
  };
}

const CARD_RANGES: string = rangesColumn(
  "r.entry_id=?1 AND r.streamer_id=?2 AND r.source='auto' AND r.comment_id IS ?3",
);

/** The comments that the topic card steps through: the oldest first. */
export const CARD_COMMENT_LIMIT = 50;

/** What a page needs of the comments of the topic layer `item`. */
export interface CardComments {
  item: TopicItem;
  /**
   * Only for the owner: the list of the comments that the card can show, with their translations to `locale`. A
   * null `locale` gives no translations. `keep` holds the languages that the owner reads in the original.
   */
  list?: { locale: Locale | null; keep: readonly Locale[] };
}

/**
 * The comment on the topic card, and for the owner the list of the comments of the topic. The card shows a
 * comment only while it is a top-level comment of its topic that is not removed: any other stored comment reads as
 * no comment, and the card shows the topic. The comment on the card gets its translation only when the card shows
 * the translation: to the language of the card, and without the languages that a reader keeps.
 */
async function cardComments(
  env: AppEnv,
  streamerId: string,
  { item, list }: CardComments,
): Promise<Pick<OverlayData, "topicComment" | "topicCards" | "topicComments">> {
  if (item.ref === null) return { topicComment: null };
  const scope: [string, string] = [item.ref, streamerId];
  const [shown, listed, count, range, owned] = await env.DB.batch([
    env.DB.prepare(`${CARD_COMMENT_COLUMNS} AND c.id=?3`).bind(...scope, item.comment),
    env.DB.prepare(`${CARD_COMMENT_COLUMNS} ORDER BY c.created_at,c.id LIMIT ?3`).bind(...scope, CARD_COMMENT_LIMIT),
    env.DB.prepare(`SELECT count(*) AS total,coalesce(sum(${COMMENT_ANSWERED}),0) AS answered ${CARD_COMMENTS}`).bind(
      ...scope,
    ),
    // The automatic time ranges of what the card shows: of its comment, else of its topic.
    env.DB.prepare(`SELECT ${CARD_RANGES} AS answer`).bind(...scope, item.comment),
    // The list of the owner: past the limit, the comments without an answer go first, so answered ones cannot hide them.
    env.DB.prepare(
      `${CARD_COMMENT_SELECT},${COMMENT_ANSWERED} AS answered ${CARD_COMMENTS} ORDER BY answered,c.created_at,c.id LIMIT ?3`,
    ).bind(...scope, CARD_COMMENT_LIMIT),
  ]);
  const topicComment: OverlayComment | null = (shown.results as CommentRow[]).map(cardComment)[0] ?? null;
  const topicCards: OverlayComment[] = (listed.results as CommentRow[]).map(cardComment);
  if (item.commentText === "translated" && item.commentLocale !== null)
    await attachTranslations(env, topicComment ? [topicComment, ...topicCards] : topicCards, item.commentLocale);
  if (!list) return { topicComment, topicCards };
  // The oldest first again.
  const items: OverlayComment[] = (owned.results as (CommentRow & { answered: number })[])
    .map((row): OverlayComment => ({ ...cardComment(row), answered: row.answered === 1 }))
    .sort((a: OverlayComment, b: OverlayComment): number => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  if (list.locale !== null) await attachTranslations(env, items, list.locale, list.keep);
  const counts = count.results[0] as { total: number; answered: number } | undefined;
  const answer: string | null = (range.results[0] as { answer: string | null } | undefined)?.answer ?? null;
  const reply: AnswerRange | null = answer === null ? null : (answerValue(answer).ranges.at(-1) ?? null);
  const topicComments = { items, total: counts?.total ?? 0, answered: counts?.answered ?? 0, reply };
  return { topicComment, topicCards, topicComments };
}

// Include referenced topics older than the newest 50.
export function sourceTopics(sources: readonly ContentSource[]): string[] {
  return sources.flatMap((source: ContentSource): string[] =>
    source.type === "topic" && source.ref !== null ? [source.ref] : [],
  );
}

// Source data for topics, Up next, Community, and Support. Include `topicIds` even outside the newest 50. With
// `comments`, also the comment on the topic card. With the list of the owner (`comments.list`), each topic also
// has its time on stream.
export async function getOverlayData(
  env: AppEnv,
  streamerId: string,
  topicIds: readonly string[],
  comments?: CardComments,
): Promise<OverlayData> {
  const [polls, topics, cards, next, support] = await env.DB.batch([
    // The newest polls of the page owner, then the newest polls of other people. Viewer polls cannot push the
    // owner's polls out of the list. Polls that moderation holds stay out.
    env.DB.prepare(`WITH p AS (SELECT e.id,e.title,e.created_at,e.author_id,(${byOwner("e")}) AS by_owner,
        EXISTS(SELECT 1 FROM entry_mash m WHERE m.entry_id=e.id) AS mash
        FROM entries e WHERE e.streamer_id=? AND e.kind!='topic' AND ${notHeld("e")})
      SELECT p.id,p.title,p.mash,p.by_owner,u.name AS author FROM p JOIN user u ON u.id=p.author_id
      WHERE p.id IN (SELECT id FROM p WHERE by_owner=1 ORDER BY created_at DESC,id DESC LIMIT ${LIST_LIMIT})
        OR p.id IN (SELECT id FROM p WHERE by_owner=0 ORDER BY created_at DESC,id DESC LIMIT ${LIST_LIMIT})
      ORDER BY p.by_owner DESC,p.created_at DESC,p.id DESC`).bind(streamerId),
    env.DB.prepare(`SELECT e.id,e.title,e.category,e.author_id,u.name AS author,u.image,u.avatar_preset,
        COALESCE(activity.likes,0) AS likes, ${comments?.list ? ON_STREAM_COLUMN : "NULL AS on_stream"}
      FROM entries e JOIN user u ON u.id=e.author_id
      LEFT JOIN entry_activity_counts activity ON activity.entry_id=e.id
      WHERE e.streamer_id=? AND e.kind='topic' AND NOT ${hiddenEntry("e")}
        AND (e.id IN (SELECT id FROM entries WHERE streamer_id=? AND kind='topic' AND NOT ${hiddenEntry()}
        ORDER BY created_at DESC LIMIT ${LIST_LIMIT}) OR e.id IN (SELECT value FROM json_each(?)))
      ORDER BY e.created_at DESC`).bind(streamerId, streamerId, JSON.stringify(topicIds)),
    env.DB.prepare(
      "SELECT id,icon,title,body,button_label,button_target FROM community_cards WHERE streamer_id=? ORDER BY position",
    ).bind(streamerId),
    env.DB.prepare(`SELECT title,starts_at FROM stream_events WHERE streamer_id=? AND status='scheduled' AND hidden=0 AND starts_at>?
      ORDER BY starts_at LIMIT 1`).bind(streamerId, Date.now()),
    env.DB.prepare("SELECT kind,label,url FROM streamer_links WHERE streamer_id=? ORDER BY position LIMIT 1").bind(
      streamerId,
    ),
  ]);
  const event = next.results[0] as { title: string; starts_at: number } | undefined;
  const link = support.results[0] as { kind: SupportLinkKind; label: string | null; url: string } | undefined;
  return {
    polls: (polls.results as PollChoiceRow[]).map((row: PollChoiceRow) => ({
      id: row.id,
      title: row.title,
      mash: row.mash === 1,
      author: row.author,
      byOwner: row.by_owner === 1,
    })),
    topics: (topics.results as TopicRow[]).map((row: TopicRow) => ({
      id: row.id,
      title: row.title,
      category: row.category,
      author: row.author,
      avatar: row.image === `/images/avatar/${encodeURIComponent(row.author_id)}` ? row.image : null,
      avatarPreset: row.avatar_preset,
      likes: row.likes,
      ...(row.on_stream === null ? {} : { onStream: onStreamValue(row.on_stream) }),
    })),
    cards: (cards.results as CardRow[]).map((row: CardRow) => ({
      id: row.id,
      icon: row.icon,
      title: row.title,
      body: row.body,
      label: row.button_label,
      target: row.button_target,
    })),
    next: event ? { title: event.title, startsAt: event.starts_at } : null,
    support: link ?? null,
    ...(comments ? await cardComments(env, streamerId, comments) : { topicComment: null }),
  };
}

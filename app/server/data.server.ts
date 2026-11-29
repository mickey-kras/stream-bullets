import { mentionStatements, notificationStatements, validateMentions } from "./discussion-notifications.server";
import { and, asc, count, desc, eq, getTableColumns, gt, ne, or, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { z } from "zod";
import { streamers, user } from "../../db/schema";
import type { AppEnv } from "../env";
import type { Locale } from "../i18n";
import type {
  BoardSnapshot,
  DisplayPrefs,
  Entry,
  EntryKind,
  EntryStatus,
  LiveSnapshot,
  Reaction,
  Streamer,
  StreamerDirectory,
  StreamerStatus,
} from "../types";
import {
  assertStreamerWritable,
  canCreateStreamer,
  canViewStreamer,
  isAdmin,
  isStreamerVisible,
  streamerRole,
} from "./access.server";
import { IDEA_CATEGORIES, isUntouchedTemplate, NEW_IDEA_STATUS } from "../lib/ideas";
import { BINARY_OPTIONS } from "../lib/polls";
import { auditStatement, type AuditEntry } from "./audit.server";
import { HttpError, validationError } from "./http.server";
import { imageStorageKey } from "./images.server";
import { MASH_COLUMN, mashValue } from "./mash-sql";
import { POLL_GROUP_AFTER, POLL_GROUP_ORDER, SQL_NOW, autoPoll, groupedPolls, notHeld, openPoll } from "./poll-sql";
import {
  directoryQuerySchema,
  displayPrefsSchema,
  entryActionSchema,
  entryQuerySchema,
  keepOriginalSchema,
  localeSchema,
  profileSchema,
  streamerEditSchema,
  streamerSchema,
} from "./validation";
import type { DirectoryQuery, EntryAction, EntryQuery, ProfileInput, StreamerEdit, StreamerInput } from "./validation";

const PAGE_SIZE = 50;
const MAX_ENTRIES = 1000;
const MAX_COMMENTS = 10000;
const cursorSchema = z
  .object({
    scope: z.string(),
    sort: z.enum(["newest", "top"]),
    query: z.string(),
    score: z.number().int(),
    time: z.number().int().nonnegative(),
    id: z.string().uuid(),
    // Grouped polls list only: the group of the last row, and the list time that decides which polls are active.
    group: z.number().int().min(0).max(2).optional(),
    at: z.number().int().nonnegative().optional(),
  })
  .strict();
type Cursor = z.infer<typeof cursorSchema>;

interface EntryRow {
  id: string;
  streamer_id: string;
  author_id: string;
  kind: EntryKind;
  title: string;
  body: string;
  category: string;
  options: string;
  binary_labels: string | null;
  created_at: number;
  ends_at: number | null;
  revealed: number;
  author: string;
  avatar: string | null;
  avatar_preset: number | null;
  likes: number;
  dislikes: number;
  comments: number;
  vote_counts: string;
  reaction: Reaction;
  my_vote: number | null;
  score: number;
  status: EntryStatus | null;
  status_reason: string | null;
  reported: number;
  mash: string | null;
  // Grouped polls list only.
  poll_group?: number;
}
interface PermissionRow {
  id: string;
  streamer_id: string;
  author_id: string;
  owner_id: string;
  kind: EntryKind;
  title: string;
}

export function parsed<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw validationError(result.error, "Invalid input.");
  return result.data;
}

export function publicAvatar(id: string, value: string | null): string | null {
  return value === `/images/avatar/${encodeURIComponent(id)}` ? value : null;
}

export function decodeCursor(value: string | null, scope: string, sort: "newest" | "top", query = ""): Cursor | null {
  if (!value) return null;
  let decoded: unknown;
  try {
    const bytes = Uint8Array.from(
      atob(value.replaceAll("-", "+").replaceAll("_", "/")),
      (character: string): number => character.codePointAt(0)!,
    );
    decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new HttpError(400, "Invalid page cursor.");
  }
  const cursor = parsed(cursorSchema, decoded);
  if (cursor.scope !== scope || cursor.sort !== sort || cursor.query !== query)
    throw new HttpError(400, "This page cursor belongs to another list.");
  return cursor;
}

export function encodeCursor(cursor: Cursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify(cursor));
  return btoa(Array.from(bytes, (byte: number): string => String.fromCodePoint(byte)).join(""))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

const HANDLE_CHANGE_INTERVAL = 30 * 86_400_000;

function ownedImage(kind: "background" | "logo", ownerId: string, value: string | null): string | null {
  return value === `/images/${kind}/${encodeURIComponent(ownerId)}` ? value : null;
}

// Privileged API views add moderation reason and last handle change.
// A streamers row with the owner's preset avatar, which the page logo falls back to.
type StreamerRow = typeof streamers.$inferSelect & { ownerAvatarPreset?: number | null };

// Every streamers column plus the owner's `avatar_preset`.
const streamerColumns = {
  ...getTableColumns(streamers),
  ownerAvatarPreset: sql<number | null>`(SELECT avatar_preset FROM user WHERE user.id = ${streamers.ownerId})`,
};

function streamerValue(row: StreamerRow, privileged = false): Streamer {
  const preset = row.ownerAvatarPreset;
  return {
    id: row.id,
    ownerId: row.ownerId,
    handle: row.handle,
    name: row.name,
    about: row.about,
    avatar: publicAvatar(row.ownerId, row.avatar),
    background: ownedImage("background", row.ownerId, row.background),
    logo: ownedImage("logo", row.ownerId, row.logo),
    ownerAvatarPreset: typeof preset === "number" && preset >= 0 && preset <= 17 ? preset : null,
    isOfficial: row.isOfficial,
    status: row.status,
    statusReason: privileged ? row.statusReason : null,
    statusChangedAt: privileged ? row.statusChangedAt : null,
    handleChangedAt: privileged ? row.handleChangedAt : null,
  };
}

function directoryCursor(value: string | null): { official: boolean; handle: string } | null {
  if (value === null) return null;
  // Legacy plain-handle cursors follow official pages.
  const match = /^(?:([01])\.)?([a-z0-9_]{3,30})$/u.exec(value);
  if (!match) throw new HttpError(400, "Invalid page cursor.");
  return { official: match[1] === "1", handle: match[2] };
}

// Pages the public directory lists: not suspended, and matching `query` by name or handle.
function directoryFilter(query: string): SQL | undefined {
  const escapedQuery: string = query.replaceAll(/[\\%_]/gu, String.raw`\$&`);
  const pattern: string = `%${escapedQuery}%`;
  return and(
    ne(streamers.status, "suspended"),
    query
      ? sql`(${streamers.name} LIKE ${pattern} ESCAPE '\\' OR ${streamers.handle} LIKE ${pattern} ESCAPE '\\')`
      : undefined,
  );
}

// How many pages the directory lists for `query` ("Showing 8 of 10 pages").
export async function countStreamers(env: AppEnv, query: DirectoryQuery["query"] = ""): Promise<number> {
  const input = parsed(directoryQuerySchema, { query });
  const [row] = await drizzle(env.DB).select({ total: count() }).from(streamers).where(directoryFilter(input.query));
  return row?.total ?? 0;
}

// Official pages first, then handle; exclude suspended pages. Search name/handle. Prefix official-group
// cursors with `1.`.
export async function listStreamers(
  env: AppEnv,
  cursor: string | null = null,
  query: DirectoryQuery["query"] = "",
): Promise<StreamerDirectory> {
  const input = parsed(directoryQuerySchema, { cursor, query });
  const after = directoryCursor(input.cursor);
  let afterFilter: SQL | undefined;
  if (after !== null) {
    const following = and(eq(streamers.isOfficial, false), gt(streamers.handle, after.handle));
    afterFilter = after.official
      ? or(eq(streamers.isOfficial, false), and(eq(streamers.isOfficial, true), gt(streamers.handle, after.handle)))
      : following;
  }
  const rows = await drizzle(env.DB)
    .select(streamerColumns)
    .from(streamers)
    .where(and(directoryFilter(input.query), afterFilter))
    .orderBy(desc(streamers.isOfficial), asc(streamers.handle))
    .limit(PAGE_SIZE + 1);
  const page = rows.slice(0, PAGE_SIZE);
  const last = page.at(-1);
  const cursorPrefix: string = last?.isOfficial ? "1." : "";
  return {
    streamers: page.map((row) => streamerValue(row)),
    nextCursor: rows.length > PAGE_SIZE && last ? `${cursorPrefix}${last.handle}` : null,
  };
}

async function streamerRow(env: AppEnv, handle: string): Promise<StreamerRow | null> {
  if (!/^[a-z0-9_]{3,30}$/u.test(handle)) return null;
  const [row] = await drizzle(env.DB)
    .select(streamerColumns)
    .from(streamers)
    .where(eq(streamers.handle, handle))
    .limit(1);
  return row ?? null;
}

// Unfiltered lookup: enforce status separately (`assertStreamerWritable` for writes, `getVisibleStreamer` for
// reads).
export async function getStreamer(env: AppEnv, handle: string): Promise<Streamer | null> {
  const row = await streamerRow(env, handle);
  return row ? streamerValue(row) : null;
}

// Return null for missing pages or suspensions hidden from this viewer.
export async function getVisibleStreamer(
  env: AppEnv,
  handle: string,
  viewerId: string | null,
): Promise<Streamer | null> {
  const row = await streamerRow(env, handle);
  if (!row) return null;
  const owner = viewerId !== null && row.ownerId === viewerId;
  if (row.status === "active") return streamerValue(row, owner);
  const role = await streamerRole(env, row, viewerId);
  if (!isStreamerVisible(row.status, role)) return null;
  return streamerValue(row, role.owner || role.admin);
}

export async function getOwnStreamer(env: AppEnv, userId: string): Promise<Streamer | null> {
  const [row] = await drizzle(env.DB)
    .select(streamerColumns)
    .from(streamers)
    .where(eq(streamers.ownerId, userId))
    .limit(1);
  return row ? streamerValue(row, true) : null;
}

export async function consumeMutationQuota(env: AppEnv, userId: string, content = false): Promise<void> {
  const limit = content ? 6 : 60;
  const key = `${content ? "content" : "write"}:${userId}`;
  const result = await env.DB.prepare(`
    INSERT INTO app_rate_limits (key, count, window_start) VALUES (?, 1, CAST(strftime('%s','now') AS INTEGER)/60*60000)
    ON CONFLICT(key) DO UPDATE SET
      count = CASE WHEN app_rate_limits.window_start < excluded.window_start THEN 1 ELSE app_rate_limits.count + 1 END,
      window_start = excluded.window_start
    WHERE app_rate_limits.window_start < excluded.window_start OR app_rate_limits.count < ?
    RETURNING count
  `)
    .bind(key, limit)
    .first<{ count: number }>();
  if (!result) throw new HttpError(429, "Too many requests. Wait one minute and try again.");
}

function handleConflict(error: unknown): never {
  let message = "";
  if (error instanceof Error) {
    const causeMessage = error.cause instanceof Error ? error.cause.message : "";
    message = `${error.message} ${causeMessage}`;
  }
  if (message.includes("UNIQUE constraint failed: streamers.handle"))
    throw new HttpError(409, "This handle is already in use.", "handle_taken");
  throw error;
}

// Handle changes require 30 days and break old/overlay links without redirects. Return the current timestamp
// if unchanged.
function handleChange(current: typeof streamers.$inferSelect, handle: string | undefined, now: number): number | null {
  if (handle === undefined || handle === current.handle) return current.handleChangedAt;
  if (current.handleChangedAt !== null && now - current.handleChangedAt < HANDLE_CHANGE_INTERVAL) {
    const retryAt = new Date(current.handleChangedAt + HANDLE_CHANGE_INTERVAL).toISOString();
    throw new HttpError(
      409,
      `You can change your handle once every 30 days. Try again on ${retryAt.slice(0, 10)}.`,
      "handle_cooldown",
      { retryAt },
    );
  }
  return now;
}

// A handle change writes its time only over the time it read, so a parallel change cannot skip the cooldown.
// Other edits leave the column alone and never write back a stale value.
function handleUpdate(
  current: typeof streamers.$inferSelect,
  handle: string | undefined,
  now: number,
): { set: { handleChangedAt?: number | null }; guard: SQL | undefined } {
  const changedAt = handleChange(current, handle, now);
  if (changedAt === current.handleChangedAt) return { set: {}, guard: undefined };
  const guard =
    current.handleChangedAt === null
      ? sql`${streamers.handleChangedAt} IS NULL`
      : eq(streamers.handleChangedAt, current.handleChangedAt);
  return { set: { handleChangedAt: changedAt }, guard };
}

const HANDLE_RACE = "Your page changed while saving. Refresh and try again.";

async function ownerAvatarPreset(env: AppEnv, userId: string): Promise<number | null> {
  const [row] = await drizzle(env.DB)
    .select({ preset: user.avatarPreset })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return row?.preset ?? null;
}

async function ownStreamerRow(env: AppEnv, userId: string): Promise<typeof streamers.$inferSelect | null> {
  const [row] = await drizzle(env.DB).select().from(streamers).where(eq(streamers.ownerId, userId)).limit(1);
  return row ?? null;
}

// Creates the account's page, or replaces its handle, name and about (the original settings form).
export async function saveStreamer(env: AppEnv, userId: string, input: StreamerInput): Promise<Streamer> {
  const value = parsed(streamerSchema, input);
  await consumeMutationQuota(env, userId);
  const [account] = await drizzle(env.DB).select({ image: user.image }).from(user).where(eq(user.id, userId)).limit(1);
  if (!account) throw new HttpError(401, "Sign in to create a streamer profile.");
  const current = await ownStreamerRow(env, userId);
  if (current) await assertStreamerWritable(env, current.id, userId);
  else if (!(await canCreateStreamer(env, userId)))
    throw new HttpError(403, "Streamer profiles need approval. Join the streamer waitlist first.");
  const avatar = publicAvatar(userId, account.image);
  const handle = current ? handleUpdate(current, value.handle, Date.now()) : { set: {}, guard: undefined };
  try {
    const [row] = await drizzle(env.DB)
      .insert(streamers)
      .values({ id: crypto.randomUUID(), ownerId: userId, ...value, avatar })
      .onConflictDoUpdate({
        target: streamers.ownerId,
        set: { ...value, avatar, ...handle.set },
        setWhere: handle.guard,
      })
      .returning();
    if (!row) throw new HttpError(409, HANDLE_RACE);
    return streamerValue({ ...row, ownerAvatarPreset: await ownerAvatarPreset(env, userId) }, true);
  } catch (error: unknown) {
    return handleConflict(error);
  }
}

// Writes an edit of the page. A lost handle race is a 409. `logoMode: "logo"` alone keeps the stored logo: nothing
// to write.
async function writeStreamerEdit(
  env: AppEnv,
  current: typeof streamers.$inferSelect,
  set: Partial<typeof streamers.$inferInsert>,
  guard: SQL | undefined,
): Promise<typeof streamers.$inferSelect> {
  if (Object.keys(set).length === 0) return current;
  let row: typeof streamers.$inferSelect | undefined;
  try {
    [row] = await drizzle(env.DB)
      .update(streamers)
      .set(set)
      .where(and(eq(streamers.id, current.id), guard))
      .returning();
  } catch (error: unknown) {
    handleConflict(error);
  }
  if (!row) throw guard ? new HttpError(409, HANDLE_RACE) : new HttpError(404, "Create your streamer page first.");
  return row;
}

// Patch supplied fields only. `logoMode: "profile"` drops the logo; `"logo"` requires an upload.
export async function updateStreamer(env: AppEnv, userId: string, input: StreamerEdit): Promise<Streamer> {
  const value = parsed(streamerEditSchema, input);
  const current = await ownStreamerRow(env, userId);
  if (!current) throw new HttpError(404, "Create your streamer page first.");
  await assertStreamerWritable(env, current.id, userId);
  await consumeMutationQuota(env, userId);
  if (value.logoMode === "logo" && !current.logo) throw new HttpError(400, "Upload a logo first.");
  const previousLogo = value.logoMode === "profile" && current.logo ? await imageStorageKey(env, userId, "logo") : null;
  const handle = handleUpdate(current, value.handle, Date.now());
  const set: Partial<typeof streamers.$inferInsert> = { ...handle.set };
  if (value.name !== undefined) set.name = value.name;
  if (value.about !== undefined) set.about = value.about;
  if (value.handle !== undefined) set.handle = value.handle;
  if (value.logoMode === "profile") set.logo = null;
  const row = await writeStreamerEdit(env, current, set, handle.guard);
  if (previousLogo) await env.IMAGES.delete([...new Set([previousLogo, `logo/${userId}`])]);
  return streamerValue({ ...row, ownerAvatarPreset: await ownerAvatarPreset(env, userId) }, true);
}

// `PATCH /api/profile`: the display name and preset avatar. A preset does not remove an uploaded picture.
export async function updateProfile(
  env: AppEnv,
  userId: string,
  input: ProfileInput,
): Promise<{ name: string; avatarPreset: number | null }> {
  const value = parsed(profileSchema, input);
  await consumeMutationQuota(env, userId);
  const set: Partial<typeof user.$inferInsert> = { updatedAt: new Date() };
  if (value.name !== undefined) set.name = value.name;
  if (value.avatarPreset !== undefined) set.avatarPreset = value.avatarPreset;
  const [row] = await drizzle(env.DB)
    .update(user)
    .set(set)
    .where(eq(user.id, userId))
    .returning({ name: user.name, avatarPreset: user.avatarPreset });
  if (!row) throw new HttpError(401, "Sign in to continue.");
  return row;
}

// `PATCH /api/me/locale`. Null forgets the saved language.
export async function setLocale(env: AppEnv, userId: string, input: unknown): Promise<Locale | null> {
  const { locale } = parsed(localeSchema, input);
  await consumeMutationQuota(env, userId);
  await drizzle(env.DB).update(user).set({ locale, updatedAt: new Date() }).where(eq(user.id, userId));
  return locale;
}

// `PATCH /api/me/keep-original`. Replaces the saved list. An empty list translates all content again.
export async function setKeepOriginal(env: AppEnv, userId: string, input: unknown): Promise<Locale[]> {
  const { locales } = parsed(keepOriginalSchema, input);
  await consumeMutationQuota(env, userId);
  await drizzle(env.DB)
    .update(user)
    .set({ keepOriginal: locales.length > 0 ? JSON.stringify(locales) : null, updatedAt: new Date() })
    .where(eq(user.id, userId));
  return locales;
}

// `PATCH /api/me/preferences`. Replaces the saved preferences; the client debounces by one second.
export async function setDisplayPrefs(env: AppEnv, userId: string, input: unknown): Promise<DisplayPrefs> {
  const preferences = parsed(displayPrefsSchema, input);
  await consumeMutationQuota(env, userId);
  await drizzle(env.DB)
    .update(user)
    .set({ displayPrefs: JSON.stringify(preferences), updatedAt: new Date() })
    .where(eq(user.id, userId));
  return preferences;
}

// Triggers (0031) keep entry_activity_counts current; an entry with no counts row reads zeros.
const entrySelect = `
  SELECT e.*, u.name AS author, u.image AS avatar, u.avatar_preset,
    COALESCE(activity.likes,0) AS likes, COALESCE(activity.dislikes,0) AS dislikes,
    COALESCE(activity.comments,0) AS comments,
    (SELECT json_group_array(json_object('choice',choice,'count',votes)) FROM entry_vote_counts vc
      WHERE vc.entry_id=e.id AND vc.votes>0) AS vote_counts,
    COALESCE((SELECT value FROM entry_reactions r WHERE r.entry_id=e.id AND r.user_id=?),0) AS reaction,
    (SELECT choice FROM entry_votes v WHERE v.entry_id=e.id AND v.user_id=?) AS my_vote,
    COALESCE(activity.likes-activity.dislikes,0) AS score,
    EXISTS(SELECT 1 FROM content_reports cr WHERE cr.target_kind='entry' AND cr.target_id=e.id
      AND cr.reporter_id=? AND cr.status='open') AS reported,
    ${MASH_COLUMN}
  FROM entries e JOIN user u ON u.id=e.author_id
  LEFT JOIN entry_activity_counts activity ON activity.entry_id=e.id
`;

function entryValue(row: EntryRow): Entry {
  const options = z.array(z.string()).parse(JSON.parse(row.binary_labels ?? row.options));
  const grouped = z
    .array(z.object({ choice: z.number().int(), count: z.number().int().nonnegative() }))
    .parse(JSON.parse(row.vote_counts));
  const counts = options.map(
    (_option: string, index: number): number =>
      grouped.find((value: { choice: number; count: number }) => value.choice === index)?.count ?? 0,
  );
  const mash = mashValue(row.mash, options.length);
  return {
    id: row.id,
    streamerId: row.streamer_id,
    authorId: row.author_id,
    author: row.author,
    avatar: publicAvatar(row.author_id, row.avatar),
    avatarPreset: row.avatar_preset,
    kind: mash ? "mash" : row.kind,
    title: row.title,
    body: row.body,
    category: row.category,
    createdAt: row.created_at,
    endsAt: row.ends_at,
    revealed: row.revealed === 1,
    options,
    counts: row.kind === "binary" && !row.revealed ? null : counts,
    total: counts.reduce((sum: number, count: number): number => sum + count, 0),
    likes: row.likes,
    dislikes: row.dislikes,
    comments: row.comments,
    reaction: row.reaction,
    myVote: row.my_vote,
    status: row.status ?? null,
    statusReason: row.status_reason ?? null,
    reported: row.reported === 1,
    mash,
  };
}

export async function getEntry(env: AppEnv, id: string, viewerId: string | null): Promise<Entry | null> {
  const row = await env.DB.prepare(`${entrySelect} WHERE e.id=?`)
    .bind(viewerId ?? "", viewerId ?? "", viewerId ?? "", id)
    .first<EntryRow>();
  return row ? entryValue(row) : null;
}

// A topic or poll, or null when it does not exist or its page is suspended and hidden from the viewer.
export async function getVisibleEntry(env: AppEnv, id: string, viewerId: string | null): Promise<Entry | null> {
  const entry = await getEntry(env, id, viewerId);
  if (!entry) return null;
  const page = await env.DB.prepare("SELECT owner_id, status FROM streamers WHERE id=?")
    .bind(entry.streamerId)
    .first<{ owner_id: string; status: StreamerStatus }>();
  if (!page) return null;
  return (await canViewStreamer(env, { ownerId: page.owner_id, status: page.status }, viewerId)) ? entry : null;
}

export async function getOverlaySnapshot(
  env: AppEnv,
  streamerId: string,
  pollId: string | null,
): Promise<LiveSnapshot> {
  // Automatic selection (`pollId` null) reads only polls of the page owner: the newest active one, then the newest.
  // A viewer poll reaches the overlay only by its ID, when the owner picks it. Moderation-held polls never do.
  const selection =
    pollId === null
      ? `COALESCE(
    (SELECT id FROM entries WHERE streamer_id=? AND kind!='topic' AND ${openPoll(SQL_NOW)} AND ${autoPoll()}
      ORDER BY created_at DESC,id DESC LIMIT 1),
    (SELECT id FROM entries WHERE streamer_id=? AND kind!='topic' AND ${autoPoll()}
      ORDER BY created_at DESC,id DESC LIMIT 1)
  )`
      : "?";
  const parameters: string[] =
    pollId === null ? ["", "", "", streamerId, streamerId, streamerId] : ["", "", "", pollId, streamerId];
  const results = await env.DB.batch([
    env.DB.prepare("SELECT revision, status, owner_id FROM streamers WHERE id=?").bind(streamerId),
    env.DB.prepare(
      `${entrySelect} WHERE e.id=${selection} AND e.streamer_id=? AND e.kind!='topic' AND ${notHeld("e")}`,
    ).bind(...parameters),
  ]);
  const page = results[0]?.results[0] as { revision: number; status: string; owner_id: string } | undefined;
  if (page === undefined) throw new HttpError(404, "Streamer not found.");
  const { revision } = page;
  // A suspended page shows nothing in the overlay.
  const rows = page.status === "suspended" ? [] : (results[1].results as unknown as EntryRow[]);
  return {
    type: "snapshot",
    revision,
    serverNow: Date.now(),
    polls: rows.map((row: EntryRow): LiveSnapshot["polls"][number] => {
      const entry = entryValue(row);
      return {
        id: entry.id,
        title: entry.title,
        kind: entry.kind,
        options: entry.options,
        endsAt: entry.endsAt,
        revealed: entry.revealed,
        counts: entry.counts,
        total: entry.total,
        mash: entry.mash,
        byOwner: row.author_id === page.owner_id,
      };
    }),
  };
}

type ListValue = string | number;

/** The order of one list page. `before` and `after` bind around the values of the rows SELECT that `from` wraps. */
interface ListOrder {
  from: (rows: string) => string;
  before: ListValue[];
  after: ListValue[];
  where: string;
  order: string;
  /** List time of a grouped polls list. The next cursor keeps it. */
  at: number | null;
}

// Default polls order: active polls of the page owner, active polls of other people, then all other polls. Each group
// lists newest first. The cursor continues after (group, time, id), so each page moves forward and the list ends.
function groupedOrder(cursor: Cursor | null, ownerId: string): ListOrder {
  let at: number = Date.now();
  let after: ListValue[] = [];
  if (cursor) {
    if (cursor.group === undefined || cursor.at === undefined) throw new HttpError(400, "Invalid page cursor.");
    at = cursor.at;
    after = [cursor.group, cursor.group, cursor.time, cursor.id];
  }
  return {
    from: groupedPolls,
    before: [at, at, ownerId],
    after,
    where: cursor ? POLL_GROUP_AFTER : "",
    order: POLL_GROUP_ORDER,
    at,
  };
}

// Topics and the Top polls order keep their plain order: score for Top, then newest first.
function listOrder(query: z.infer<typeof entryQuerySchema>, cursor: Cursor | null, ownerId: string): ListOrder {
  if (query.kind === "polls" && query.sort === "newest") return groupedOrder(cursor, ownerId);
  const top: boolean = query.sort === "top";
  const after: ListValue[] = [];
  let where = "";
  if (cursor) {
    where = top ? "WHERE (score,created_at,id) < (?,?,?)" : "WHERE (created_at,id) < (?,?)";
    if (top) after.push(cursor.score);
    after.push(cursor.time, cursor.id);
  }
  return {
    from: (rows: string): string => `(${rows})`,
    before: [],
    after,
    where,
    order: `${top ? "score DESC," : ""}created_at DESC,id DESC`,
    at: null,
  };
}

// An entry's Ideas status. Ideas from before statuses existed have none: they count as new on the official
// page.
const IDEA_STATUS_SQL = `coalesce(e.status, CASE WHEN e.kind='topic'
  AND EXISTS(SELECT 1 FROM streamers o WHERE o.id=e.streamer_id AND o.is_official=1) THEN ? END)`;

export async function listEntries(
  env: AppEnv,
  streamer: Streamer,
  viewerId: string | null,
  input: EntryQuery,
): Promise<BoardSnapshot> {
  const query = parsed(entryQuerySchema, input);
  const statusScope: string = query.status ? `:${query.status}` : "";
  const scope = `${streamer.id}:${query.kind}${statusScope}`;
  const cursor = decodeCursor(query.cursor, scope, query.sort, query.query);
  const escapedQuery = query.query.replaceAll(/[\\%_]/gu, String.raw`\$&`);
  const order: ListOrder = listOrder(query, cursor, streamer.ownerId);
  const parameters: ListValue[] = [
    ...order.before,
    viewerId ?? "",
    viewerId ?? "",
    viewerId ?? "",
    streamer.id,
    `%${escapedQuery}%`,
    query.status ?? "",
    NEW_IDEA_STATUS,
    query.status ?? "",
    ...order.after,
  ];
  const rowsSql: string = String.raw`${entrySelect}
    WHERE e.streamer_id=? AND e.kind ${query.kind === "topics" ? "= 'topic'" : "!= 'topic'"}
      AND e.title LIKE ? ESCAPE '\' AND (?='' OR ${IDEA_STATUS_SQL}=?)`;
  const entriesQuery = env.DB.prepare(
    `SELECT * FROM ${order.from(rowsSql)} ${order.where} ORDER BY ${order.order} LIMIT ${PAGE_SIZE + 1}`,
  ).bind(...parameters);
  const results = await env.DB.batch([
    env.DB.prepare("SELECT revision FROM streamers WHERE id=?").bind(streamer.id),
    entriesQuery,
  ]);
  const revision = (results[0]?.results[0] as { revision: number } | undefined)?.revision;
  if (revision === undefined) throw new HttpError(404, "Streamer not found.");
  const rows = results[1].results as unknown as EntryRow[];
  const page = rows.slice(0, PAGE_SIZE);
  const last = page.at(-1);
  return {
    streamer,
    entries: page.map(entryValue),
    revision,
    serverNow: Date.now(),
    nextCursor:
      rows.length > PAGE_SIZE && last
        ? encodeCursor({
            scope,
            sort: query.sort,
            query: query.query,
            score: last.score,
            time: last.created_at,
            id: last.id,
            ...(order.at === null ? {} : { group: last.poll_group, at: order.at }),
          })
        : null,
  };
}

export async function applyMutation(
  env: AppEnv,
  streamerId: string,
  statement: D1PreparedStatement,
  errorStatus: number,
  errorMessage: string,
  allowNoChange = false,
  after: D1PreparedStatement[] = [],
): Promise<void> {
  const result = await env.DB.batch([
    statement,
    ...after,
    env.DB.prepare("UPDATE streamers SET revision=revision+1 WHERE id=?").bind(streamerId),
  ]);
  if (!allowNoChange && result[0].meta.changes === 0) throw new HttpError(errorStatus, errorMessage);
}

async function entryPermission(env: AppEnv, id: string, streamerId: string): Promise<PermissionRow> {
  const row = await env.DB.prepare(
    "SELECT e.id,e.streamer_id,e.author_id,e.kind,e.title,s.owner_id FROM entries e JOIN streamers s ON s.id=e.streamer_id WHERE e.id=? AND e.streamer_id=?",
  )
    .bind(id, streamerId)
    .first<PermissionRow>();
  if (!row) throw new HttpError(404, "Topic or poll not found.");
  return row;
}

// Admin removal requires a gate: callback runs `requireAdminSession` and batches an audit row; a CheckedRemoval
// means the caller already checked admin rights; absent means refuse.
export type AdminRemovalGate = StepUpGate | CheckedRemoval;

// The caller checked admin rights. Its audit row (written only when the removal changed a row) and its other
// statements go into the batch of the removal, so a failure leaves no removal without its audit or report state.
export interface CheckedRemoval {
  audit: AuditEntry | null;
  after: D1PreparedStatement[];
}

// Runs the admin step-up check and says how the request met the policy, for the audit row.
export type StepUpGate = () => Promise<{ stepUp: string }>;

// Removal audit data excludes actor and step-up state.
export type RemovalAudit = Omit<AuditEntry, "actorId" | "createdAt">;

// Authors/owners delete without step-up. Admin removals require the gate. Return admin-rights usage and an
// audit statement conditional on the preceding deletion.
export async function adminRemoval(
  env: AppEnv,
  viewerId: string,
  owners: { authorId: string; ownerId: string; denied: string },
  gate: AdminRemovalGate | undefined,
  audit: RemovalAudit,
): Promise<{ admin: boolean; audit: D1PreparedStatement | null; after: D1PreparedStatement[] }> {
  // A checked removal keeps its statements even when the admin also wrote the item or owns the page.
  if (typeof gate === "object") {
    if (!(await isAdmin(env, viewerId))) throw new HttpError(403, owners.denied);
    return {
      admin: true,
      audit: gate.audit ? auditStatement(env, gate.audit, { afterChange: true }) : null,
      after: gate.after,
    };
  }
  if (owners.authorId === viewerId || owners.ownerId === viewerId) return { admin: false, audit: null, after: [] };
  if (!gate || !(await isAdmin(env, viewerId))) throw new HttpError(403, owners.denied);
  const { stepUp } = await gate();
  const entry = { ...audit, actorId: viewerId, metadata: { ...audit.metadata, stepUp } };
  return { admin: true, audit: auditStatement(env, entry, { afterChange: true }), after: [] };
}

async function removeEntry(
  env: AppEnv,
  viewerId: string,
  permission: PermissionRow,
  gate: AdminRemovalGate | undefined,
): Promise<D1Result[]> {
  const removal = await adminRemoval(
    env,
    viewerId,
    {
      authorId: permission.author_id,
      ownerId: permission.owner_id,
      denied: "Only the author or streamer can remove this item.",
    },
    gate,
    {
      targetKind: "entry",
      targetId: permission.id,
      streamerId: permission.streamer_id,
      action: "entry_removed",
      metadata: { via: "page" },
    },
  );
  const admin = removal.admin;
  if (!admin && permission.owner_id !== viewerId) {
    // Ideas board: the author may delete their idea only while it is still under review.
    const idea = await env.DB.prepare(
      "SELECT s.is_official, e.status FROM entries e JOIN streamers s ON s.id=e.streamer_id WHERE e.id=?",
    )
      .bind(permission.id)
      .first<{ is_official: number; status: EntryStatus | null }>();
    if (idea?.is_official === 1 && idea.status !== null && idea.status !== NEW_IDEA_STATUS)
      throw new HttpError(403, "You can delete your idea only while it is under review.", "idea_not_under_review");
  }
  const audited = removal.audit ? [removal.audit] : [];
  const results = await env.DB.batch([
    env.DB.prepare(`DELETE FROM entries WHERE id=? AND streamer_id=?
    AND (?=1 OR author_id=? OR EXISTS(SELECT 1 FROM streamers s WHERE s.id=entries.streamer_id AND s.owner_id=?))`).bind(
      permission.id,
      permission.streamer_id,
      admin ? 1 : 0,
      viewerId,
      viewerId,
    ),
    ...audited,
    ...removal.after,
    env.DB.prepare("UPDATE streamers SET revision=revision+1 WHERE id=?").bind(permission.streamer_id),
  ]);
  if (results[0].meta.changes === 0) throw new HttpError(404, "Topic or poll not found.");
  return results.slice(1 + audited.length, 1 + audited.length + removal.after.length);
}

// Removes a topic or poll with the same rules as a delete action, without consuming the caller's quota. Returns
// the results of the statements in `CheckedRemoval.after`.
export async function deleteEntry(
  env: AppEnv,
  viewerId: string,
  streamerId: string,
  id: string,
  gate?: AdminRemovalGate,
): Promise<D1Result[]> {
  return removeEntry(env, viewerId, await entryPermission(env, id, streamerId), gate);
}

// The status of a new poll. A viewer poll follows the topic rule: the official page holds it under review. Other
// pages do not review topics or polls. Polls of the page owner have no status.
export async function newPollStatus(env: AppEnv, userId: string, streamerId: string): Promise<EntryStatus | null> {
  const page = await env.DB.prepare("SELECT is_official, owner_id FROM streamers WHERE id=?")
    .bind(streamerId)
    .first<{ is_official: number; owner_id: string }>();
  return page?.is_official === 1 && page.owner_id !== userId ? NEW_IDEA_STATUS : null;
}

async function newEntryStatus(
  env: AppEnv,
  userId: string,
  streamerId: string,
  action: Extract<EntryAction, { action: "create" }>,
): Promise<EntryStatus | null> {
  if (action.kind !== "topic") return newPollStatus(env, userId, streamerId);
  const page = await env.DB.prepare("SELECT is_official FROM streamers WHERE id=?")
    .bind(streamerId)
    .first<{ is_official: number }>();
  const official = page?.is_official === 1;
  const category = action.category ?? "";
  // Official pages use Ideas categories and start each new idea under review.
  if (official !== (IDEA_CATEGORIES as readonly string[]).includes(category))
    throw new HttpError(400, official ? "Pick a category for your idea." : "Pick a topic category.");
  if (official && category === "bug" && isUntouchedTemplate(action.body ?? ""))
    throw new HttpError(400, "Describe the bug: fill in what happened and how to reproduce it.", "bug_template_empty");
  return official ? NEW_IDEA_STATUS : null;
}

/** The JSON for `binary_labels`. Only a Yes/No poll with labels that differ from the stored options has it. */
function customBinaryLabels(action: Extract<EntryAction, { action: "create" }>): string | null {
  if (action.kind !== "binary" || action.options === undefined) return null;
  const custom: boolean = action.options.some(
    (label: string, index: number): boolean => label !== BINARY_OPTIONS[index],
  );
  return custom ? JSON.stringify(action.options) : null;
}

async function createEntry(
  env: AppEnv,
  userId: string,
  streamerId: string,
  action: Extract<EntryAction, { action: "create" }>,
): Promise<{ id: string }> {
  const id = crypto.randomUUID();
  const options = action.kind === "binary" ? BINARY_OPTIONS : (action.options ?? []);
  const now = Date.now();
  const status = await newEntryStatus(env, userId, streamerId, action);
  await applyMutation(
    env,
    streamerId,
    env.DB.prepare(`
    INSERT INTO entries (id,streamer_id,author_id,kind,title,body,category,options,binary_labels,created_at,ends_at,revealed,status)
    SELECT ?,s.id,?,?,?,?,?,?,?,?,?,0,? FROM streamers s WHERE s.id=?
      AND (SELECT count(*) FROM entries e WHERE e.streamer_id=s.id) < ?
  `).bind(
      id,
      userId,
      action.kind,
      action.title,
      action.kind === "topic" ? (action.body ?? "") : "",
      action.kind === "topic" ? (action.category ?? "") : "",
      JSON.stringify(action.kind === "topic" ? [] : options),
      customBinaryLabels(action),
      now,
      action.kind !== "topic" && action.duration > 0 ? now + action.duration * 1000 : null,
      status,
      streamerId,
      MAX_ENTRIES,
    ),
    403,
    "Each page can contain up to 1000 topics and polls.",
  );
  return { id };
}

export async function mutateEntry(
  env: AppEnv,
  viewerId: string,
  streamerId: string,
  input: unknown,
  stepUp?: StepUpGate,
): Promise<{ id: string }> {
  const action = parsed(entryActionSchema, input);
  await assertStreamerWritable(env, streamerId, viewerId, { moderation: action.action === "delete" });
  await consumeMutationQuota(env, viewerId);
  if (action.action === "create" || action.action === "comment") await consumeMutationQuota(env, viewerId, true);
  if (action.action === "create") return createEntry(env, viewerId, streamerId, action);
  const permission = await entryPermission(env, action.id, streamerId);
  switch (action.action) {
    case "vote": {
      // `voted_at` is the server time of each vote write, a new vote or a changed one (docs/stream-reports.md).
      await applyMutation(
        env,
        streamerId,
        env.DB.prepare(`
        INSERT INTO entry_votes (entry_id,user_id,choice,voted_at)
        SELECT id,?,?,? FROM entries WHERE id=? AND streamer_id=? AND kind!='topic' AND revealed=0
          AND NOT EXISTS(SELECT 1 FROM entry_mash m WHERE m.entry_id=entries.id AND m.phase!='setup')
          AND (ends_at IS NULL OR ends_at>CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER)) AND ?<json_array_length(options)
        ON CONFLICT(entry_id,user_id) DO UPDATE SET choice=excluded.choice,voted_at=excluded.voted_at
      `).bind(viewerId, action.choice, Date.now(), action.id, streamerId, action.choice),
        409,
        "Voting is closed or the option is not valid.",
      );
      break;
    }
    case "react": {
      const statement =
        action.value === 0
          ? env.DB.prepare(
              "DELETE FROM entry_reactions WHERE entry_id=? AND user_id=? AND EXISTS(SELECT 1 FROM entries WHERE id=? AND streamer_id=?)",
            ).bind(action.id, viewerId, action.id, streamerId)
          : env.DB.prepare(`INSERT INTO entry_reactions (entry_id,user_id,value)
          SELECT id,?,? FROM entries WHERE id=? AND streamer_id=?
          ON CONFLICT(entry_id,user_id) DO UPDATE SET value=excluded.value`).bind(
              viewerId,
              action.value,
              action.id,
              streamerId,
            );
      await applyMutation(env, streamerId, statement, 404, "Topic or poll not found.", action.value === 0);
      break;
    }
    case "reveal": {
      if (permission.owner_id !== viewerId) throw new HttpError(403, "Only the streamer can reveal poll results.");
      await applyMutation(
        env,
        streamerId,
        env.DB.prepare(`UPDATE entries SET revealed=1
        WHERE id=? AND streamer_id=? AND kind!='topic' AND EXISTS(SELECT 1 FROM streamers s WHERE s.id=entries.streamer_id AND s.owner_id=?)`).bind(
          action.id,
          streamerId,
          viewerId,
        ),
        404,
        "Poll not found.",
      );
      break;
    }
    case "delete": {
      await removeEntry(env, viewerId, permission, stepUp);
      break;
    }
    case "comment": {
      await validateMentions(env, streamerId, action.text, action.mentions);
      const id = crypto.randomUUID();
      const now = Date.now();
      await applyMutation(
        env,
        streamerId,
        env.DB.prepare(`INSERT INTO entry_comments (id,entry_id,author_id,text,created_at,parent_id)
        SELECT ?,id,?,?,?,? FROM entries WHERE id=? AND streamer_id=?
          AND (? IS NULL OR EXISTS(SELECT 1 FROM entry_comments p WHERE p.id=? AND p.entry_id=entries.id AND p.removed_at IS NULL))
          AND (SELECT count(*) FROM entry_comments c WHERE c.entry_id=entries.id) < ?
      `).bind(
          id,
          viewerId,
          action.text,
          now,
          action.parentId ?? null,
          action.id,
          streamerId,
          action.parentId ?? null,
          action.parentId ?? null,
          MAX_COMMENTS,
        ),
        400,
        "Reply target is invalid or the discussion has reached 10000 comments.",
        false,
        [...mentionStatements(env, id, action.mentions), ...notificationStatements(env, id, viewerId, now)],
      );
      return { id };
    }
  }
  return { id: action.id };
}

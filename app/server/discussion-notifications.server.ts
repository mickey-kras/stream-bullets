import type { AppEnv } from "../env";
import type {
  CommentMention,
  MentionCandidate,
  NotificationFilter,
  NotificationGroupKind,
  NotificationItem,
  NotificationKind,
  NotificationPreferences,
  NotificationSnapshot,
} from "../types";
import { isAdmin } from "./access.server";
import { publicAvatar } from "./data.server";
import { hiddenEntry, hidesAuthor } from "./hidden-sql";
import { HttpError } from "./http.server";
import { adminReviewPath, toolsPath } from "../lib/shell";
import { OFFICIAL_BOARD_ID } from "../lib/system";
import {
  closedPollStatements,
  commentGroupStatements,
  groupCount,
  INBOX_LIMIT,
  NOTIFICATION_RETENTION_MS,
  PAGE_SIZE,
  view,
  visiblePage,
} from "./notification-groups.server";
import {
  EMAIL_COLUMNS,
  emailPreferences,
  emailPreferencesStatement,
  emailTo,
  type EmailPreferenceRow,
} from "./notification-emails.server";
import { SWITCH_COLUMNS, switches, switchValues, type SwitchRow } from "./notification-switches";
import { exportPushSubscriptions, pushKey, type PushSubscriptionExport } from "./push.server";

export { NOTIFICATION_RETENTION_MS } from "./notification-groups.server";

interface CandidateRow {
  id: string;
  name: string;
  image: string | null;
  avatar_preset: number | null;
  handle: string | null;
}

const candidateSelect = `SELECT u.id,u.name,u.image,u.avatar_preset,
  (SELECT s.handle FROM streamers s WHERE s.owner_id=u.id AND s.status<>'suspended') AS handle
  FROM user u WHERE (u.id IN (SELECT owner_id FROM streamers WHERE id=?)
    OR u.id IN (SELECT c.author_id FROM entry_comments c JOIN entries e ON e.id=c.entry_id
      WHERE e.streamer_id=? AND c.removed_at IS NULL)
    OR u.id IN (SELECT owner_id FROM streamers WHERE status<>'suspended'))`;

export async function mentionCandidates(env: AppEnv, streamerId: string, query: string): Promise<MentionCandidate[]> {
  const { results } = await env.DB.prepare(`${candidateSelect}
    AND (instr(lower(u.name),lower(?))>0 OR u.id IN
      (SELECT owner_id FROM streamers WHERE status<>'suspended' AND instr(handle,lower(?))>0))
    ORDER BY lower(u.name),u.id LIMIT 10`)
    .bind(streamerId, streamerId, query, query)
    .all<CandidateRow>();
  return results.map(
    (row: CandidateRow): MentionCandidate => ({
      id: row.id,
      name: row.name,
      avatar: publicAvatar(row.id, row.image),
      avatarPreset: row.avatar_preset,
      handle: row.handle,
    }),
  );
}

export async function validateMentions(
  env: AppEnv,
  streamerId: string,
  text: string,
  mentions: CommentMention[],
  previousCommentId?: string,
): Promise<void> {
  const sorted = [...mentions].sort((a: CommentMention, b: CommentMention): number => a.start - b.start);
  const seen = new Set<string>();
  let end = 0;
  for (const mention of sorted) {
    if (seen.has(mention.userId) || mention.start < end || mention.end <= mention.start || mention.end > text.length)
      throw new HttpError(400, "Invalid mention selection.");
    seen.add(mention.userId);
    end = mention.end;
  }
  if ((await currentMentions(env, streamerId, text, mentions, previousCommentId)).length < mentions.length)
    throw new HttpError(400, "Mentioned account is unavailable. Select the account again.");
}

/**
 * The mentions that still name an available account by its current name, or by the label of the comment before the
 * edit `previousCommentId`. An approved held post keeps these and loses the others.
 */
export async function currentMentions(
  env: AppEnv,
  streamerId: string,
  text: string,
  mentions: CommentMention[],
  previousCommentId?: string,
): Promise<CommentMention[]> {
  if (mentions.length === 0) return [];
  const { results } = await env.DB.prepare(`${candidateSelect} AND u.id IN (SELECT value FROM json_each(?))`)
    .bind(streamerId, streamerId, JSON.stringify(mentions.map((mention: CommentMention): string => mention.userId)))
    .all<CandidateRow>();
  const users = new Map<string, string>(results.map((row: CandidateRow): [string, string] => [row.id, row.name]));
  const previous = previousCommentId
    ? await env.DB.prepare(`SELECT m.user_id,m.start,m.end,c.text
    FROM comment_mentions m JOIN entry_comments c ON c.id=m.comment_id WHERE c.id=? AND c.removed_at IS NULL`)
        .bind(previousCommentId)
        .all<{ user_id: string; start: number; end: number; text: string }>()
    : null;
  const previousLabels = new Map(
    previous?.results.map((row): [string, string] => [row.user_id, row.text.slice(row.start, row.end)]),
  );
  return mentions.filter((mention: CommentMention): boolean => {
    const name = users.get(mention.userId);
    const label = text.slice(mention.start, mention.end);
    return Boolean(name) && (label === `@${name}` || label === previousLabels.get(mention.userId));
  });
}

export function mentionStatements(env: AppEnv, id: string, mentions: CommentMention[]): D1PreparedStatement[] {
  return mentions.map(
    (mention: CommentMention): D1PreparedStatement =>
      env.DB.prepare(
        `INSERT INTO comment_mentions (comment_id,user_id,start,end)
      SELECT id,?,?,? FROM entry_comments WHERE id=? AND removed_at IS NULL`,
      ).bind(mention.userId, mention.start, mention.end, id),
  );
}

export function notificationStatements(env: AppEnv, id: string, actorId: string, now: number): D1PreparedStatement[] {
  const window = Math.floor(now / 3_600_000) * 3_600_000;
  const actorKey = `notify-actor:${actorId}`;
  return [
    env.DB.prepare(`INSERT INTO notifications (id,user_id,actor_id,comment_id,kind,created_at)
      SELECT lower(hex(randomblob(16))),recipients.user_id,?,c.id,recipients.kind,?
      FROM entry_comments c JOIN (
        SELECT p.author_id AS user_id,'reply' AS kind FROM entry_comments p JOIN entry_comments reply ON reply.parent_id=p.id
          LEFT JOIN notification_preferences prefs ON prefs.user_id=p.author_id
          WHERE reply.id=? AND p.removed_at IS NULL AND coalesce(prefs.replies,1)=1
        UNION ALL
        SELECT m.user_id,'mention' FROM comment_mentions m LEFT JOIN notification_preferences prefs ON prefs.user_id=m.user_id
          WHERE m.comment_id=? AND coalesce(prefs.mentions,1)=1
          AND NOT EXISTS(SELECT 1 FROM entry_comments reply JOIN entry_comments p ON p.id=reply.parent_id
            WHERE reply.id=m.comment_id AND p.author_id=m.user_id AND p.removed_at IS NULL AND coalesce(prefs.replies,1)=1)
      ) recipients
      WHERE c.id=? AND c.removed_at IS NULL AND recipients.user_id<>?
        AND coalesce((SELECT count FROM app_rate_limits WHERE key=? AND window_start=?),0)<95
        AND coalesce((SELECT count FROM app_rate_limits WHERE key='notify-recipient:'||json_array(?,recipients.user_id) AND window_start=?),0)<10
      ON CONFLICT(user_id,comment_id) DO NOTHING`).bind(
      actorId,
      now,
      id,
      id,
      id,
      actorId,
      actorKey,
      window,
      actorId,
      window,
    ),
    env.DB.prepare(`INSERT INTO app_rate_limits (key,count,window_start)
      SELECT ?,count(*),? FROM notifications WHERE comment_id=? HAVING count(*)>0
      ON CONFLICT(key) DO UPDATE SET count=CASE WHEN app_rate_limits.window_start=excluded.window_start
        THEN app_rate_limits.count+excluded.count ELSE excluded.count END,window_start=excluded.window_start`).bind(
      actorKey,
      window,
      id,
    ),
    env.DB.prepare(`INSERT INTO app_rate_limits (key,count,window_start)
      SELECT 'notify-recipient:'||json_array(?,user_id),1,? FROM notifications WHERE comment_id=?
      ON CONFLICT(key) DO UPDATE SET count=CASE WHEN app_rate_limits.window_start=excluded.window_start
        THEN app_rate_limits.count+1 ELSE 1 END,window_start=excluded.window_start`).bind(actorId, window, id),
    env.DB.prepare("DELETE FROM notifications WHERE created_at<?").bind(now - NOTIFICATION_RETENTION_MS),
    env.DB.prepare(`DELETE FROM notifications WHERE user_id IN
      (SELECT user_id FROM notifications WHERE comment_id=?) AND id NOT IN
      (SELECT keep.id FROM notifications keep WHERE keep.user_id=notifications.user_id
        ORDER BY keep.created_at DESC,keep.id DESC LIMIT ?)`).bind(id, INBOX_LIMIT),
    ...commentGroupStatements(env, id),
  ];
}

interface InboxRow {
  id: string;
  kind: NotificationKind;
  count: number;
  comment_id: string | null;
  entry_id: string | null;
  entry_kind: string | null;
  title: string | null;
  handle: string;
  actor: string | null;
  at: number;
  read: number;
}

const singles = `SELECT n.id,n.kind,1 AS count,n.comment_id,c.entry_id,e.kind AS entry_kind,e.title,s.handle,
    u.name AS actor,n.created_at AS at,n.read
  FROM notifications n JOIN entry_comments c ON c.id=n.comment_id
    JOIN entries e ON e.id=c.entry_id JOIN streamers s ON s.id=e.streamer_id JOIN user u ON u.id=n.actor_id
  WHERE n.user_id=? AND n.created_at>=? AND c.removed_at IS NULL AND ${visiblePage}
    AND NOT ${hidesAuthor("e.streamer_id", "c.author_id")}
    AND (e.author_id=n.user_id OR NOT ${hiddenEntry("e")})
    AND (n.kind='reply' OR EXISTS(SELECT 1 FROM comment_mentions m WHERE m.comment_id=c.id AND m.user_id=n.user_id))`;
const groups = (
  within?: string,
): string => `SELECT * FROM (SELECT g.id,g.kind,${groupCount(within)} AS count,NULL AS comment_id,g.entry_id,e.kind AS entry_kind,
    e.title,s.handle,NULL AS actor,g.last_at AS at,g.read
  FROM notification_groups g JOIN streamers s ON s.id=g.streamer_id LEFT JOIN entries e ON e.id=g.entry_id
  WHERE g.user_id=? AND g.last_at>=? AND ${visiblePage}) WHERE count>0`;
// One row for the held posts of each page the account reviews: the own page, and the official Ideas board for an
// administrator. Its ID is the page ID without dashes. It is unread while a held post is newer than the last one
// that the account read. Binds the account two times, then 1 for an administrator.
const held = `SELECT lower(replace(s.id,'-','')) AS id,'held' AS kind,count(*) AS count,NULL AS comment_id,
    NULL AS entry_id,NULL AS entry_kind,NULL AS title,s.handle,NULL AS actor,max(h.created_at) AS at,
    CASE WHEN max(h.created_at)<=coalesce((SELECT r.read_at FROM held_reads r WHERE r.user_id=? AND r.streamer_id=s.id),0)
      THEN 1 ELSE 0 END AS read
  FROM held_posts h JOIN streamers s ON s.id=h.streamer_id WHERE (s.owner_id=? OR (?=1 AND s.is_official=1))
  GROUP BY s.id`;
const inbox = `SELECT * FROM (${singles} UNION ALL ${groups()} UNION ALL ${held})`;

// The held posts row of the official Ideas board: administrators review it in the admin area.
const OFFICIAL_ROW_ID: string = OFFICIAL_BOARD_ID.replaceAll("-", "");

function notificationHref(row: InboxRow): string {
  const page = `/@${row.handle}`;
  switch (row.kind) {
    case "reply":
    case "mention":
      return `${page}?view=${view(row.entry_kind)}&entry=${row.entry_id}&comment=${row.comment_id}`;
    case "topic":
      return `${page}?view=topics`;
    case "poll":
      return `${page}?view=polls`;
    case "comment":
    case "poll_closed":
      return `${page}?view=${view(row.entry_kind)}&entry=${row.entry_id}`;
    case "held":
      return row.id === OFFICIAL_ROW_ID ? adminReviewPath : toolsPath("review");
  }
}

type Preferences = SwitchRow & Record<(typeof PUSH_COLUMNS)[number], number>;

const PUSH_COLUMNS = SWITCH_COLUMNS.map((column) => `push_${column}` as const);
const PREFERENCE_COLUMNS = [...SWITCH_COLUMNS, ...PUSH_COLUMNS].join(",");

// Without a stored row each in-app kind is on, and each push and email kind is off.
function preferencesFrom(
  row: Preferences | null | undefined,
  email: EmailPreferenceRow | null | undefined,
): NotificationPreferences {
  return {
    ...switches(SWITCH_COLUMNS.map((column): number => row?.[column] ?? 1)),
    push: switches(PUSH_COLUMNS.map((column): number => row?.[column] ?? 0)),
    ...emailPreferences(email),
  };
}

function notificationItem(row: InboxRow): NotificationItem {
  return {
    id: row.id,
    kind: row.kind,
    count: row.count,
    commentId: row.comment_id,
    entryId: row.entry_id,
    title: row.title,
    handle: row.handle,
    href: notificationHref(row),
    actor: row.actor,
    createdAt: row.at,
    read: row.read === 1,
  };
}

/**
 * The unread notifications of these kinds with an event from `from` to `until`, newest first. A group counts only its
 * events in that time. The rules of the inbox decide what is visible, without the rights of an administrator.
 */
export async function unreadSince(
  env: AppEnv,
  userId: string,
  { from, until }: { from: number; until: number },
  kinds: readonly NotificationKind[],
): Promise<NotificationItem[]> {
  const visible: (string | number)[] = [userId, from, userId, 0];
  const { results } =
    await env.DB.prepare(`SELECT * FROM (${singles} UNION ALL ${groups("gm.created_at BETWEEN ? AND ?")})
    WHERE read=0 AND kind IN (SELECT value FROM json_each(?)) AND (kind IN ('topic','poll','comment') OR at<=?)
    ORDER BY at DESC,id DESC`)
      .bind(...visible, from, until, from, until, ...visible, JSON.stringify(kinds), until)
      .all<InboxRow>();
  return results.map(notificationItem);
}

// The rows of each list filter: every row, the unread rows, or the single mention notifications.
const FILTERS: Readonly<Record<NotificationFilter, string | null>> = {
  all: null,
  unread: "read=0",
  mentions: "kind='mention'",
};

export async function listNotifications(
  env: AppEnv,
  viewerId: string,
  cursor: string | null = null,
  filter: NotificationFilter = "all",
): Promise<NotificationSnapshot> {
  const now = Date.now();
  const conditions: string[] = [];
  const position: (string | number)[] = [];
  const filterCondition = FILTERS[filter];
  if (filterCondition) conditions.push(filterCondition);
  if (cursor) {
    const match = /^(\d{1,15})\.([a-f0-9]{32})$/u.exec(cursor);
    if (!match) throw new HttpError(400, "Invalid notification cursor.");
    conditions.push("(at,id)<(?,?)");
    position.push(Number(match[1]), match[2]);
  }
  const after = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
  await env.DB.batch(closedPollStatements(env, viewerId, now));
  const admin = await isAdmin(env, viewerId);
  const cutoff = now - NOTIFICATION_RETENTION_MS;
  const visible: (string | number)[] = [viewerId, cutoff, viewerId, admin ? 1 : 0];
  // The singles, then the groups (their count binds the cutoff twice), then the held posts.
  const scope: (string | number)[] = [...visible, cutoff, cutoff, ...visible, viewerId, viewerId, admin ? 1 : 0];
  const [page, count, preferences, email, address] = await Promise.all([
    env.DB.prepare(`${inbox}${after} ORDER BY at DESC,id DESC LIMIT ${PAGE_SIZE + 1}`)
      .bind(...scope, ...position)
      .all<InboxRow>(),
    env.DB.prepare(`SELECT count(*) AS count FROM (${inbox}) WHERE read=0`)
      .bind(...scope)
      .first<{ count: number }>(),
    env.DB.prepare(`SELECT ${PREFERENCE_COLUMNS} FROM notification_preferences WHERE user_id=?`)
      .bind(viewerId)
      .first<Preferences>(),
    env.DB.prepare(`SELECT ${EMAIL_COLUMNS} FROM notification_emails WHERE user_id=?`)
      .bind(viewerId)
      .first<EmailPreferenceRow>(),
    emailTo(env, viewerId),
  ]);
  const rows = page.results.slice(0, PAGE_SIZE);
  const last = rows.at(-1);
  return {
    notifications: rows.map(notificationItem),
    nextCursor: page.results.length > PAGE_SIZE && last ? `${last.at}.${last.id}` : null,
    unreadCount: count?.count ?? 0,
    preferences: preferencesFrom(preferences, email),
    pushKey: pushKey(env),
    emailTo: address,
  };
}

export async function saveNotificationPreferences(
  env: AppEnv,
  viewerId: string,
  preferences: NotificationPreferences,
): Promise<void> {
  const now = Date.now();
  const off: NotificationGroupKind[] = (
    [
      ["topic", preferences.topics],
      ["poll", preferences.polls],
      ["comment", preferences.comments],
    ] as const
  ).flatMap(([kind, on]): NotificationGroupKind[] => (on ? [] : [kind]));
  // A switch that is off closes the open groups of its kind: a group never spans events the account did not get.
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO notification_preferences (user_id,${PREFERENCE_COLUMNS})
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET ${[...SWITCH_COLUMNS, ...PUSH_COLUMNS].map((column) => `${column}=excluded.${column}`).join(",")},
      polls_checked_at=CASE WHEN notification_preferences.poll_closed=0 AND excluded.poll_closed=1 THEN ?
        ELSE notification_preferences.polls_checked_at END`).bind(
      viewerId,
      ...switchValues(preferences),
      ...switchValues(preferences.push),
      // Polls that ended while the switch was off send no notification.
      now,
    ),
    emailPreferencesStatement(env, viewerId, preferences, now),
    env.DB.prepare(
      "UPDATE notification_groups SET closed=1 WHERE user_id=? AND closed=0 AND kind IN (SELECT value FROM json_each(?))",
    ).bind(viewerId, JSON.stringify(off)),
  ]);
}

// Marks each single notification and each group of the account read. A read group closes, as with markNotification.
export async function markAllNotifications(env: AppEnv, viewerId: string): Promise<void> {
  const admin: boolean = await isAdmin(env, viewerId);
  await env.DB.batch([
    env.DB.prepare("UPDATE notifications SET read=1 WHERE user_id=? AND read=0").bind(viewerId),
    env.DB.prepare("UPDATE notification_groups SET read=1,closed=1 WHERE user_id=? AND read=0").bind(viewerId),
    heldReadStatement(env, { viewerId, admin }, null, true),
  ]);
}

/**
 * Marks the held posts row of a page that the account reviews read (up to its newest held post) or unread. `id`: the
 * row ID, the page ID without dashes; null for each of these pages. Changes nothing without a held post.
 */
function heldReadStatement(
  env: AppEnv,
  reader: { viewerId: string; admin: boolean },
  id: string | null,
  read: boolean,
): D1PreparedStatement {
  return env.DB.prepare(`INSERT INTO held_reads (user_id,streamer_id,read_at)
    SELECT ?1,s.id,CASE WHEN ?3=1 THEN max(h.created_at) ELSE 0 END FROM held_posts h JOIN streamers s ON s.id=h.streamer_id
      WHERE (s.owner_id=?1 OR (?4=1 AND s.is_official=1)) AND (?2 IS NULL OR lower(replace(s.id,'-',''))=?2)
      GROUP BY s.id
    ON CONFLICT(user_id,streamer_id) DO UPDATE SET read_at=excluded.read_at`).bind(
    reader.viewerId,
    id,
    read ? 1 : 0,
    reader.admin ? 1 : 0,
  );
}

export async function markNotification(env: AppEnv, viewerId: string, id: string, read: boolean): Promise<void> {
  const single = await env.DB.prepare("UPDATE notifications SET read=? WHERE id=? AND user_id=?")
    .bind(read ? 1 : 0, id, viewerId)
    .run();
  if (single.meta.changes) return;
  const admin: boolean = await isAdmin(env, viewerId);
  if ((await heldReadStatement(env, { viewerId, admin }, id, read).run()).meta.changes) return;
  // Reading a group closes it, so the next event opens a new group. A closed group marked unread gets no new events.
  const group = await env.DB.prepare(
    `UPDATE notification_groups SET read=?1,closed=max(closed,?1) WHERE id=?2 AND user_id=?3`,
  )
    .bind(read ? 1 : 0, id, viewerId)
    .run();
  if (!group.meta.changes) throw new HttpError(404, "Notification not found.");
}

// The account's notification settings and its own inbox for the account export: which comment, page or entry, when,
// and whether it was read. The text and the author of the content are other people's data.
export interface NotificationExport {
  preferences: NotificationPreferences;
  pushSubscriptions: PushSubscriptionExport[];
  items: { id: string; kind: "reply" | "mention"; commentId: string; createdAt: string; read: boolean }[];
  groups: {
    id: string;
    kind: NotificationGroupKind;
    streamerId: string;
    entryId: string | null;
    firstAt: string;
    lastAt: string;
    read: boolean;
  }[];
}

export async function exportNotifications(env: AppEnv, userId: string): Promise<NotificationExport> {
  const [preferences, email, items, groups] = await env.DB.batch([
    env.DB.prepare(`SELECT ${PREFERENCE_COLUMNS} FROM notification_preferences WHERE user_id=?`).bind(userId),
    env.DB.prepare(`SELECT ${EMAIL_COLUMNS} FROM notification_emails WHERE user_id=?`).bind(userId),
    env.DB.prepare(
      "SELECT id,kind,comment_id,created_at,read FROM notifications WHERE user_id=? ORDER BY created_at,id",
    ).bind(userId),
    env.DB.prepare(
      "SELECT id,kind,streamer_id,entry_id,first_at,last_at,read FROM notification_groups WHERE user_id=? ORDER BY last_at,id",
    ).bind(userId),
  ]);
  return {
    preferences: preferencesFrom(
      preferences.results[0] as Preferences | undefined,
      email.results[0] as EmailPreferenceRow | undefined,
    ),
    pushSubscriptions: await exportPushSubscriptions(env, userId),
    items: (
      items.results as { id: string; kind: "reply" | "mention"; comment_id: string; created_at: number; read: number }[]
    ).map((row) => ({
      id: row.id,
      kind: row.kind,
      commentId: row.comment_id,
      createdAt: new Date(row.created_at).toISOString(),
      read: row.read === 1,
    })),
    groups: (
      groups.results as {
        id: string;
        kind: NotificationGroupKind;
        streamer_id: string;
        entry_id: string | null;
        first_at: number;
        last_at: number;
        read: number;
      }[]
    ).map((row) => ({
      id: row.id,
      kind: row.kind,
      streamerId: row.streamer_id,
      entryId: row.entry_id,
      firstAt: new Date(row.first_at).toISOString(),
      lastAt: new Date(row.last_at).toISOString(),
      read: row.read === 1,
    })),
  };
}

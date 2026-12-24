import type { AppEnv } from "../env";
import type { NotificationGroupItem, NotificationGroupKind } from "../types";
import { isAdmin } from "./access.server";
import { hidesAuthor } from "./hidden-sql";
import { HttpError } from "./http.server";

export const NOTIFICATION_RETENTION_MS = 90 * 86_400_000;
// Each account keeps up to 200 single notifications and up to 200 groups.
export const INBOX_LIMIT = 200;
export const PAGE_SIZE = 50;

// A page of a group or a notification is visible to everyone while it is not suspended, else to its owner and admins.
export const visiblePage = "(s.status<>'suspended' OR s.owner_id=? OR ?=1)";

export function view(entryKind: string | null): string {
  return entryKind === "topic" ? "topics" : "polls";
}

// The events of group `g` that still exist and that the page does not hide, as the group recorded them when they
// arrived. `within` limits the time of an event. By default it binds the retention cutoff: older events leave the group.
const RETAINED = "gm.created_at>=?";
const entriesWithin = (
  within: string,
): string => `ge.id IN (SELECT gm.entry_id FROM notification_group_entries gm WHERE gm.group_id=g.id
  AND ${within}) AND NOT ${hidesAuthor("g.streamer_id", "ge.author_id")}`;
const commentsWithin = (
  within: string,
): string => `gc.id IN (SELECT gm.comment_id FROM notification_group_comments gm WHERE gm.group_id=g.id
  AND ${within}) AND gc.removed_at IS NULL
  AND NOT ${hidesAuthor("g.streamer_id", "gc.author_id")}`;
const groupEntries = entriesWithin(RETAINED);
const groupComments = commentsWithin(RETAINED);
/** The events of group `g`. Has the binds of `within` twice. */
export const groupCount = (within = RETAINED): string => `CASE g.kind
  WHEN 'comment' THEN (SELECT count(*) FROM entry_comments gc WHERE ${commentsWithin(within)})
  WHEN 'poll_closed' THEN 1
  ELSE (SELECT count(*) FROM entries ge WHERE ${entriesWithin(within)}) END`;

// Adds the event to the open group of its kind and target, or opens a group.
const openGroup = `ON CONFLICT(user_id,kind,target_id) WHERE closed=0 DO UPDATE
  SET last_at=max(last_at,excluded.last_at),first_at=min(first_at,excluded.first_at)`;

function pruneGroups(env: AppEnv, recipient: string, id: string): D1PreparedStatement {
  return env.DB.prepare(`DELETE FROM notification_groups WHERE user_id=(${recipient}) AND id NOT IN
    (SELECT keep.id FROM notification_groups keep WHERE keep.user_id=notification_groups.user_id
      ORDER BY keep.last_at DESC,keep.id DESC LIMIT ?)`).bind(id, INBOX_LIMIT);
}

/** A new topic or poll of another account opens or adds to the group of the page owner. */
export function entryGroupStatements(env: AppEnv, entryId: string): D1PreparedStatement[] {
  const kind = "CASE e.kind WHEN 'topic' THEN 'topic' ELSE 'poll' END";
  const grouped = (join = ""): string => `FROM entries e JOIN streamers s ON s.id=e.streamer_id ${join}
    LEFT JOIN notification_preferences p ON p.user_id=s.owner_id
    WHERE e.id=? AND e.author_id<>s.owner_id
      AND CASE e.kind WHEN 'topic' THEN coalesce(p.topics,1) ELSE coalesce(p.polls,1) END=1`;
  const groupJoin = `JOIN notification_groups g ON g.user_id=s.owner_id AND g.kind=${kind} AND g.target_id=s.id AND g.closed=0`;
  return [
    env.DB.prepare(`INSERT INTO notification_groups (id,user_id,kind,streamer_id,target_id,opener_id,first_at,last_at)
      SELECT lower(hex(randomblob(16))),s.owner_id,${kind},s.id,s.id,e.id,e.created_at,e.created_at
      ${grouped()} ${openGroup}`).bind(entryId),
    env.DB.prepare(`INSERT INTO notification_group_entries (group_id,entry_id,created_at)
      SELECT g.id,e.id,e.created_at ${grouped(groupJoin)}`).bind(entryId),
    pruneGroups(env, "SELECT s.owner_id FROM entries e JOIN streamers s ON s.id=e.streamer_id WHERE e.id=?", entryId),
  ];
}

/** A new comment of another account opens or adds to the group of the entry author. Run after its single notifications. */
export function commentGroupStatements(env: AppEnv, commentId: string): D1PreparedStatement[] {
  // A comment that sent the entry author a reply or a mention notification is in that notification, not in the group.
  const grouped = (join = ""): string => `FROM entry_comments c JOIN entries e ON e.id=c.entry_id ${join}
    LEFT JOIN notification_preferences p ON p.user_id=e.author_id
    WHERE c.id=? AND c.removed_at IS NULL AND c.author_id<>e.author_id AND coalesce(p.comments,1)=1
      AND NOT EXISTS(SELECT 1 FROM notifications n WHERE n.comment_id=c.id AND n.user_id=e.author_id)`;
  const groupJoin = `JOIN notification_groups g ON g.user_id=e.author_id AND g.kind='comment' AND g.target_id=e.id AND g.closed=0`;
  return [
    env.DB.prepare(`INSERT INTO notification_groups
      (id,user_id,kind,streamer_id,target_id,entry_id,opener_id,first_at,last_at)
      SELECT lower(hex(randomblob(16))),e.author_id,'comment',e.streamer_id,e.id,e.id,c.id,c.created_at,c.created_at
      ${grouped()} ${openGroup}`).bind(commentId),
    env.DB.prepare(`INSERT INTO notification_group_comments (group_id,comment_id,created_at)
      SELECT g.id,c.id,c.created_at ${grouped(groupJoin)}`).bind(commentId),
    pruneGroups(
      env,
      "SELECT e.author_id FROM entry_comments c JOIN entries e ON e.id=c.entry_id WHERE c.id=?",
      commentId,
    ),
  ];
}

// A poll has no event when its time ends. The list of its author adds a group for each poll that ended since the last
// check. The first check only records the time, so the account gets no notifications for polls from before it.
// A Mash Battle keeps its end in `entry_mash`.
const endsAt = "coalesce(e.ends_at,(SELECT m.ends_at FROM entry_mash m WHERE m.entry_id=e.id))";
/** A poll `e` of the account of preferences `p` that ended after the last check. Binds the time now. */
export const endedPoll = `e.author_id=p.user_id AND e.kind<>'topic' AND ${endsAt}>p.polls_checked_at AND ${endsAt}<=?`;

export function closedPollStatements(env: AppEnv, userId: string, now: number): D1PreparedStatement[] {
  return [
    env.DB.prepare(`INSERT INTO notification_groups (id,user_id,kind,streamer_id,target_id,entry_id,first_at,last_at)
      SELECT lower(hex(randomblob(16))),e.author_id,'poll_closed',e.streamer_id,e.id,e.id,${endsAt},${endsAt}
      FROM notification_preferences p JOIN entries e ON ${endedPoll}
      WHERE p.user_id=? AND p.poll_closed=1 ON CONFLICT DO NOTHING`).bind(now, userId),
    env.DB.prepare(`UPDATE notification_preferences AS p SET polls_checked_at=? WHERE p.user_id=?
      AND EXISTS(SELECT 1 FROM entries e WHERE ${endedPoll})`).bind(now, userId, now),
    env.DB.prepare(`INSERT INTO notification_preferences (user_id,polls_checked_at) VALUES (?,?)
      ON CONFLICT(user_id) DO UPDATE SET polls_checked_at=excluded.polls_checked_at
      WHERE notification_preferences.polls_checked_at IS NULL`).bind(userId, now),
    pruneGroups(env, "SELECT ?", userId),
  ];
}

interface GroupRow {
  kind: NotificationGroupKind;
  handle: string;
  entry_kind: string | null;
}

/** The newest events of a group of the viewer, at most 50. A closed poll has no list: its row opens the poll. */
export async function listGroupItems(env: AppEnv, viewerId: string, id: string): Promise<NotificationGroupItem[]> {
  const admin = await isAdmin(env, viewerId);
  const cutoff = Date.now() - NOTIFICATION_RETENTION_MS;
  const group = await env.DB.prepare(`SELECT g.kind,s.handle,e.kind AS entry_kind
    FROM notification_groups g JOIN streamers s ON s.id=g.streamer_id LEFT JOIN entries e ON e.id=g.entry_id
    WHERE g.id=? AND g.user_id=? AND g.last_at>=? AND ${visiblePage}`)
    .bind(id, viewerId, cutoff, viewerId, admin ? 1 : 0)
    .first<GroupRow>();
  if (!group) throw new HttpError(404, "Notification not found.");
  const page = `/@${group.handle}`;
  if (group.kind === "comment") {
    const { results } = await env.DB.prepare(`SELECT gc.id,gc.entry_id,u.name AS actor,gc.created_at
      FROM notification_groups g JOIN entry_comments gc ON ${groupComments} JOIN user u ON u.id=gc.author_id
      WHERE g.id=? ORDER BY gc.created_at DESC,gc.id DESC LIMIT ${PAGE_SIZE}`)
      .bind(cutoff, id)
      .all<{ id: string; entry_id: string; actor: string; created_at: number }>();
    return results.map(
      (row): NotificationGroupItem => ({
        id: row.id,
        title: null,
        actor: row.actor,
        href: `${page}?view=${view(group.entry_kind)}&entry=${row.entry_id}&comment=${row.id}`,
        createdAt: row.created_at,
      }),
    );
  }
  if (group.kind === "poll_closed") return [];
  const { results } = await env.DB.prepare(`SELECT ge.id,ge.kind,ge.title,u.name AS actor,ge.created_at
    FROM notification_groups g JOIN entries ge ON ${groupEntries} JOIN user u ON u.id=ge.author_id
    WHERE g.id=? ORDER BY ge.created_at DESC,ge.id DESC LIMIT ${PAGE_SIZE}`)
    .bind(cutoff, id)
    .all<{ id: string; kind: string; title: string; actor: string; created_at: number }>();
  return results.map(
    (row): NotificationGroupItem => ({
      id: row.id,
      title: row.title,
      actor: row.actor,
      href: `${page}?view=${view(row.kind)}&entry=${row.id}`,
      createdAt: row.created_at,
    }),
  );
}

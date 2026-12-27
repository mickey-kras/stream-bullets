import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AppEnv } from "../app/env";
import type { CommentMention, NotificationItem, NotificationPreferences } from "../app/types";
import { getCommentThread, listComments, mutateComment } from "../app/server/comments.server";
import { mutateEntry } from "../app/server/data.server";
import { createMash } from "../app/server/mash.server";
import {
  listNotifications, markAllNotifications, markNotification, mentionCandidates, notificationStatements,
  saveNotificationPreferences,
} from "../app/server/discussion-notifications.server";
import { cleanExpiredData } from "../app/server/cleanup.server";
import { entryGroupStatements, listGroupItems } from "../app/server/notification-groups.server";
import { commentActionSchema, entryActionSchema } from "../app/server/validation";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

let database: TestDatabase;
let env: AppEnv;
let entryId: string;
let otherEntryId: string;

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
  env = { DB: database.db } as AppEnv;
});
afterAll(async (): Promise<void> => database.dispose());
beforeEach(async (): Promise<void> => {
  entryId = crypto.randomUUID();
  otherEntryId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare("DELETE FROM app_rate_limits"),
    ...["host", "fan", "other", "private", "remote"].map((id: string): D1PreparedStatement => env.DB.prepare(
      "INSERT INTO user (id,name,email,created_at,updated_at) VALUES (?,?,?,?,?)",
    ).bind(id, id, `${id}@secret.test`, 1, 1)),
    env.DB.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host','Host'),('remote-page','remote','remote','Remote')"),
    env.DB.prepare(`INSERT INTO entries (id,streamer_id,author_id,kind,title,created_at)
      VALUES (?,'page','host','topic','Topic',1),(?,'remote-page','remote','topic','Remote',1)`)
      .bind(entryId, otherEntryId),
  ]);
});

async function seedComment(authorId = "fan", entry = entryId, parentId: string | null = null): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO entry_comments (id,entry_id,author_id,text,created_at,parent_id) VALUES (?,?,?,?,?,?)")
    .bind(id, entry, authorId, "Original", Date.now(), parentId).run();
  return id;
}

async function post(authorId: string, text: string, parentId: string | null = null, mentions: CommentMention[] = []): Promise<string> {
  const result = await mutateEntry(env, authorId, "page", { action: "comment", id: entryId, text, parentId, mentions });
  return result.id;
}

// The reply and mention switches; the other kinds stay on.
function switches(replies: boolean, mentions: boolean): NotificationPreferences {
  const kinds = { replies, mentions, topics: true, polls: true, comments: true, pollClosed: true };
  return { ...kinds, push: kinds, email: kinds, emailDaily: false };
}

async function notificationCount(): Promise<number> {
  const result = await env.DB.prepare("SELECT count(*) AS count FROM notifications").first<{ count: number }>();
  return result?.count ?? 0;
}

describe("comment editing and mentions", (): void => {
  it("edits own nested replies without changing parent or creation time and records the marker", async (): Promise<void> => {
    const root = await seedComment("host");
    const child = await seedComment("fan", entryId, root);
    const before = await getCommentThread(env, child, "fan");
    await mutateComment(env, "fan", { action: "edit", id: child, text: "Updated" });
    const after = await getCommentThread(env, child, "fan");
    expect(after.comment).toMatchObject({ text: "Updated", parentId: root, createdAt: before.comment.createdAt });
    expect(after.comment.editedAt).toBeGreaterThan(0);
    expect(after.thread.replies.map((comment) => comment.id)).toContain(child);
    await expect(mutateComment(env, "host", { action: "edit", id: child, text: "Hijacked" })).rejects.toMatchObject({ status: 403 });
    await expect(mutateComment(env, "other", { action: "edit", id: child, text: "Hijacked" })).rejects.toMatchObject({ status: 403 });
  });

  it("only discovers public profiles and participants in this community, without private fields", async (): Promise<void> => {
    await seedComment("other");
    await seedComment("private", otherEntryId);
    const users = await mentionCandidates(env, "page", "e");
    expect(users.map((user) => user.id)).toContain("other");
    expect(users.map((user) => user.id)).not.toContain("private");
    expect(users.map((user) => user.id)).toContain("remote");
    expect(JSON.stringify(users)).not.toContain("email");
    expect(JSON.stringify(users)).not.toContain("secret.test");
    await expect(post("fan", "@private", null, [{ userId: "private", start: 0, end: 8 }])).rejects.toMatchObject({ status: 400 });
  });

  it("validates selected identities, ranges, overlaps and duplicate users without parsing display names", async (): Promise<void> => {
    const id = await post("fan", "  @host hello", null, [{ userId: "host", start: 2, end: 7 }]);
    expect((await getCommentThread(env, id, "fan")).comment).toMatchObject({ text: "  @host hello", mentions: [{ userId: "host", start: 2, end: 7 }] });
    await expect(post("fan", "@host", null, [{ userId: "remote", start: 0, end: 5 }])).rejects.toMatchObject({ status: 400 });
    await expect(post("fan", "@host", null, [{ userId: "host", start: 0, end: 200 }])).rejects.toMatchObject({ status: 400 });
    await expect(post("fan", "@host @host", null, [{ userId: "host", start: 0, end: 5 }, { userId: "host", start: 6, end: 11 }])).rejects.toMatchObject({ status: 400 });
    expect(commentActionSchema.safeParse({ action: "edit", id, text: "\u0000" }).success).toBe(false);
    expect(entryActionSchema.safeParse({ action: "comment", id, text: " ", mentions: [] }).success).toBe(false);
    expect(entryActionSchema.safeParse({ action: "comment", id, text: "x", mentions: Array.from({ length: 6 }, () => ({ userId: "host", start: 0, end: 1 })) }).success).toBe(false);
  });

  it("preserves stable selected mentions on unrelated edits after account renaming", async (): Promise<void> => {
    const id = await post("fan", "@host hi", null, [{ userId: "host", start: 0, end: 5 }]);
    await env.DB.prepare("UPDATE user SET name='Renamed' WHERE id='host'").run();
    await mutateComment(env, "fan", { action: "edit", id, text: "Hello @host again", mentions: [{ userId: "host", start: 6, end: 11 }] });
    expect((await getCommentThread(env, id, "fan")).comment.mentions).toEqual([{ userId: "host", start: 6, end: 11 }]);
    expect((await listNotifications(env, "host")).notifications).toHaveLength(1);
    await expect(post("fan", "@host new", null, [{ userId: "host", start: 0, end: 5 }])).rejects.toMatchObject({ status: 400 });
    await expect(mutateComment(env, "fan", { action: "edit", id, text: "@Wrong", mentions: [{ userId: "host", start: 0, end: 6 }] })).rejects.toMatchObject({ status: 400 });
  });

  it("cannot edit removed comments or reply across communities or to removed parents", async (): Promise<void> => {
    const root = await seedComment("host");
    const reply = await seedComment("fan", entryId, root);
    await mutateComment(env, "host", { action: "delete", id: root });
    await expect(mutateComment(env, "host", { action: "edit", id: root, text: "Restored" })).rejects.toMatchObject({ status: 404 });
    await expect(post("fan", "Reply", root)).rejects.toMatchObject({ status: 400 });
    const remote = await seedComment("private", otherEntryId);
    await expect(post("fan", "Reply", remote)).rejects.toMatchObject({ status: 400 });
    expect((await getCommentThread(env, reply, "fan")).rootId).toBe(root);
  });
});

describe("persistent discussion notifications", (): void => {
  it("delivers one reply when the parent author is also mentioned and preserves read state", async (): Promise<void> => {
    const parent = await seedComment("host");
    const child = await post("fan", "@host reply", parent, [{ userId: "host", start: 0, end: 5 }]);
    const snapshot = await listNotifications(env, "host");
    expect(snapshot.unreadCount).toBe(1);
    expect(snapshot.notifications).toHaveLength(1);
    expect(snapshot.notifications[0]).toMatchObject({ kind: "reply", commentId: child, read: false });
    expect(snapshot.notifications[0].href).toBe(`/@host?view=topics&entry=${entryId}&comment=${child}`);
    await env.DB.batch(notificationStatements(env, child, "fan", Date.now()));
    expect(await notificationCount()).toBe(1);
    const id = snapshot.notifications[0].id;
    await expect(markNotification(env, "fan", id, true)).rejects.toMatchObject({ status: 404 });
    await markNotification(env, "host", id, true);
    expect((await listNotifications(env, "host")).unreadCount).toBe(0);
    expect((await listNotifications(env, "host")).notifications[0].read).toBe(true);
    await markNotification(env, "host", id, false);
    expect((await listNotifications(env, "host")).unreadCount).toBe(1);
  });

  it("delivers an explicit parent mention when reply delivery is disabled", async (): Promise<void> => {
    const parent = await seedComment("host");
    await saveNotificationPreferences(env, "host", switches(false, true));
    const id = await post("fan", "@host reply", parent, [{ userId: "host", start: 0, end: 5 }]);
    const inbox = await listNotifications(env, "host");
    expect(inbox.notifications).toHaveLength(1);
    expect(inbox.notifications[0]).toMatchObject({ kind: "mention", commentId: id });
    await saveNotificationPreferences(env, "host", switches(true, false));
    const second = await post("fan", "@host reply", parent, [{ userId: "host", start: 0, end: 5 }]);
    const next = await listNotifications(env, "host");
    expect(next.notifications.find((item) => item.commentId === second)?.kind).toBe("reply");
  });

  it("suppresses self delivery and honors persistent preferences for new events", async (): Promise<void> => {
    const parent = await seedComment("host");
    await post("host", "Self reply", parent);
    expect(await notificationCount()).toBe(0);
    await saveNotificationPreferences(env, "host", switches(false, false));
    await post("fan", "@host reply", parent, [{ userId: "host", start: 0, end: 5 }]);
    expect(await notificationCount()).toBe(0);
    expect((await listNotifications(env, "host")).preferences).toEqual(switches(false, false));
    await saveNotificationPreferences(env, "host", switches(true, true));
    await post("fan", "@host hello", null, [{ userId: "host", start: 0, end: 5 }]);
    expect((await listNotifications(env, "host")).notifications[0].kind).toBe("mention");
  });

  it("does not notify on edits and retracts removed mentions and deleted comments", async (): Promise<void> => {
    const id = await post("fan", "@host hi", null, [{ userId: "host", start: 0, end: 5 }]);
    await mutateComment(env, "fan", { action: "edit", id, text: "Removed mention" });
    expect(await notificationCount()).toBe(0);
    await mutateComment(env, "fan", { action: "edit", id, text: "@host new", mentions: [{ userId: "host", start: 0, end: 5 }] });
    expect(await notificationCount()).toBe(0);
    const parent = await seedComment("host");
    const child = await post("fan", "Reply", parent);
    expect(await notificationCount()).toBe(1);
    await mutateComment(env, "fan", { action: "delete", id: child });
    expect(await notificationCount()).toBe(0);
  });

  it("hides suspended content from notifications and exact links while preserving owner access", async (): Promise<void> => {
    const parent = await seedComment("fan");
    const id = await post("other", "Reply", parent);
    expect((await listNotifications(env, "fan")).notifications).toHaveLength(1);
    await env.DB.prepare("UPDATE streamers SET status='suspended' WHERE id='page'").run();
    expect((await listNotifications(env, "fan")).notifications).toEqual([]);
    expect((await listNotifications(env, "fan")).unreadCount).toBe(0);
    await expect(getCommentThread(env, id, "fan")).rejects.toMatchObject({ status: 404 });
    expect((await getCommentThread(env, id, "host")).comment.id).toBe(id);
    await expect(mutateComment(env, "other", { action: "edit", id, text: "Hidden edit" })).rejects.toMatchObject({ status: 404 });
  });

  it("limits per-sender notification spam and removes expired records", async (): Promise<void> => {
    const now = Date.now();
    const ids = Array.from({ length: 12 }, (): string => crypto.randomUUID());
    for (const id of ids) {
      await env.DB.prepare("INSERT INTO entry_comments (id,entry_id,author_id,text,created_at,parent_id) VALUES (?,?,?,'Reply',?,?)")
        .bind(id, entryId, "fan", now, await seedComment("host")).run();
      await env.DB.batch(notificationStatements(env, id, "fan", now));
    }
    expect(await notificationCount()).toBe(10);
    // The comments over the limit go to the one comment group of the topic author.
    expect((await listNotifications(env, "host")).notifications.filter((item) => item.kind === "comment")).toMatchObject([
      { count: 2 },
    ]);
    await env.DB.batch([
      env.DB.prepare("UPDATE notifications SET created_at=?").bind(now - 91 * 86_400_000),
      env.DB.prepare("UPDATE notification_groups SET first_at=?,last_at=?").bind(now - 91 * 86_400_000, now - 91 * 86_400_000),
    ]);
    expect((await listNotifications(env, "host")).notifications).toEqual([]);
    await env.DB.batch(notificationStatements(env, ids[11], "fan", now + 3_600_000));
    expect(await notificationCount()).toBe(1);
  });

  it("does not reset sender bounds when comments are deleted", async (): Promise<void> => {
    const now = Date.now();
    const parent = await seedComment("host");
    for (let index = 0; index < 12; index += 1) {
      const id = await seedComment("fan", entryId, parent);
      await env.DB.batch(notificationStatements(env, id, "fan", now));
      await env.DB.prepare("DELETE FROM entry_comments WHERE id=?").bind(id).run();
    }
    const counter = await env.DB.prepare("SELECT count FROM app_rate_limits WHERE key=?")
      .bind('notify-recipient:["fan","host"]').first<{ count: number }>();
    expect(counter?.count).toBe(10);
    const id = await seedComment("fan", entryId, parent);
    await env.DB.batch(notificationStatements(env, id, "fan", now));
    expect(await notificationCount()).toBe(0);
  });

  it("bounds recipient retention and pages with stable cursors", async (): Promise<void> => {
    const parent = await seedComment("host");
    const child = await seedComment("fan", entryId, parent);
    const now = Date.now();
    const statements: D1PreparedStatement[] = [];
    for (let index = 0; index < 205; index += 1) {
      const id = crypto.randomUUID();
      statements.push(env.DB.prepare("INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES (?,?,?,'Reply',?)")
        .bind(id, entryId, "fan", now - index));
      statements.push(env.DB.prepare("INSERT INTO notifications (id,user_id,actor_id,comment_id,kind,created_at) VALUES (?,'host','fan',?,'reply',?)")
        .bind(crypto.randomUUID().replaceAll("-", ""), id, now - index));
    }
    await env.DB.batch(statements);
    await env.DB.prepare("UPDATE notifications SET created_at=created_at-3600001").run();
    await env.DB.batch(notificationStatements(env, child, "fan", now));
    expect(await notificationCount()).toBe(200);
    const first = await listNotifications(env, "host");
    const second = await listNotifications(env, "host", first.nextCursor);
    expect(first.notifications).toHaveLength(50);
    expect(second.notifications).toHaveLength(50);
    expect(new Set([...first.notifications, ...second.notifications].map((item) => item.id)).size).toBe(100);
    await expect(listNotifications(env, "host", "bad")).rejects.toMatchObject({ status: 400 });
    expect((await listComments(env, entryId, "host", { sort: "newest", cursor: null, view: "flat" })).comments).toHaveLength(100);
  });
});

describe("grouped notifications", (): void => {
  const topic = (author: string, title: string): Promise<{ id: string }> =>
    mutateEntry(env, author, "page", { action: "create", kind: "topic", title, body: "Body", category: "Gaming" });
  const poll = async (author: string, title: string): Promise<string> => {
    const id = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at) VALUES (?,'page',?,'binary',?,'[\"Yes\",\"No\"]',?)")
        .bind(id, author, title, Date.now()),
      ...entryGroupStatements(env, id),
    ]);
    return id;
  };
  const inbox = async (user = "host"): Promise<string[]> =>
    (await listNotifications(env, user)).notifications.map(
      (item: NotificationItem): string => `${item.kind} ${item.count} ${item.read ? "read" : "unread"}`,
    );
  const group = async (kind: string, user = "host"): Promise<NotificationItem> => {
    const item = (await listNotifications(env, user)).notifications.find((value) => value.kind === kind);
    if (!item) throw new Error(`No ${kind} group`);
    return item;
  };

  it("gives the page owner one row for new topics and one for new polls of other accounts", async (): Promise<void> => {
    await topic("fan", "First");
    await topic("other", "Second");
    await topic("fan", "Third");
    await topic("host", "Own");
    await poll("fan", "Poll A");
    await poll("other", "Poll B");
    await poll("host", "Own poll");
    expect(await inbox()).toEqual(["poll 2 unread", "topic 3 unread"]);
    const snapshot = await listNotifications(env, "host");
    expect(snapshot.unreadCount).toBe(2);
    expect(snapshot.notifications.map((item) => item.href)).toEqual(["/@host?view=polls", "/@host?view=topics"]);
    const topics = await listGroupItems(env, "host", (await group("topic")).id);
    expect(topics.map((item) => `${item.title} ${item.actor}`)).toEqual(["Third fan", "Second other", "First fan"]);
    expect(topics[0].href).toMatch(/^\/@host\?view=topics&entry=[0-9a-f-]{36}$/u);
    // Another account cannot read the group, and has no rows of its own.
    await expect(listGroupItems(env, "fan", (await group("topic")).id)).rejects.toMatchObject({ status: 404 });
    expect(await inbox("fan")).toEqual([]);
  });

  it("filters the list to unread rows or mentions, and gives single notifications the title of their entry", async (): Promise<void> => {
    const parent = await seedComment("host");
    await post("fan", "A reply", parent);
    const mention = await post("other", "@host look", null, [{ userId: "host", start: 0, end: 5 }]);
    await topic("fan", "New topic");
    const all = await listNotifications(env, "host");
    expect(all.notifications.map((item) => item.kind).sort()).toEqual(["mention", "reply", "topic"]);
    expect(all.notifications.find((item) => item.kind === "reply")?.title).toBe("Topic");
    expect(all.notifications.find((item) => item.kind === "topic")?.title).toBeNull();
    const mentions = await listNotifications(env, "host", null, "mentions");
    expect(mentions.notifications.map((item) => item.commentId)).toEqual([mention]);
    // The unread count stays the count of the whole list.
    expect(mentions.unreadCount).toBe(3);
    await markNotification(env, "host", (await group("topic")).id, true);
    const unread = await listNotifications(env, "host", null, "unread");
    expect(unread.notifications.map((item) => item.kind).sort()).toEqual(["mention", "reply"]);
    expect(unread.unreadCount).toBe(2);
  });

  it("marks every notification and group of the account read, and closes the open groups", async (): Promise<void> => {
    const parent = await seedComment("host");
    await post("fan", "A reply", parent);
    await topic("fan", "First");
    await poll("other", "Poll");
    await post("host", "@fan hello", null, [{ userId: "fan", start: 0, end: 4 }]);
    expect((await listNotifications(env, "host")).unreadCount).toBe(3);
    await markAllNotifications(env, "host");
    const after = await listNotifications(env, "host");
    expect(after.unreadCount).toBe(0);
    expect(after.notifications.every((item) => item.read)).toBe(true);
    // Another account keeps its unread notification. A new topic starts a new group.
    expect((await listNotifications(env, "fan")).unreadCount).toBe(1);
    await topic("other", "Second");
    expect((await inbox()).sort()).toEqual(["poll 1 read", "reply 1 read", "topic 1 read", "topic 1 unread"]);
  });

  it("starts a new group after a read one, and keeps a group marked unread apart from the newer groups", async (): Promise<void> => {
    await topic("fan", "First");
    await topic("fan", "Second");
    const first = await group("topic");
    await markNotification(env, "host", first.id, true);
    expect((await listNotifications(env, "host")).unreadCount).toBe(0);
    await topic("other", "Third");
    const second = await group("topic");
    await markNotification(env, "host", second.id, true);
    await topic("fan", "Fourth");
    expect(await inbox()).toEqual(["topic 1 unread", "topic 1 read", "topic 2 read"]);
    // The oldest group comes back unread with its own events. The next event goes to the open group.
    await markNotification(env, "host", first.id, false);
    await topic("other", "Fifth");
    expect(await inbox()).toEqual(["topic 2 unread", "topic 1 read", "topic 2 unread"]);
    expect((await listNotifications(env, "host")).unreadCount).toBe(2);
    expect((await listGroupItems(env, "host", first.id)).map((item) => item.title)).toEqual(["Second", "First"]);
    await markNotification(env, "host", first.id, true);
    await topic("fan", "Sixth");
    expect(await inbox()).toEqual(["topic 3 unread", "topic 1 read", "topic 2 read"]);
    await expect(markNotification(env, "fan", (await group("topic")).id, true)).rejects.toMatchObject({ status: 404 });
  });

  it("groups new comments for the entry author, without the comments that sent a reply or a mention", async (): Promise<void> => {
    const one = await post("fan", "One");
    await post("other", "Two");
    await post("fan", "@host hello", null, [{ userId: "host", start: 0, end: 5 }]);
    await post("host", "Own comment");
    expect(await inbox()).toEqual(["mention 1 unread", "comment 2 unread"]);
    const comments = await group("comment");
    expect(comments).toMatchObject({ title: "Topic", href: `/@host?view=topics&entry=${entryId}`, entryId });
    const items = await listGroupItems(env, "host", comments.id);
    expect(items.map((item) => item.actor)).toEqual(["other", "fan"]);
    expect(items[1].href).toBe(`/@host?view=topics&entry=${entryId}&comment=${one}`);
    // A removed comment leaves the count; a group without events leaves the list and the unread count.
    await mutateComment(env, "fan", { action: "delete", id: one });
    expect(await inbox()).toEqual(["mention 1 unread", "comment 1 unread"]);
    await env.DB.prepare("UPDATE entry_comments SET removed_at=1 WHERE author_id='other'").run();
    expect(await inbox()).toEqual(["mention 1 unread"]);
    expect((await listNotifications(env, "host")).unreadCount).toBe(1);
    // A deleted entry takes its groups.
    await env.DB.prepare("DELETE FROM entries WHERE id=?").bind(entryId).run();
    expect(await env.DB.prepare("SELECT count(*) AS n FROM notification_groups").first<number>("n")).toBe(0);
  });

  it("keeps a comment that sent a mention out of the group after the mention is gone", async (): Promise<void> => {
    const one = await post("fan", "One");
    const mention = await post("fan", "@host hello", null, [{ userId: "host", start: 0, end: 5 }]);
    const three = await post("other", "Three");
    expect(await inbox()).toEqual(["comment 2 unread", "mention 1 unread"]);
    await mutateComment(env, "fan", { action: "edit", id: mention, text: "No mention" });
    expect(await inbox()).toEqual(["comment 2 unread"]);
    await mutateComment(env, "fan", { action: "delete", id: one });
    await mutateComment(env, "other", { action: "delete", id: three });
    expect(await inbox()).toEqual([]);
  });

  it("keeps each topic in the group it arrived in, when topics commit out of time order", async (): Promise<void> => {
    const base = Date.now();
    const add = async (title: string, at: number): Promise<void> => {
      const id = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO entries (id,streamer_id,author_id,kind,title,created_at) VALUES (?,'page','fan','topic',?,?)")
        .bind(id, title, at).run();
      await env.DB.batch(entryGroupStatements(env, id));
    };
    const titles = async (item: NotificationItem): Promise<(string | null)[]> =>
      (await listGroupItems(env, "host", item.id)).map((value) => value.title);
    await add("A", base - 400);
    await add("B", base - 200);
    await markNotification(env, "host", (await group("topic")).id, true);
    await add("C", base - 300);
    await add("D", base - 100);
    const [newer, older] = (await listNotifications(env, "host")).notifications;
    expect(await titles(newer)).toEqual(["D", "C"]);
    expect(await titles(older)).toEqual(["B", "A"]);
  });

  it("drops events older than the retention time from an open group", async (): Promise<void> => {
    const old = await post("fan", "Old");
    await env.DB.prepare("UPDATE notification_group_comments SET created_at=? WHERE comment_id=?")
      .bind(Date.now() - 91 * 86_400_000, old).run();
    await post("other", "New");
    expect(await inbox()).toEqual(["comment 1 unread"]);
    expect((await listGroupItems(env, "host", (await group("comment")).id)).map((item) => item.actor)).toEqual(["other"]);
    await cleanExpiredData(env, Date.now());
    expect(await env.DB.prepare("SELECT count(*) AS n FROM notification_group_comments").first<number>("n")).toBe(1);
  });

  it("opens no group for a kind that the account switched off", async (): Promise<void> => {
    const kinds = { replies: true, mentions: true, topics: false, polls: false, comments: false, pollClosed: false };
    await saveNotificationPreferences(env, "host", { ...kinds, push: kinds, email: kinds, emailDaily: false });
    await topic("fan", "Topic");
    await poll("fan", "Poll");
    await post("fan", "Comment");
    expect(await inbox()).toEqual([]);
    expect((await listNotifications(env, "host")).preferences).toMatchObject({ topics: false, pollClosed: false });
  });

  it("starts a new group after a switch was off, so the group has no event the account did not get", async (): Promise<void> => {
    const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 2));
    await topic("fan", "Before");
    await tick();
    await saveNotificationPreferences(env, "host", { ...switches(true, true), topics: false });
    await topic("fan", "Off");
    await tick();
    await saveNotificationPreferences(env, "host", switches(true, true));
    await topic("fan", "After");
    expect(await inbox()).toEqual(["topic 1 unread", "topic 1 unread"]);
    const titles = async (item: NotificationItem): Promise<(string | null)[]> =>
      (await listGroupItems(env, "host", item.id)).map((value) => value.title);
    const [newer, older] = (await listNotifications(env, "host")).notifications;
    expect(await titles(newer)).toEqual(["After"]);
    expect(await titles(older)).toEqual(["Before"]);
  });

  it("adds a new Mash Battle of another account to the polls group", async (): Promise<void> => {
    await createMash(env, "fan", "page", {
      action: "create",
      kind: "mash",
      title: "Cats or dogs",
      options: ["Cats", "Dogs"],
      durationS: 30,
    });
    expect(await inbox()).toEqual(["poll 1 unread"]);
  });

  it("adds a closed poll once, and only for polls that end after the first check", async (): Promise<void> => {
    const now = Date.now();
    const ended = (id: string, endsAt: number): D1PreparedStatement =>
      env.DB.prepare("INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at,ends_at) VALUES (?,'page','host','binary',?,'[\"Yes\",\"No\"]',1,?)")
        .bind(id, `Poll ${id}`, endsAt);
    const before = crypto.randomUUID();
    await ended(before, now - 60_000).run();
    // The first check records the time only.
    expect(await inbox()).toEqual([]);
    const after = crypto.randomUUID();
    const open = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare("UPDATE notification_preferences SET polls_checked_at=? WHERE user_id='host'").bind(now - 30_000),
      ended(after, now - 10_000),
      ended(open, now + 3_600_000),
    ]);
    expect(await inbox()).toEqual(["poll_closed 1 unread"]);
    expect(await inbox()).toEqual(["poll_closed 1 unread"]);
    expect(await group("poll_closed")).toMatchObject({ title: `Poll ${after}`, href: `/@host?view=polls&entry=${after}` });
    expect(await listGroupItems(env, "host", (await group("poll_closed")).id)).toEqual([]);
    expect(await inbox("fan")).toEqual([]);
  });

  it("adds a poll that commits after a newer one to the same group", async (): Promise<void> => {
    const insert = (id: string, createdAt: number): D1PreparedStatement[] => [
      env.DB.prepare("INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at) VALUES (?,'page','fan','binary',?,'[\"Yes\",\"No\"]',?)")
        .bind(id, `Poll ${createdAt}`, createdAt),
      ...entryGroupStatements(env, id),
    ];
    const now = Date.now();
    await env.DB.batch(insert(crypto.randomUUID(), now));
    await env.DB.batch(insert(crypto.randomUUID(), now - 5_000));
    expect(await inbox()).toEqual(["poll 2 unread"]);
  });

  it("adds a Mash Battle that ended to the list of its author", async (): Promise<void> => {
    const { id } = await createMash(env, "host", "page", {
      action: "create",
      kind: "mash",
      title: "Cats or dogs",
      options: ["Cats", "Dogs"],
      durationS: 30,
    });
    expect(await inbox()).toEqual([]);
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare("UPDATE notification_preferences SET polls_checked_at=? WHERE user_id='host'").bind(now - 60_000),
      env.DB.prepare("UPDATE entry_mash SET phase='finished',starts_at=?,ends_at=? WHERE entry_id=?").bind(now - 40_000, now - 10_000, id),
    ]);
    expect(await inbox()).toEqual(["poll_closed 1 unread"]);
  });

  it("sends no closed poll for a poll that ended while the switch was off", async (): Promise<void> => {
    expect(await inbox()).toEqual([]);
    const now = Date.now();
    await env.DB.prepare("UPDATE notification_preferences SET polls_checked_at=? WHERE user_id='host'").bind(now - 60_000).run();
    await saveNotificationPreferences(env, "host", { ...switches(true, true), pollClosed: false });
    await env.DB.prepare("INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at,ends_at) VALUES (?,'page','host','binary','Off','[\"Yes\",\"No\"]',1,?)")
      .bind(crypto.randomUUID(), now - 1_000)
      .run();
    await saveNotificationPreferences(env, "host", switches(true, true));
    expect(await inbox()).toEqual([]);
  });

  it("keeps up to 200 groups for each account", async (): Promise<void> => {
    const statements: D1PreparedStatement[] = [];
    for (let index = 0; index < 205; index += 1) {
      const id = crypto.randomUUID();
      statements.push(
        env.DB.prepare("INSERT INTO entries (id,streamer_id,author_id,kind,title,created_at) VALUES (?,'page','host','topic','T',?)").bind(id, index),
        env.DB.prepare(`INSERT INTO notification_groups (id,user_id,kind,streamer_id,target_id,entry_id,first_at,last_at,read)
          VALUES (lower(hex(randomblob(16))),'host','comment','page',?,?,?,?,1)`).bind(id, id, index, index),
      );
    }
    await env.DB.batch(statements);
    await post("fan", "Comment");
    expect(await env.DB.prepare("SELECT count(*) AS n FROM notification_groups WHERE user_id='host'").first<number>("n")).toBe(200);
    expect(await inbox()).toEqual(["comment 1 unread"]);
  });
});

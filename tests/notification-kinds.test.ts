import { describe, expect, it } from "vitest";
import {
  hasRow,
  listToReload,
  appendPage,
  isGrouped,
  ReadGate,
  NOTIFICATION_KINDS,
  notificationIcon,
  notificationLabel,
  withAllRead,
  withRead,
} from "../app/lib/notification-kinds";
import { absoluteTime, relativeTime } from "../app/lib/relative-time";
import type { NotificationItem, NotificationKind, NotificationSnapshot } from "../app/types";

const base: NotificationItem = {
  id: "a",
  kind: "reply",
  count: 1,
  commentId: "c",
  entryId: "e",
  title: null,
  handle: "host",
  href: "/@host",
  actor: "Alex",
  createdAt: 0,
  read: false,
};

const on = { replies: true, mentions: true, topics: true, polls: true, comments: true, pollClosed: true };

function snapshot(notifications: NotificationItem[], unreadCount: number): NotificationSnapshot {
  return {
    notifications,
    nextCursor: null,
    unreadCount,
    preferences: { ...on, push: { ...on, replies: false }, email: on, emailDaily: false },
    emailTo: null,
    pushKey: null,
  };
}

describe("notification labels", () => {
  it("names who did what, and where, in one line", () => {
    expect(notificationLabel({ ...base, title: "Friday's stream" })).toBe(
      "Alex replied to your comment on “Friday's stream”",
    );
    expect(notificationLabel(base)).toBe("Alex replied to your comment");
    expect(notificationLabel({ ...base, kind: "mention", title: "Q&A" })).toBe("Alex mentioned you in “Q&A”");
    expect(notificationLabel({ ...base, kind: "mention" })).toBe("Alex mentioned you");
    expect(notificationLabel({ ...base, kind: "topic", count: 3, actor: null })).toBe("3 new topics on your page");
    expect(notificationLabel({ ...base, kind: "poll", count: 1, actor: null })).toBe("1 new poll on your page");
    expect(notificationLabel({ ...base, kind: "comment", count: 2, title: "Map", actor: null })).toBe(
      "2 new comments on “Map”",
    );
    expect(notificationLabel({ ...base, kind: "poll_closed", title: "Best map", actor: null })).toBe(
      "Your poll “Best map” closed",
    );
    expect(notificationLabel({ ...base, kind: "held", count: 2, actor: null })).toBe(
      "2 posts on your page are waiting for your review",
    );
  });

  it("gives each kind an icon, and opens a list only for a group with events", () => {
    const kinds = Object.keys(NOTIFICATION_KINDS) as NotificationKind[];
    expect(kinds.sort()).toEqual(["comment", "held", "mention", "poll", "poll_closed", "reply", "topic"]);
    expect(kinds.map(notificationIcon).every((icon) => icon.length > 0)).toBe(true);
    expect(kinds.filter((kind) => isGrouped({ ...base, kind })).sort()).toEqual(["comment", "poll", "topic"]);
  });
});

describe("notification state", () => {
  const items: NotificationItem[] = [base, { ...base, id: "b", read: true }, { ...base, id: "c" }];

  it("changes the unread count only when the read state changes", () => {
    const read = withRead(snapshot(items, 2), "a", true);
    expect(read.unreadCount).toBe(1);
    expect(read.notifications[0]?.read).toBe(true);
    expect(withRead(read, "a", true)).toBe(read);
    expect(withRead(read, "missing", true)).toBe(read);
    expect(withRead(read, "b", false).unreadCount).toBe(2);
    expect(withRead(snapshot(items, 0), "a", true).unreadCount).toBe(0);
  });

  it("marks every row read and clears the count", () => {
    const all = withAllRead(snapshot(items, 2));
    expect(all.unreadCount).toBe(0);
    expect(all.notifications.every((item) => item.read)).toBe(true);
  });

  it("drops a row that becomes read from the Unread list, and keeps the next page", () => {
    const unread = { ...snapshot([base, { ...base, id: "c" }], 2), nextCursor: "1.c" };
    const after = withRead(unread, "a", true, "unread");
    expect(after.notifications.map((item) => item.id)).toEqual(["c"]);
    expect(after.unreadCount).toBe(1);
    expect(after.nextCursor).toBe("1.c");
    // Marking unread, or another list, keeps the row.
    expect(withRead(snapshot(items, 2), "a", true, "mentions").notifications).toHaveLength(3);
  });

  it("empties the Unread list after Mark all as read, so the caught-up state shows", () => {
    const all = withAllRead({ ...snapshot(items, 2), nextCursor: "1.c" }, "unread");
    expect(all.notifications).toEqual([]);
    expect(all.nextCursor).toBeNull();
    expect(all.unreadCount).toBe(0);
  });

  it("keeps the rows of the All list read, when Mark all as read ends after a switch from Unread to All", () => {
    const all = withAllRead({ ...snapshot(items, 2), nextCursor: "1.c" }, "all");
    expect(all.notifications).toHaveLength(3);
    expect(all.nextCursor).toBe("1.c");
    expect(withRead(snapshot(items, 2), "a", true, "all").notifications).toHaveLength(3);
  });

  it("finds a row in the list, so a saved change of a row outside the list asks for the list again", () => {
    expect(hasRow(snapshot(items, 2), "a")).toBe(true);
    expect(hasRow({ ...snapshot(items, 2), notifications: [] }, "a")).toBe(false);
    expect(hasRow(null, "a")).toBe(false);
  });

  it("leaves a running first-page request to ask again after a save, else loads the first page of the requested filter", () => {
    expect(listToReload("unread", true)).toBeNull();
    expect(listToReload("unread", false)).toBe("unread");
    expect(listToReload("mentions", false)).toBe("mentions");
  });

  it("marks a list response stale when a read change was saved after the request started", () => {
    const gate = new ReadGate();
    const since = gate.changes;
    expect(gate.stale(since)).toBe(false);
    gate.noteSaved();
    expect(gate.stale(since)).toBe(true);
    expect(gate.stale(gate.changes)).toBe(false);
  });

  it("does not start a row change during Mark all as read, nor the bulk change during a row change", () => {
    const gate = new ReadGate();
    expect(gate.startRow("a")).toBe(true);
    expect(gate.startBulk()).toBe(false);
    gate.endRow("a");
    expect(gate.idle).toBe(true);
    expect(gate.startBulk()).toBe(true);
    expect(gate.bulkRunning).toBe(true);
    expect(gate.startRow("a")).toBe(false);
    expect(gate.startBulk()).toBe(false);
    gate.endBulk();
    expect(gate.startRow("a")).toBe(true);
    gate.endRow("a");
    gate.endRow("a");
    expect(gate.idle).toBe(true);
  });

  it("counts the read changes of a row, so a change while a group loads cancels its automatic mark read", () => {
    const gate = new ReadGate();
    const since: number = gate.rowChanges("a");
    expect(since).toBe(0);
    expect(gate.startRow("a")).toBe(true);
    gate.endRow("a");
    expect(gate.rowChanges("a")).toBe(since + 1);
    expect(gate.rowChanges("b")).toBe(0);
    gate.startBulk();
    expect(gate.startRow("a")).toBe(false);
    expect(gate.rowChanges("a")).toBe(since + 1);
  });

  it("does not start a second read change of a row before the first one ends", () => {
    const gate = new ReadGate();
    expect(gate.startRow("a")).toBe(true);
    expect(gate.saving("a")).toBe(true);
    expect(gate.startRow("a")).toBe(false);
    expect(gate.startRow("b")).toBe(true);
    gate.endRow("a");
    expect(gate.saving("a")).toBe(false);
    expect(gate.startRow("a")).toBe(true);
    gate.endRow("a");
    gate.endRow("b");
    expect(gate.idle).toBe(true);
  });

  it("appends the next page with one row for each notification, and takes the newer cursor", () => {
    const next: NotificationSnapshot = {
      ...snapshot(
        [
          { ...base, id: "c", read: true },
          { ...base, id: "d" },
        ],
        1,
      ),
      nextCursor: "1.d",
    };
    const merged = appendPage(snapshot(items, 2), next);
    expect(merged.notifications.map((item) => item.id)).toEqual(["a", "b", "c", "d"]);
    expect(merged.notifications[2]?.read).toBe(true);
    expect(merged.nextCursor).toBe("1.d");
    expect(merged.unreadCount).toBe(1);
  });
});

describe("relativeTime", () => {
  const now = Date.UTC(2026, 11, 10, 12);

  it("uses the largest unit that fits", () => {
    expect(relativeTime(now - 20_000, "en-US", now)).toBe("20 seconds ago");
    expect(relativeTime(now - 5 * 60_000, "en-US", now)).toBe("5 minutes ago");
    expect(relativeTime(now - 3 * 3_600_000, "en-US", now)).toBe("3 hours ago");
    expect(relativeTime(now - 86_400_000, "en-US", now)).toBe("yesterday");
    expect(relativeTime(now - 14 * 86_400_000, "en-US", now)).toBe("2 weeks ago");
    expect(relativeTime(now - 400 * 86_400_000, "en-US", now)).toBe("last year");
  });

  it("follows the language of the reader", () => {
    expect(relativeTime(now - 5 * 60_000, "ru", now)).toBe("5 минут назад");
  });

  it("gives the full date and time for the tooltip", () => {
    expect(absoluteTime(now, "en-US")).toMatch(/Dec 10, 2026/u);
  });
});

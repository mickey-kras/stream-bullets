import type { IconName } from "../components/ui/icon";
import { t, tn, type MessageId } from "../i18n";
import type { NotificationFilter, NotificationItem, NotificationKind, NotificationSnapshot } from "../types";

// How the notification panel shows each kind. To add a kind (for example a topic or comment held for review), add
// it to NotificationKind and give it a row here: TypeScript then requires the icon and the label.
interface KindSpec {
  icon: IconName;
  // A group opens a list of its events in place. A single notification opens its target.
  grouped: boolean;
  label: (item: NotificationItem) => string;
}

export const NOTIFICATION_KINDS: Readonly<Record<NotificationKind, KindSpec>> = {
  reply: {
    icon: "reply",
    grouped: false,
    label: (item) =>
      item.title
        ? t("notifications.replyOn", { name: item.actor ?? "", title: item.title })
        : t("notifications.reply", { name: item.actor ?? "" }),
  },
  mention: {
    icon: "at-sign",
    grouped: false,
    label: (item) =>
      item.title
        ? t("notifications.mentionIn", { name: item.actor ?? "", title: item.title })
        : t("notifications.mention", { name: item.actor ?? "" }),
  },
  topic: { icon: "topics", grouped: true, label: (item) => tn("notifications.group.topics", item.count) },
  poll: { icon: "polls", grouped: true, label: (item) => tn("notifications.group.polls", item.count) },
  comment: {
    icon: "comment",
    grouped: true,
    label: (item) => tn("notifications.group.comments", item.count, { title: item.title ?? "" }),
  },
  poll_closed: {
    icon: "results",
    grouped: false,
    label: (item) => t("notifications.pollClosed", { title: item.title ?? "" }),
  },
  // Posts on the own page that wait for review (docs/moderation.md#ai-review). The row opens the review queue.
  held: { icon: "shield-check", grouped: false, label: (item) => tn("notifications.held", item.count) },
};

/** The one-line text of a notification: who did what, and where. */
export function notificationLabel(item: NotificationItem): string {
  return NOTIFICATION_KINDS[item.kind].label(item);
}

export function notificationIcon(kind: NotificationKind): IconName {
  return NOTIFICATION_KINDS[kind].icon;
}

/** A group with a list of events: new topics, new polls, or new comments. A closed poll opens the poll. */
export function isGrouped(item: NotificationItem): boolean {
  return NOTIFICATION_KINDS[item.kind].grouped;
}

export const FILTER_LABELS: Readonly<Record<NotificationFilter, MessageId>> = {
  all: "notifications.filter.all",
  unread: "notifications.filter.unread",
  mentions: "notifications.filter.mentions",
};

/** The title and the explanation of an empty list, for each filter. */
export const EMPTY_STATES: Readonly<Record<NotificationFilter, readonly [MessageId, MessageId]>> = {
  all: ["notifications.empty.allTitle", "notifications.empty.allBody"],
  unread: ["notifications.empty.unreadTitle", "notifications.empty.unreadBody"],
  mentions: ["notifications.empty.mentionsTitle", "notifications.empty.mentionsBody"],
};

/**
 * The list to ask for again after a saved read change of a row that is not on screen. A first-page request that still
 * runs started before the save, so it asks again by itself: no second request. Else the first page of the last requested
 * filter loads. A next-page request does not hold the row when the row is above its cursor, so the first page replaces it.
 */
export function listToReload(requested: NotificationFilter, firstPageRunning: boolean): NotificationFilter | null {
  return firstPageRunning ? null : requested;
}

/** True when the list holds the row. A saved read change of a row that is not in the list needs a fresh list. */
export function hasRow(snapshot: NotificationSnapshot | null, id: string): boolean {
  return snapshot?.notifications.some((value) => value.id === id) ?? false;
}

/**
 * The snapshot after one notification changed its read state. The count changes only for a real change. In the
 * Unread list a row that becomes read leaves the list.
 */
export function withRead(
  snapshot: NotificationSnapshot,
  id: string,
  read: boolean,
  filter: NotificationFilter = "all",
): NotificationSnapshot {
  const item: NotificationItem | undefined = snapshot.notifications.find((value) => value.id === id);
  if (!item || item.read === read) return snapshot;
  const drop: boolean = read && filter === "unread";
  return {
    ...snapshot,
    unreadCount: Math.max(0, snapshot.unreadCount + (read ? -1 : 1)),
    notifications: drop
      ? snapshot.notifications.filter((value) => value.id !== id)
      : snapshot.notifications.map((value) => (value.id === id ? { ...value, read } : value)),
  };
}

/** The snapshot after "Mark all as read". The Unread list is then empty, with no next page. */
export function withAllRead(snapshot: NotificationSnapshot, filter: NotificationFilter = "all"): NotificationSnapshot {
  if (filter === "unread") return { ...snapshot, unreadCount: 0, notifications: [], nextCursor: null };
  return {
    ...snapshot,
    unreadCount: 0,
    notifications: snapshot.notifications.map((value) => (value.read ? value : { ...value, read: true })),
  };
}

/**
 * Keeps the read changes of single rows apart from "Mark all as read", so the final state matches the server: a row
 * change does not start while the bulk change runs, and the bulk change waits until no row change runs. It also
 * counts the saved read changes: a list response that started before a saved change is stale.
 */
export class ReadGate {
  private readonly rows = new Set<string>();
  private readonly started = new Map<string, number>();
  private bulk = false;
  private saved = 0;

  /** The number of saved read changes. A list request keeps it when it starts. */
  get changes(): number {
    return this.saved;
  }

  noteSaved(): void {
    this.saved += 1;
  }

  /** True when a read change was saved after a list request started with `since`. */
  stale(since: number): boolean {
    return this.saved !== since;
  }

  get idle(): boolean {
    return this.rows.size === 0 && !this.bulk;
  }

  get bulkRunning(): boolean {
    return this.bulk;
  }

  /** True when a read change of the row waits for the server. A second change of that row does not start. */
  saving(id: string): boolean {
    return this.rows.has(id);
  }

  /** The number of read changes that started for the row. A later change makes an older plan for the row out of date. */
  rowChanges(id: string): number {
    return this.started.get(id) ?? 0;
  }

  startRow(id: string): boolean {
    if (this.bulk || this.rows.has(id)) return false;
    this.rows.add(id);
    this.started.set(id, this.rowChanges(id) + 1);
    return true;
  }

  endRow(id: string): void {
    this.rows.delete(id);
  }

  startBulk(): boolean {
    if (!this.idle) return false;
    this.bulk = true;
    return true;
  }

  endBulk(): void {
    this.bulk = false;
  }
}

/** The next page after the current list. A notification on both pages keeps one row, with the newer data. */
export function appendPage(current: NotificationSnapshot, next: NotificationSnapshot): NotificationSnapshot {
  const rows = new Map<string, NotificationItem>();
  for (const item of [...current.notifications, ...next.notifications]) rows.set(item.id, item);
  return { ...next, notifications: [...rows.values()] };
}

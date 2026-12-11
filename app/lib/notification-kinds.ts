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

/** The snapshot after one notification changed its read state. The count changes only for a real change. */
export function withRead(snapshot: NotificationSnapshot, id: string, read: boolean): NotificationSnapshot {
  const item: NotificationItem | undefined = snapshot.notifications.find((value) => value.id === id);
  if (!item || item.read === read) return snapshot;
  return {
    ...snapshot,
    unreadCount: Math.max(0, snapshot.unreadCount + (read ? -1 : 1)),
    notifications: snapshot.notifications.map((value) => (value.id === id ? { ...value, read } : value)),
  };
}

/** The snapshot after "Mark all as read". */
export function withAllRead(snapshot: NotificationSnapshot): NotificationSnapshot {
  return {
    ...snapshot,
    unreadCount: 0,
    notifications: snapshot.notifications.map((value) => (value.read ? value : { ...value, read: true })),
  };
}

/** The next page after the current list. A notification on both pages keeps one row, with the newer data. */
export function appendPage(current: NotificationSnapshot, next: NotificationSnapshot): NotificationSnapshot {
  const rows = new Map<string, NotificationItem>();
  for (const item of [...current.notifications, ...next.notifications]) rows.set(item.id, item);
  return { ...next, notifications: [...rows.values()] };
}

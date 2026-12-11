import { useEffect, useId, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { intlLocale, t, tn, type MessageId } from "../i18n";
import type {
  NotificationGroupItem,
  NotificationItem,
  NotificationPreferences,
  NotificationSnapshot,
  NotificationSwitches,
} from "../types";
import { detached } from "../lib/detached";
import { dialogHref, type DialogState } from "./account/dialog-route";
import { errorMessage, postJson, requestJson } from "./api";
import { browserPushState, disableBrowserPush, enableBrowserPush, type BrowserPushState } from "./browser-push";
import { Icon } from "./ui/icon";
import { IconButton } from "./ui/icon-button";
import { Sheet } from "./ui/sheet";

const NOTIFICATIONS_CHANGED = "notifications-changed";

const PREFERENCES: readonly (readonly [keyof NotificationSwitches, MessageId])[] = [
  ["replies", "notifications.replies"],
  ["mentions", "notifications.mentions"],
  ["topics", "notifications.topics"],
  ["polls", "notifications.polls"],
  ["comments", "notifications.comments"],
  ["pollClosed", "notifications.pollsClosed"],
];

const PUSH_STATUS: Readonly<Record<BrowserPushState, MessageId>> = {
  unsupported: "notifications.pushUnsupported",
  denied: "notifications.pushDenied",
  off: "notifications.pushOff",
  on: "notifications.pushOn",
};

function label(item: NotificationItem): string {
  const name: string = item.actor ?? "";
  const title: string = item.title ?? "";
  switch (item.kind) {
    case "reply":
      return t("notifications.reply", { name });
    case "mention":
      return t("notifications.mention", { name });
    case "topic":
      return tn("notifications.group.topics", item.count);
    case "poll":
      return tn("notifications.group.polls", item.count);
    case "comment":
      return tn("notifications.group.comments", item.count, { title });
    case "poll_closed":
      return t("notifications.pollClosed", { title });
  }
}

function Time({ value }: Readonly<{ value: number }>): ReactNode {
  return (
    <time dateTime={new Date(value).toISOString()}>
      {new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "long", timeZone: "UTC" }).format(value)}
    </time>
  );
}

// A group with a list of events: new topics, new polls, or new comments. A closed poll opens the poll.
function hasItems(item: NotificationItem): boolean {
  return item.kind === "topic" || item.kind === "poll" || item.kind === "comment";
}

function changed(): void {
  globalThis.dispatchEvent(new Event(NOTIFICATIONS_CHANGED));
}

export function NotificationLink(): ReactNode {
  const location = useLocation();
  const navigate = useNavigate();
  const [unread, setUnread] = useState<number>(0);
  const [error, setError] = useState<string>("");
  useEffect(() => {
    let controller: AbortController | null = null;
    const refresh = (): void => {
      if (document.visibilityState === "hidden") return;
      controller?.abort();
      controller = new AbortController();
      const signal: AbortSignal = controller.signal;
      requestJson<NotificationSnapshot>("/api/notifications", { signal })
        .then((snapshot: NotificationSnapshot) => {
          if (signal.aborted) return;
          setUnread(snapshot.unreadCount);
          setError("");
        })
        .catch((error_: unknown) => {
          if (!signal.aborted) setError(errorMessage(error_));
        });
    };
    refresh();
    const timer = setInterval(refresh, 60_000);
    globalThis.addEventListener("focus", refresh);
    globalThis.addEventListener(NOTIFICATIONS_CHANGED, refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller?.abort();
      clearInterval(timer);
      globalThis.removeEventListener("focus", refresh);
      globalThis.removeEventListener(NOTIFICATIONS_CHANGED, refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  const label: string = unread > 0 ? t("notifications.unread", { count: unread }) : t("notifications.title");
  return (
    <button
      type="button"
      className="notification-nav"
      aria-haspopup="dialog"
      aria-label={label}
      title={error || label}
      onClick={() =>
        detached(
          navigate(dialogHref(location, "notifications"), {
            state: { dialogFrom: location.pathname } satisfies DialogState,
            preventScrollReset: true,
          }),
        )
      }
    >
      <Icon name={error ? "warning" : "requests"} size={20} />
      {unread > 0 && (
        <span className="notification-badge" aria-hidden="true">
          {unread}
        </span>
      )}
      {error && <span className="sr-only">{error}</span>}
    </button>
  );
}

// The notifications of the account in a dialog over the current page, like the language dialog.
export function NotificationsDialog({ onClose }: Readonly<{ onClose: () => void }>): ReactNode {
  const [snapshot, setSnapshot] = useState<NotificationSnapshot | null>(null);
  const [error, setError] = useState<string>("");
  useEffect(() => {
    const controller = new AbortController();
    requestJson<NotificationSnapshot>("/api/notifications", { signal: controller.signal })
      .then((next: NotificationSnapshot) => setSnapshot(next))
      .catch((error_: unknown) => {
        if (!controller.signal.aborted) setError(errorMessage(error_));
      });
    return () => controller.abort();
  }, []);
  return (
    <Sheet
      open
      name="notifications"
      title={t("notifications.title")}
      onOpenChange={(open: boolean) => {
        if (!open) onClose();
      }}
    >
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {snapshot ? (
        <Notifications initial={snapshot} dialog />
      ) : (
        !error && <p className="muted">{t("notifications.loading")}</p>
      )}
    </Sheet>
  );
}

// `dialog`: the dialog has the title, so the list has no heading of its own.
export function Notifications({
  initial,
  dialog = false,
}: Readonly<{ initial: NotificationSnapshot; dialog?: boolean }>): ReactNode {
  const navigate = useNavigate();
  const [snapshot, setSnapshot] = useState<NotificationSnapshot>(initial);
  const [preferences, setPreferences] = useState<NotificationPreferences>(initial.preferences);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [status, setStatus] = useState<string>("");
  const [expanded, setExpanded] = useState<Readonly<Record<string, NotificationGroupItem[]>>>({});
  // Null until this browser answers.
  const [push, setPush] = useState<BrowserPushState | null>(null);
  const pushKey: string | null = snapshot.pushKey;
  const id: string = useId();

  useEffect(() => {
    if (!pushKey) return;
    browserPushState(pushKey)
      .then(setPush)
      .catch((error_: unknown) => setError(errorMessage(error_)));
  }, [pushKey]);

  async function load(append: boolean): Promise<void> {
    setBusy(true);
    setError("");
    try {
      const query: string = append && snapshot.nextCursor ? `?cursor=${encodeURIComponent(snapshot.nextCursor)}` : "";
      const next: NotificationSnapshot = await requestJson<NotificationSnapshot>(`/api/notifications${query}`);
      setSnapshot((current: NotificationSnapshot) => ({
        ...next,
        notifications: append
          ? [
              ...new Map(
                [...current.notifications, ...next.notifications].map((item: NotificationItem) => [item.id, item]),
              ).values(),
            ]
          : next.notifications,
      }));
      changed();
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    } finally {
      setBusy(false);
    }
  }

  async function mark(item: NotificationItem, read: boolean): Promise<boolean> {
    setBusy(true);
    setError("");
    try {
      await postJson("/api/notifications", { action: "read", id: item.id, read });
      setSnapshot((current: NotificationSnapshot) => ({
        ...current,
        unreadCount: Math.max(0, current.unreadCount + (read ? -1 : 1)),
        notifications: current.notifications.map((value: NotificationItem) =>
          value.id === item.id ? { ...value, read } : value,
        ),
      }));
      changed();
      return true;
    } catch (error_: unknown) {
      setError(errorMessage(error_));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function open(event: MouseEvent<HTMLAnchorElement>, item: NotificationItem): void {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || item.read) return;
    event.preventDefault();
    if (busy) return;
    mark(item, true)
      .then(async (saved: boolean): Promise<void> => {
        if (saved) await navigate(item.href);
      })
      .catch((error_: unknown) => setError(errorMessage(error_)));
  }

  async function toggle(item: NotificationItem): Promise<void> {
    if (expanded[item.id]) {
      setExpanded(({ [item.id]: _closed, ...rest }) => rest);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const { items } = await requestJson<{ items: NotificationGroupItem[] }>(
        `/api/notifications?group=${encodeURIComponent(item.id)}`,
      );
      setExpanded((current) => ({ ...current, [item.id]: items }));
    } catch (error_: unknown) {
      setError(errorMessage(error_));
      return;
    } finally {
      setBusy(false);
    }
    if (!item.read) await mark(item, true);
  }

  async function togglePush(key: string): Promise<void> {
    setBusy(true);
    setError("");
    try {
      if (push === "on") {
        await disableBrowserPush();
        setPush("off");
      } else setPush(await enableBrowserPush(key));
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    } finally {
      setBusy(false);
    }
  }

  // A push copies an in-app notification: an in-app switch that goes off takes the push switch with it.
  function change(key: keyof NotificationSwitches, inApp: boolean, value: boolean): void {
    setPreferences((current: NotificationPreferences) =>
      inApp
        ? { ...current, [key]: value, push: { ...current.push, [key]: value && current.push[key] } }
        : { ...current, push: { ...current.push, [key]: value } },
    );
    setStatus("");
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await postJson("/api/notifications", { action: "preferences", ...preferences });
      setSnapshot((current: NotificationSnapshot) => ({ ...current, preferences }));
      setStatus(t("notifications.saved"));
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <section className="info-card" aria-label={t("notifications.title")}>
        <div className="discussion-head notification-head">
          {!dialog && <h1>{t("notifications.title")}</h1>}
          <IconButton
            label={t("notifications.refresh")}
            icon="refresh"
            disabled={busy}
            onClick={() => void load(false)}
          />
        </div>
        <p role="alert" className="form-error">
          {error}
        </p>
        <output className="muted">{t("notifications.unread", { count: snapshot.unreadCount })}</output>
        {snapshot.notifications.length === 0 && <p className="empty">{t("notifications.empty")}</p>}
        <ul className="notification-list" aria-busy={busy}>
          {snapshot.notifications.map((item: NotificationItem) => {
            const items: NotificationGroupItem[] | undefined = expanded[item.id];
            return (
              <li className="notification-item" data-unread={!item.read} key={item.id}>
                {hasItems(item) ? (
                  <button
                    type="button"
                    className="notification-link"
                    aria-expanded={items !== undefined}
                    disabled={busy}
                    onClick={() => void toggle(item)}
                  >
                    <strong>{label(item)}</strong>
                    <Time value={item.createdAt} />
                  </button>
                ) : (
                  <Link className="notification-link" to={item.href} onClick={(event) => open(event, item)}>
                    <strong>{label(item)}</strong>
                    <Time value={item.createdAt} />
                  </Link>
                )}
                <button
                  type="button"
                  className="small-button"
                  disabled={busy}
                  onClick={() => void mark(item, !item.read)}
                >
                  {t(item.read ? "notifications.markUnread" : "notifications.markRead")}
                </button>
                {items && (
                  <ul className="notification-group" aria-label={label(item)}>
                    {items.length === 0 && <li className="muted">{t("notifications.groupEmpty")}</li>}
                    {items.map((entry: NotificationGroupItem) => (
                      <li key={entry.id}>
                        <Link className="notification-link" to={entry.href}>
                          <span>
                            {entry.title === null
                              ? t("notifications.item.comment", { name: entry.actor })
                              : t("notifications.item.entry", { title: entry.title, name: entry.actor })}
                          </span>
                          <Time value={entry.createdAt} />
                        </Link>
                      </li>
                    ))}
                    <li>
                      <Link to={item.href}>{t("notifications.openPage")}</Link>
                    </li>
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
        {snapshot.nextCursor && (
          <button type="button" className="load-more" disabled={busy} onClick={() => void load(true)}>
            {t("notifications.loadMore")}
          </button>
        )}
      </section>
      <form className="info-card" onSubmit={(event) => void save(event)}>
        <fieldset className="notification-preferences" disabled={busy}>
          <legend>{t("notifications.preferences")}</legend>
          <p className="muted">{t("notifications.delivery")}</p>
          {pushKey && <p className="muted">{t("notifications.pushHelp")}</p>}
          <table className="notification-switches">
            <thead>
              <tr>
                <th scope="col">{t("notifications.kind")}</th>
                <th scope="col" id={`${id}-app`}>
                  {t("notifications.inApp")}
                </th>
                {pushKey && (
                  <th scope="col" id={`${id}-push`}>
                    {t("notifications.push")}
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {PREFERENCES.map(([key, message]) => (
                <tr key={key}>
                  <th scope="row" id={`${id}-${key}`}>
                    {t(message)}
                  </th>
                  <td>
                    <label>
                      <input
                        type="checkbox"
                        aria-labelledby={`${id}-${key} ${id}-app`}
                        checked={preferences[key]}
                        onChange={(event) => change(key, true, event.currentTarget.checked)}
                      />
                    </label>
                  </td>
                  {pushKey && (
                    <td>
                      <label>
                        <input
                          type="checkbox"
                          aria-labelledby={`${id}-${key} ${id}-push`}
                          checked={preferences.push[key]}
                          disabled={!preferences[key]}
                          onChange={(event) => change(key, false, event.currentTarget.checked)}
                        />
                      </label>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
          {pushKey && push && (
            <div className="notification-push">
              <output>{t(PUSH_STATUS[push])}</output>
              {(push === "on" || push === "off") && (
                <button type="button" className="small-button" onClick={() => void togglePush(pushKey)}>
                  {t(push === "on" ? "notifications.pushDisable" : "notifications.pushEnable")}
                </button>
              )}
            </div>
          )}
          <button className="gold" type="submit">
            {t("common.save")}
          </button>
        </fieldset>
        <output>{status}</output>
      </form>
    </>
  );
}

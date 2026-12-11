import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { intlLocale, t, type MessageId } from "../i18n";
import {
  NOTIFICATION_FILTERS,
  type NotificationFilter,
  type NotificationGroupItem,
  type NotificationItem,
  type NotificationPreferences,
  type NotificationSnapshot,
} from "../types";
import { detached } from "../lib/detached";
import {
  appendPage,
  EMPTY_STATES,
  FILTER_LABELS,
  isGrouped,
  notificationIcon,
  notificationLabel,
  withAllRead,
  withRead,
} from "../lib/notification-kinds";
import { absoluteTime, relativeTime } from "../lib/relative-time";
import { dialogHref, type DialogState } from "./account/dialog-route";
import { errorMessage, postJson, requestJson } from "./api";
import { Icon } from "./ui/icon";
import { IconButton } from "./ui/icon-button";
import { Sheet } from "./ui/sheet";

const NOTIFICATIONS_CHANGED = "notifications-changed";

type PreferenceKey = keyof NotificationPreferences;

// The switches of the settings view, in two groups: the activity of the account, and events on its page.
const PREFERENCE_GROUPS: readonly {
  legend: MessageId;
  items: readonly (readonly [PreferenceKey, MessageId, MessageId])[];
}[] = [
  {
    legend: "notifications.settings.activity",
    items: [
      ["replies", "notifications.replies", "notifications.replies.description"],
      ["mentions", "notifications.mentions", "notifications.mentions.description"],
    ],
  },
  {
    legend: "notifications.settings.page",
    items: [
      ["topics", "notifications.topics", "notifications.topics.description"],
      ["polls", "notifications.polls", "notifications.polls.description"],
      ["comments", "notifications.comments", "notifications.comments.description"],
      ["pollClosed", "notifications.pollsClosed", "notifications.pollsClosed.description"],
    ],
  },
];

function changed(): void {
  globalThis.dispatchEvent(new Event(NOTIFICATIONS_CHANGED));
}

// The current time, once a minute, so relative times move while the panel is open.
function useMinute(): number {
  const [now, setNow] = useState<number>(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function RelativeTime({ value, now }: Readonly<{ value: number; now: number }>): ReactNode {
  const locale: string = intlLocale();
  return (
    <time dateTime={new Date(value).toISOString()} title={absoluteTime(value, locale)} suppressHydrationWarning>
      {relativeTime(value, locale, now)}
    </time>
  );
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

type LoadState = "loading" | "ready" | "error";
type SaveState = "idle" | "saving" | "saved" | "error";

export interface NotificationCenter {
  snapshot: NotificationSnapshot | null;
  state: LoadState;
  // The error of the last load, for the error state of the list.
  loadError: string;
  // The error of the last action: read state, a group, or the next page.
  error: string;
  filter: NotificationFilter;
  busy: boolean;
  spin: number;
  expanded: Readonly<Record<string, readonly NotificationGroupItem[]>>;
  preferences: NotificationPreferences | null;
  saveState: SaveState;
  saveError: string;
  selectFilter: (filter: NotificationFilter) => void;
  refresh: () => void;
  loadMore: () => void;
  mark: (item: NotificationItem, read: boolean) => Promise<boolean>;
  markAll: () => void;
  toggle: (item: NotificationItem) => void;
  setPreference: (key: PreferenceKey, value: boolean) => void;
}

/** The state of the notification panel. Without `initial`, it loads the list at once. */
export function useNotificationCenter(initial: NotificationSnapshot | null): NotificationCenter {
  const [snapshot, setSnapshot] = useState<NotificationSnapshot | null>(initial);
  const [state, setState] = useState<LoadState>(initial ? "ready" : "loading");
  const [loadError, setLoadError] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [filter, setFilter] = useState<NotificationFilter>("all");
  const [busy, setBusy] = useState<boolean>(false);
  const [spin, setSpin] = useState<number>(0);
  const [expanded, setExpanded] = useState<Readonly<Record<string, readonly NotificationGroupItem[]>>>({});
  const [preferences, setPreferences] = useState<NotificationPreferences | null>(initial?.preferences ?? null);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [saveError, setSaveError] = useState<string>("");
  const request = useRef<AbortController | null>(null);
  const saved = useRef<NotificationPreferences | null>(initial?.preferences ?? null);
  const latest = useRef<NotificationPreferences | null>(initial?.preferences ?? null);
  const saves = useRef<Promise<void>>(Promise.resolve());
  const saveCount = useRef<number>(0);

  const load = useCallback(async (next: NotificationFilter, cursor: string | null): Promise<void> => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const params = new URLSearchParams();
    if (next !== "all") params.set("filter", next);
    if (cursor) params.set("cursor", cursor);
    const query: string = params.size > 0 ? `?${params.toString()}` : "";
    setBusy(true);
    setError("");
    if (!cursor) setLoadError("");
    try {
      const page = await requestJson<NotificationSnapshot>(`/api/notifications${query}`, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setSnapshot((current) => (cursor && current ? appendPage(current, page) : page));
      if (!cursor) setExpanded({});
      setState("ready");
      if (latest.current === null) {
        latest.current = page.preferences;
        saved.current = page.preferences;
        setPreferences(page.preferences);
      }
      changed();
    } catch (error_: unknown) {
      if (controller.signal.aborted) return;
      if (cursor) setError(errorMessage(error_));
      else {
        setLoadError(errorMessage(error_));
        setState("error");
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  }, []);

  // Without a snapshot from the server, the list loads once, when the panel opens.
  useEffect(() => {
    if (!initial) void load("all", null);
    return () => request.current?.abort();
  }, []);

  function selectFilter(next: NotificationFilter): void {
    if (next === filter) return;
    setFilter(next);
    setState("loading");
    void load(next, null);
  }

  function refresh(): void {
    setSpin((value) => value + 1);
    if (state !== "ready") setState("loading");
    void load(filter, null);
  }

  function loadMore(): void {
    if (snapshot?.nextCursor) void load(filter, snapshot.nextCursor);
  }

  async function mark(item: NotificationItem, read: boolean): Promise<boolean> {
    setError("");
    try {
      await postJson("/api/notifications", { action: "read", id: item.id, read });
      setSnapshot((current) => (current ? withRead(current, item.id, read) : current));
      changed();
      return true;
    } catch (error_: unknown) {
      setError(errorMessage(error_));
      return false;
    }
  }

  function markAll(): void {
    setBusy(true);
    setError("");
    postJson("/api/notifications", { action: "readAll" })
      .then(() => {
        setSnapshot((current) => (current ? withAllRead(current) : current));
        changed();
      })
      .catch((error_: unknown) => setError(errorMessage(error_)))
      .finally(() => setBusy(false));
  }

  function toggle(item: NotificationItem): void {
    if (expanded[item.id]) {
      setExpanded(({ [item.id]: _closed, ...rest }) => rest);
      return;
    }
    setError("");
    requestJson<{ items: NotificationGroupItem[] }>(`/api/notifications?group=${encodeURIComponent(item.id)}`)
      .then(async ({ items }) => {
        setExpanded((current) => ({ ...current, [item.id]: items }));
        if (!item.read) await mark(item, true);
      })
      .catch((error_: unknown) => setError(errorMessage(error_)));
  }

  // Each switch saves at once. The saves run in order, so the last change wins; a failed save restores the
  // preferences of the last good save.
  function setPreference(key: PreferenceKey, value: boolean): void {
    if (!latest.current) return;
    const next: NotificationPreferences = { ...latest.current, [key]: value };
    latest.current = next;
    setPreferences(next);
    setSaveState("saving");
    setSaveError("");
    const count: number = ++saveCount.current;
    saves.current = saves.current.then(async (): Promise<void> => {
      try {
        await postJson("/api/notifications", { action: "preferences", ...next });
        saved.current = next;
        if (count === saveCount.current) setSaveState("saved");
      } catch (error_: unknown) {
        if (count !== saveCount.current) return;
        latest.current = saved.current;
        setPreferences(saved.current);
        setSaveState("error");
        setSaveError(errorMessage(error_));
      }
    });
  }

  return {
    snapshot,
    state,
    loadError,
    error,
    filter,
    busy,
    spin,
    expanded,
    preferences,
    saveState,
    saveError,
    selectFilter,
    refresh,
    loadMore,
    mark,
    markAll,
    toggle,
    setPreference,
  };
}

/** The unread count as a badge, with a polite announcement when it changes. */
function UnreadBadge({ count }: Readonly<{ count: number | null }>): ReactNode {
  return (
    <>
      {count !== null && count > 0 && (
        <span className="notification-count" aria-hidden="true">
          {count}
        </span>
      )}
      <span className="sr-only" aria-live="polite">
        {count === null ? "" : t("notifications.unread", { count })}
      </span>
    </>
  );
}

function SettingsButton({
  buttonRef,
  onClick,
}: Readonly<{ buttonRef: RefObject<HTMLButtonElement | null>; onClick: () => void }>): ReactNode {
  return (
    <IconButton
      ref={buttonRef}
      className="notification-settings-button"
      label={t("notifications.settings")}
      icon="settings"
      onClick={onClick}
    />
  );
}

function NotificationSkeleton(): ReactNode {
  return (
    <>
      <p className="sr-only" role="status">
        {t("notifications.loading")}
      </p>
      <ul className="notification-skeleton" aria-hidden="true">
        {[0, 1, 2, 3].map((index: number) => (
          <li key={index}>
            <span className="skeleton-icon" />
            <span className="skeleton-lines">
              <span />
              <span />
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

function NotificationRow({
  item,
  center,
  now,
}: Readonly<{ item: NotificationItem; center: NotificationCenter; now: number }>): ReactNode {
  const navigate = useNavigate();
  const items: readonly NotificationGroupItem[] | undefined = center.expanded[item.id];
  const grouped: boolean = isGrouped(item);
  const label: string = notificationLabel(item);

  function open(event: MouseEvent<HTMLAnchorElement>): void {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || item.read) return;
    event.preventDefault();
    center
      .mark(item, true)
      .then(async (saved: boolean): Promise<void> => {
        if (saved) await navigate(item.href);
      })
      .catch(() => {});
  }

  const content: ReactNode = (
    <>
      <span className="notification-icon" aria-hidden="true">
        <Icon name={notificationIcon(item.kind)} size={18} />
      </span>
      <span className="notification-text">
        <span className="notification-label">{label}</span>
        <span className="notification-meta">
          <RelativeTime value={item.createdAt} now={now} />
        </span>
      </span>
      {!item.read && (
        <span className="notification-dot">
          <span className="sr-only">{t("notifications.unreadItem")}</span>
        </span>
      )}
      {grouped && <Icon name={items ? "chevron-up" : "chevron-down"} size={18} className="notification-chevron" />}
    </>
  );

  return (
    <li className="notification-item" data-unread={!item.read} data-kind={item.kind}>
      <div className="notification-row">
        {grouped ? (
          <button
            type="button"
            className="notification-link"
            aria-expanded={items !== undefined}
            onClick={() => center.toggle(item)}
          >
            {content}
          </button>
        ) : (
          <Link className="notification-link" to={item.href} onClick={open}>
            {content}
          </Link>
        )}
        <IconButton
          className="notification-read-toggle"
          label={t(item.read ? "notifications.markUnread" : "notifications.markRead")}
          icon={item.read ? "mail" : "check"}
          iconSize={18}
          onClick={() => void center.mark(item, !item.read)}
        />
      </div>
      {items && (
        <ul className="notification-group" aria-label={label}>
          {items.length === 0 && <li className="muted">{t("notifications.groupEmpty")}</li>}
          {items.map((entry: NotificationGroupItem) => (
            <li key={entry.id}>
              <Link className="notification-group-link" to={entry.href}>
                <span>
                  {entry.title === null
                    ? t("notifications.item.comment", { name: entry.actor })
                    : t("notifications.item.entry", { title: entry.title, name: entry.actor })}
                </span>
                <RelativeTime value={entry.createdAt} now={now} />
              </Link>
            </li>
          ))}
          <li>
            <Link className="text-link notification-open-page" to={item.href}>
              {t("notifications.openPage")}
            </Link>
          </li>
        </ul>
      )}
    </li>
  );
}

/** The filters, the tools and the list. */
export function NotificationList({ center }: Readonly<{ center: NotificationCenter }>): ReactNode {
  const now: number = useMinute();
  const { snapshot, state } = center;
  const unread: number = snapshot?.unreadCount ?? 0;
  const [emptyTitle, emptyBody] = EMPTY_STATES[center.filter];
  const rows: readonly NotificationItem[] | null = state === "ready" ? (snapshot?.notifications ?? null) : null;
  return (
    <div className="notification-panel">
      <div className="notification-toolbar">
        <div className="notification-filters" role="group" aria-label={t("notifications.filter.label")}>
          {NOTIFICATION_FILTERS.map((value: NotificationFilter) => (
            <button
              key={value}
              type="button"
              aria-pressed={center.filter === value}
              className={center.filter === value ? "active" : ""}
              onClick={() => center.selectFilter(value)}
            >
              {t(FILTER_LABELS[value])}
              {value === "unread" && unread > 0 && <span className="notification-filter-count">{unread}</span>}
            </button>
          ))}
        </div>
        <div className="notification-tools">
          <IconButton
            label={t("notifications.refresh")}
            icon="refresh"
            iconSize={18}
            spin={center.spin}
            disabled={center.busy}
            onClick={center.refresh}
          />
          <button
            type="button"
            className="notification-mark-all"
            disabled={center.busy || unread === 0}
            onClick={center.markAll}
          >
            <Icon name="check-all" size={18} />
            {t("notifications.markAllRead")}
          </button>
        </div>
      </div>
      <p role="alert" className="form-error">
        {center.error}
      </p>
      {state === "loading" && <NotificationSkeleton />}
      {state === "error" && (
        <div className="notification-state" role="alert">
          <Icon name="warning" size={40} />
          <p className="notification-state-title">{t("notifications.error.title")}</p>
          <p>{center.loadError}</p>
          <button type="button" onClick={center.refresh}>
            <Icon name="refresh" size={18} />
            {t("notifications.error.retry")}
          </button>
        </div>
      )}
      {rows?.length === 0 && (
        <div className="notification-state">
          <Icon name="bell" size={40} />
          <p className="notification-state-title">{t(emptyTitle)}</p>
          <p>{t(emptyBody)}</p>
        </div>
      )}
      {rows && rows.length > 0 && (
        <ul className="notification-list" aria-busy={center.busy}>
          {rows.map((item: NotificationItem) => (
            <NotificationRow key={item.id} item={item} center={center} now={now} />
          ))}
        </ul>
      )}
      {state === "ready" && snapshot?.nextCursor && (
        <button type="button" className="load-more" disabled={center.busy} onClick={center.loadMore}>
          {t("notifications.loadMore")}
        </button>
      )}
    </div>
  );
}

function saveText(center: NotificationCenter): string {
  if (center.saveState === "saving") return t("notifications.saving");
  if (center.saveState === "saved") return t("notifications.saved");
  if (center.saveState === "error") return center.saveError;
  return "";
}

/** The preference switches. Each change saves at once. */
export function NotificationSettings({ center }: Readonly<{ center: NotificationCenter }>): ReactNode {
  const id: string = useId();
  const { preferences } = center;
  if (!preferences) return <NotificationSkeleton />;
  return (
    <div className="notification-settings">
      <p className="muted">{t("notifications.settings.intro")}</p>
      {PREFERENCE_GROUPS.map((group) => (
        <fieldset className="notification-switches" key={group.legend}>
          <legend>{t(group.legend)}</legend>
          {group.items.map(([key, label, description]) => (
            <label className="notification-switch" key={key}>
              <span className="notification-switch-text">
                <span id={`${id}-${key}`} className="notification-switch-label">
                  {t(label)}
                </span>
                <span id={`${id}-${key}-description`} className="notification-switch-description">
                  {t(description)}
                </span>
              </span>
              <input
                type="checkbox"
                role="switch"
                checked={preferences[key]}
                aria-checked={preferences[key]}
                aria-labelledby={`${id}-${key}`}
                aria-describedby={`${id}-${key}-description`}
                onChange={(event) => center.setPreference(key, event.currentTarget.checked)}
              />
              <span className="switch-track" aria-hidden="true" />
            </label>
          ))}
        </fieldset>
      ))}
      <output className="notification-save-status" data-state={center.saveState}>
        {center.saveState === "saved" && <Icon name="check" size={16} />}
        {saveText(center)}
      </output>
      <p className="notification-delivery">{t("notifications.delivery")}</p>
    </div>
  );
}

type View = "list" | "settings";

// Moves focus when the view changes: to the heading of the settings, or back to the settings button.
function useViewFocus(
  view: View,
  heading: () => HTMLElement | null | undefined,
  button: RefObject<HTMLButtonElement | null>,
): void {
  const previous = useRef<View>(view);
  useEffect(() => {
    // Only a change of view moves focus, also when strict mode runs the effect twice.
    if (previous.current === view) return;
    previous.current = view;
    if (view === "settings") heading()?.focus();
    else button.current?.focus();
  }, [view]);
}

// The notifications of the account in a panel over the current page: at the right side on a wide screen, the full
// screen on a phone.
export function NotificationsDialog({ onClose }: Readonly<{ onClose: () => void }>): ReactNode {
  const center = useNotificationCenter(null);
  const [view, setView] = useState<View>("list");
  const button = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useViewFocus(view, () => body.current?.closest<HTMLElement>(".sheet")?.querySelector<HTMLElement>("h2"), button);
  return (
    <Sheet
      open
      name="notifications"
      className="notification-sheet"
      title={view === "list" ? t("notifications.title") : t("notifications.settings")}
      onBack={view === "settings" ? () => setView("list") : undefined}
      headActions={
        view === "list" ? (
          <>
            <UnreadBadge count={center.snapshot?.unreadCount ?? null} />
            <SettingsButton buttonRef={button} onClick={() => setView("settings")} />
          </>
        ) : undefined
      }
      onOpenChange={(open: boolean) => {
        if (!open) onClose();
      }}
    >
      <div ref={body} className="notification-view">
        {view === "list" ? <NotificationList center={center} /> : <NotificationSettings center={center} />}
      </div>
    </Sheet>
  );
}

/** The notifications page: the same panel as the dialog, with its own heading. */
export function Notifications({ initial }: Readonly<{ initial: NotificationSnapshot }>): ReactNode {
  const center = useNotificationCenter(initial);
  const [view, setView] = useState<View>("list");
  const button = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useViewFocus(view, () => heading.current, button);
  return (
    <section className="info-card notification-page-card" aria-labelledby="notifications-heading">
      <div className="notification-page-head">
        {view === "settings" && (
          <button type="button" className="back-step" onClick={() => setView("list")}>
            <Icon name="chevron-left" size={18} />
            {t("dialog.back")}
          </button>
        )}
        <h1 id="notifications-heading" ref={heading} tabIndex={-1}>
          {view === "list" ? t("notifications.title") : t("notifications.settings")}
        </h1>
        {view === "list" && (
          <>
            <UnreadBadge count={center.snapshot?.unreadCount ?? null} />
            <SettingsButton buttonRef={button} onClick={() => setView("settings")} />
          </>
        )}
      </div>
      {view === "list" ? <NotificationList center={center} /> : <NotificationSettings center={center} />}
    </section>
  );
}

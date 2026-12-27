import {
  type Dispatch,
  type SetStateAction,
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
  type NotificationSwitches,
} from "../types";
import { detached } from "../lib/detached";
import {
  appendPage,
  EMPTY_STATES,
  ReadGate,
  FILTER_LABELS,
  isGrouped,
  notificationIcon,
  notificationLabel,
  hasRow,
  listToReload,
  withAllRead,
  withRead,
} from "../lib/notification-kinds";
import { absoluteTime, relativeTime } from "../lib/relative-time";
import { dialogHref, type DialogState } from "./account/dialog-route";
import { errorMessage, postJson, requestJson } from "./api";
import { browserPushState, disableBrowserPush, enableBrowserPush, type BrowserPushState } from "./browser-push";
import { Icon } from "./ui/icon";
import { IconButton } from "./ui/icon-button";
import { Sheet } from "./ui/sheet";

const NOTIFICATIONS_CHANGED = "notifications-changed";

type PreferenceKey = keyof NotificationSwitches;
// The channels that copy an in-app notification.
type CopyChannel = "push" | "email";
type Channel = "app" | CopyChannel;

const COPY_LABELS: Readonly<Record<CopyChannel, MessageId>> = {
  push: "notifications.push",
  email: "notifications.email",
};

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
  // "Mark all as read" runs: the read buttons of the rows wait.
  readLocked: boolean;
  // A row changes its read state: "Mark all as read" waits.
  rowsBusy: boolean;
  // The read change of this row waits for the server: its read button waits.
  saving: (id: string) => boolean;
  preferences: NotificationPreferences | null;
  // The public key for browser push. Null when the server sends no push.
  pushKey: string | null;
  // The address of the email digest. Null when the server sends none to this account.
  emailTo: string | null;
  saveState: SaveState;
  saveError: string;
  selectFilter: (filter: NotificationFilter) => void;
  refresh: () => void;
  loadMore: () => void;
  mark: (item: NotificationItem, read: boolean, keepRow?: boolean) => Promise<boolean>;
  markAll: () => void;
  toggle: (item: NotificationItem) => void;
  setPreference: (key: PreferenceKey, value: boolean, channel: Channel) => void;
  setEmailDaily: (daily: boolean) => void;
}

function notificationsUrl(filter: NotificationFilter, cursor: string | null): string {
  const params = new URLSearchParams();
  if (filter !== "all") params.set("filter", filter);
  if (cursor) params.set("cursor", cursor);
  return params.size > 0 ? `/api/notifications?${params.toString()}` : "/api/notifications";
}

interface PreferenceSaver {
  preferences: NotificationPreferences | null;
  saveState: SaveState;
  saveError: string;
  setPreference: (key: PreferenceKey, value: boolean, channel: Channel) => void;
  setEmailDaily: (daily: boolean) => void;
  // Takes the preferences of the first loaded snapshot.
  receive: (preferences: NotificationPreferences) => void;
}

// Each switch saves at once. The saves run in order, so the last change wins. A failed save restores the
// preferences of the last good save.
function usePreferenceSaver(initial: NotificationPreferences | null): PreferenceSaver {
  const [preferences, setPreferences] = useState<NotificationPreferences | null>(initial);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [saveError, setSaveError] = useState<string>("");
  const saved = useRef<NotificationPreferences | null>(initial);
  const latest = useRef<NotificationPreferences | null>(initial);
  const saves = useRef<Promise<void>>(Promise.resolve());
  const saveCount = useRef<number>(0);

  const receive = useCallback((value: NotificationPreferences): void => {
    if (latest.current !== null) return;
    latest.current = value;
    saved.current = value;
    setPreferences(value);
  }, []);

  // A push and an email copy an in-app notification: an in-app switch that goes off takes their switches with it.
  function setPreference(key: PreferenceKey, value: boolean, channel: Channel): void {
    save((current) =>
      channel === "app"
        ? {
            ...current,
            [key]: value,
            push: { ...current.push, [key]: value && current.push[key] },
            email: { ...current.email, [key]: value && current.email[key] },
          }
        : { ...current, [channel]: { ...current[channel], [key]: value } },
    );
  }

  function save(change: (current: NotificationPreferences) => NotificationPreferences): void {
    const current: NotificationPreferences | null = latest.current;
    if (!current) return;
    const next: NotificationPreferences = change(current);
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

  const setEmailDaily = (emailDaily: boolean): void => save((current) => ({ ...current, emailDaily }));

  return { preferences, saveState, saveError, setPreference, setEmailDaily, receive };
}

type SetSnapshot = Dispatch<SetStateAction<NotificationSnapshot | null>>;

interface ReadChanges {
  mark: (item: NotificationItem, read: boolean, keepRow?: boolean) => Promise<boolean>;
  markAll: () => void;
  readLocked: boolean;
  rowsBusy: boolean;
  saving: (id: string) => boolean;
}

// The read changes of rows and "Mark all as read". A ReadGate keeps them apart, so the final state matches the server.
function useReadChanges(
  snapshot: NotificationSnapshot | null,
  setSnapshot: SetSnapshot,
  setError: (error: string) => void,
  listFilter: RefObject<NotificationFilter>,
  gate: RefObject<ReadGate>,
  reload: () => void,
): ReadChanges {
  const [bulk, setBulk] = useState<boolean>(false);
  const [pending, setPending] = useState<readonly string[]>([]);
  // The list on screen when a read change ends, not when it starts.
  const shown = useRef<NotificationSnapshot | null>(snapshot);
  useEffect(() => {
    shown.current = snapshot;
  }, [snapshot]);

  // `keepRow`: an opened group stays in the Unread list. During "Mark all as read" a row change does not start;
  // the bulk change reads the row anyway.
  async function mark(item: NotificationItem, read: boolean, keepRow = false): Promise<boolean> {
    if (!gate.current.startRow(item.id)) return read;
    setPending((ids) => [...ids, item.id]);
    setError("");
    try {
      await postJson("/api/notifications", { action: "read", id: item.id, read });
      const of: NotificationFilter = keepRow ? "all" : listFilter.current;
      gate.current.noteSaved();
      // A filter change can load a list without the row before the change is saved: ask for that list again.
      if (hasRow(shown.current, item.id))
        setSnapshot((current) => (current ? withRead(current, item.id, read, of) : current));
      else reload();
      changed();
      return true;
    } catch (error_: unknown) {
      setError(errorMessage(error_));
      return false;
    } finally {
      gate.current.endRow(item.id);
      setPending((ids) => ids.filter((id) => id !== item.id));
    }
  }

  function markAll(): void {
    if (!gate.current.startBulk()) return;
    setBulk(true);
    setError("");
    postJson("/api/notifications", { action: "readAll" })
      .then(() => {
        setSnapshot((current) => (current ? withAllRead(current, listFilter.current) : current));
        gate.current.noteSaved();
        changed();
      })
      .catch((error_: unknown) => setError(errorMessage(error_)))
      .finally(() => {
        gate.current.endBulk();
        setBulk(false);
      });
  }

  return {
    mark,
    markAll,
    readLocked: bulk,
    rowsBusy: pending.length > 0,
    saving: (id: string) => pending.includes(id),
  };
}

/** The state of the notification panel. Without `initial`, it loads the list at once. */
export function useNotificationCenter(initial: NotificationSnapshot | null): NotificationCenter {
  const [snapshot, setSnapshot] = useState<NotificationSnapshot | null>(initial);
  const [state, setState] = useState<LoadState>(initial ? "ready" : "loading");
  const [loadError, setLoadError] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [filter, setFilter] = useState<NotificationFilter>("all");
  const [busy, setBusy] = useState<boolean>(initial === null);
  const [spin, setSpin] = useState<number>(0);
  const [expanded, setExpanded] = useState<Readonly<Record<string, readonly NotificationGroupItem[]>>>({});
  const saver = usePreferenceSaver(initial?.preferences ?? null);
  const receivePreferences = saver.receive;
  const request = useRef<AbortController | null>(null);
  // The filter of the rows on screen. A read change that ends after a filter change updates the list it finds.
  const listFilter = useRef<NotificationFilter>("all");
  // The filter of the last list request. It can differ from `listFilter` while that request runs.
  const requested = useRef<NotificationFilter>("all");
  // True while the running list request asks for a next page.
  const pageRunning = useRef<boolean>(false);
  const gate = useRef<ReadGate>(new ReadGate());
  const reads = useReadChanges(snapshot, setSnapshot, setError, listFilter, gate, () => {
    const next: NotificationFilter | null = listToReload(
      requested.current,
      request.current !== null && !pageRunning.current,
    );
    if (next) load(next, null, true);
  });
  const { mark } = reads;

  const receive = useCallback(
    (controller: AbortController, page: NotificationSnapshot, cursor: string | null, of: NotificationFilter): void => {
      if (controller.signal.aborted) return;
      setSnapshot((current) => (cursor && current ? appendPage(current, page) : page));
      if (!cursor) {
        listFilter.current = of;
        setExpanded({});
      }
      setState("ready");
      receivePreferences(page.preferences);
      changed();
    },
    [receivePreferences],
  );

  // `inline`: the rows stay on screen and the error shows above them, so a failed refresh or next page loses nothing.
  const reject = useCallback((controller: AbortController, failure: unknown, inline: boolean): void => {
    if (controller.signal.aborted) return;
    if (inline) setError(errorMessage(failure));
    else {
      setLoadError(errorMessage(failure));
      setState("error");
    }
  }, []);

  const finish = useCallback((controller: AbortController): void => {
    if (request.current !== controller) return;
    request.current = null;
    setBusy(false);
  }, []);

  // Without a snapshot from the server, the list loads once, when the panel opens.
  useEffect(() => {
    if (initial) return undefined;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    requestJson<NotificationSnapshot>(notificationsUrl("all", null), { signal: controller.signal })
      .then((page) => receive(controller, page, null, "all"))
      .catch((error_: unknown) => reject(controller, error_, false))
      .finally(() => finish(controller));
    return () => controller.abort();
  }, [initial, receive, reject, finish]);

  function load(next: NotificationFilter, cursor: string | null, keep = false): void {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    if (!cursor) setLoadError("");
    if (!cursor) requested.current = next;
    pageRunning.current = cursor !== null;
    const since: number = gate.current.changes;
    requestJson<NotificationSnapshot>(notificationsUrl(next, cursor), { signal: controller.signal })
      // A read change saved while the request ran makes the response stale: ask again rather than undo the change.
      .then((page) => (gate.current.stale(since) ? load(next, cursor, keep) : receive(controller, page, cursor, next)))
      .catch((error_: unknown) => reject(controller, error_, Boolean(cursor) || keep))
      .finally(() => finish(controller));
  }

  function selectFilter(next: NotificationFilter): void {
    if (next === filter) return;
    setFilter(next);
    setState("loading");
    load(next, null);
  }

  function refresh(): void {
    setSpin((value) => value + 1);
    if (state !== "ready") setState("loading");
    load(filter, null, state === "ready");
  }

  function loadMore(): void {
    if (snapshot?.nextCursor) load(filter, snapshot.nextCursor);
  }

  function toggle(item: NotificationItem): void {
    if (expanded[item.id]) {
      setExpanded(({ [item.id]: _closed, ...rest }) => rest);
      return;
    }
    setError("");
    // A read change of the row while its items load wins: the group does not mark the row read after it.
    const since: number = gate.current.rowChanges(item.id);
    requestJson<{ items: NotificationGroupItem[] }>(`/api/notifications?group=${encodeURIComponent(item.id)}`)
      .then(async ({ items }) => {
        setExpanded((current) => ({ ...current, [item.id]: items }));
        if (!item.read && gate.current.rowChanges(item.id) === since) await mark(item, true, true);
      })
      .catch((error_: unknown) => setError(errorMessage(error_)));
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
    readLocked: reads.readLocked,
    rowsBusy: reads.rowsBusy,
    saving: reads.saving,
    preferences: saver.preferences,
    pushKey: snapshot?.pushKey ?? null,
    emailTo: snapshot?.emailTo ?? null,
    saveState: saver.saveState,
    saveError: saver.saveError,
    selectFilter,
    refresh,
    loadMore,
    mark,
    markAll: reads.markAll,
    toggle,
    setPreference: saver.setPreference,
    setEmailDaily: saver.setEmailDaily,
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
      <output className="sr-only">{t("notifications.loading")}</output>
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
          disabled={center.readLocked || center.saving(item.id)}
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
        <fieldset className="notification-filters">
          <legend className="sr-only">{t("notifications.filter.label")}</legend>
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
        </fieldset>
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
            disabled={center.busy || center.readLocked || center.rowsBusy || unread === 0}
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

const PUSH_STATUS: Readonly<Record<BrowserPushState, MessageId>> = {
  unsupported: "notifications.pushUnsupported",
  denied: "notifications.pushDenied",
  off: "notifications.pushOff",
  on: "notifications.pushOn",
};

/** The browser push state of this browser, with the button that turns push on or off here. */
function BrowserPush({ pushKey }: Readonly<{ pushKey: string }>): ReactNode {
  // Null until this browser answers.
  const [push, setPush] = useState<BrowserPushState | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string>("");

  useEffect(() => {
    browserPushState(pushKey)
      .then(setPush)
      .catch((error_: unknown) => setError(errorMessage(error_)));
  }, [pushKey]);

  function toggle(): void {
    setBusy(true);
    setError("");
    const next: Promise<BrowserPushState> =
      push === "on" ? disableBrowserPush().then((): BrowserPushState => "off") : enableBrowserPush(pushKey);
    next
      .then(setPush)
      .catch((error_: unknown) => setError(errorMessage(error_)))
      .finally(() => setBusy(false));
  }

  return (
    <div className="notification-push">
      {push && <output>{t(PUSH_STATUS[push])}</output>}
      {(push === "on" || push === "off") && (
        <button type="button" className="small-button" disabled={busy} onClick={toggle}>
          {t(push === "on" ? "notifications.pushDisable" : "notifications.pushEnable")}
        </button>
      )}
      <p role="alert" className="form-error">
        {error}
      </p>
    </div>
  );
}

function PreferenceSwitch({
  checked,
  disabled = false,
  labelledBy,
  describedBy,
  onChange,
}: Readonly<{
  checked: boolean;
  disabled?: boolean;
  labelledBy: string;
  describedBy: string;
  onChange: (value: boolean) => void;
}>): ReactNode {
  return (
    <label>
      <input
        type="checkbox"
        role="switch"
        checked={checked}
        aria-checked={checked}
        disabled={disabled}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
      <span className="switch-track" aria-hidden="true" />
    </label>
  );
}

/** How often the email digest comes. */
function EmailFrequency({
  daily,
  onChange,
}: Readonly<{ daily: boolean; onChange: (daily: boolean) => void }>): ReactNode {
  const name: string = useId();
  return (
    <fieldset className="notification-frequency">
      <legend>{t("notifications.emailFrequency")}</legend>
      {[false, true].map((value) => (
        <label key={String(value)}>
          <input type="radio" name={name} checked={daily === value} onChange={() => onChange(value)} />
          {t(value ? "notifications.emailDaily" : "notifications.emailWeekly")}
        </label>
      ))}
    </fieldset>
  );
}

/** The preference switches: in app, and browser push and email when the server sends them. Each change saves at once. */
export function NotificationSettings({ center }: Readonly<{ center: NotificationCenter }>): ReactNode {
  const id: string = useId();
  const { preferences, pushKey, emailTo } = center;
  if (!preferences) return <NotificationSkeleton />;
  const copies: CopyChannel[] = [...(pushKey ? (["push"] as const) : []), ...(emailTo ? (["email"] as const) : [])];
  return (
    <div className="notification-settings">
      <p className="muted">{t("notifications.settings.intro")}</p>
      {pushKey && <p className="muted">{t("notifications.pushHelp")}</p>}
      {emailTo && <p className="muted">{t("notifications.emailHelp", { email: emailTo })}</p>}
      <span hidden id={`${id}-app`}>
        {t("notifications.inApp")}
      </span>
      {copies.map((channel) => (
        <span hidden key={channel} id={`${id}-${channel}`}>
          {t(COPY_LABELS[channel])}
        </span>
      ))}
      {PREFERENCE_GROUPS.map((group) => (
        <fieldset className="notification-switches" data-channels={copies.length + 1} key={group.legend}>
          <legend>{t(group.legend)}</legend>
          <div className="notification-switch-columns" aria-hidden="true">
            <span>{t("notifications.inApp")}</span>
            {copies.map((channel) => (
              <span key={channel}>{t(COPY_LABELS[channel])}</span>
            ))}
          </div>
          {group.items.map(([key, label, description]) => (
            <div className="notification-switch" key={key}>
              <span className="notification-switch-text">
                <span id={`${id}-${key}`} className="notification-switch-label">
                  {t(label)}
                </span>
                <span id={`${id}-${key}-description`} className="notification-switch-description">
                  {t(description)}
                </span>
              </span>
              <span className="notification-switch-controls">
                <PreferenceSwitch
                  checked={preferences[key]}
                  labelledBy={`${id}-${key} ${id}-app`}
                  describedBy={`${id}-${key}-description`}
                  onChange={(value) => center.setPreference(key, value, "app")}
                />
                {copies.map((channel) => (
                  <PreferenceSwitch
                    key={channel}
                    checked={preferences[channel][key]}
                    disabled={!preferences[key]}
                    labelledBy={`${id}-${key} ${id}-${channel}`}
                    describedBy={`${id}-${key}-description`}
                    onChange={(value) => center.setPreference(key, value, channel)}
                  />
                ))}
              </span>
            </div>
          ))}
        </fieldset>
      ))}
      {emailTo && <EmailFrequency daily={preferences.emailDaily} onChange={center.setEmailDaily} />}
      <output className="notification-save-status" data-state={center.saveState}>
        {center.saveState === "saved" && <Icon name="check" size={16} />}
        {saveText(center)}
      </output>
      {pushKey && <BrowserPush pushKey={pushKey} />}
      <p className="notification-delivery">{t("notifications.delivery")}</p>
    </div>
  );
}

type View = "list" | "settings";

// Moves focus when the view changes: to the heading of the settings, or back to the settings button.
function useViewFocus(
  view: View,
  heading: () => HTMLElement | null | undefined,
  button: () => HTMLElement | null | undefined,
): void {
  const previous = useRef<View>(view);
  useEffect(() => {
    // Only a change of view moves focus, also when strict mode runs the effect twice.
    if (previous.current === view) return;
    previous.current = view;
    if (view === "settings") heading()?.focus();
    else button()?.focus();
  }, [view, heading, button]);
}

// The notifications of the account in a panel over the current page: at the right side on a wide screen, the full
// screen on a phone.
export function NotificationsDialog({ onClose }: Readonly<{ onClose: () => void }>): ReactNode {
  const center = useNotificationCenter(null);
  const [view, setView] = useState<View>("list");
  const button = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useViewFocus(
    view,
    () => body.current?.closest<HTMLElement>(".sheet")?.querySelector<HTMLElement>("h2"),
    () => button.current,
  );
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
export function Notifications({
  initial,
  initialView = "list",
}: Readonly<{ initial: NotificationSnapshot; initialView?: View }>): ReactNode {
  const center = useNotificationCenter(initial);
  const [view, setView] = useState<View>(initialView);
  const button = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useViewFocus(
    view,
    () => heading.current,
    () => button.current,
  );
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

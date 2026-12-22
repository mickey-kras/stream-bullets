import { useEffect, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Form, Link, useRevalidator } from "react-router";
import type {
  AdminPerson,
  PageAction,
  ReportGroup,
  ReportGroupFilter,
  ReportGroupList,
  ReportItem,
  ReportItemList,
  ReportReason,
  ReportTranslation,
} from "../../types";
import { getLocale, t, tn, type MessageId } from "../../i18n";
import { TranslatedFrom } from "../translated-from";
import { EmptyState } from "../common";
import { Avatar, StreamerLogo } from "../ui/avatar";
import { DialogActions } from "../ui/dialog";
import { Icon } from "../ui/icon";
import { Sheet } from "../ui/sheet";
import { DateTime } from "../waitlist";
import { AuthorSheet, authorActionIcon, authorActionLabel, type AuthorAction, type AuthorTarget } from "./author-sheet";
import { actionIcon, actionLabel, ModerateSheet, pageActions, type ModeratedPage } from "./moderate-sheet";
import { StatusBadge } from "./streamer-pages";
import { adminRequest, errorText } from "./webauthn";

// Deduplicate reports by item, group by page; optional author view.

export const reportFilters: { value: ReportGroupFilter; label: MessageId }[] = [
  { value: "open", label: "admin.reports.open" },
  { value: "resolved", label: "admin.reports.resolved" },
  { value: "all", label: "admin.reports.all" },
];

const shortReasons: Record<ReportReason, MessageId> = {
  illegal: "admin.reports.reason.illegal",
  harassment: "admin.reports.reason.harassment",
  spam: "admin.reports.reason.spam",
  privacy: "admin.reports.reason.privacy",
  other: "admin.reports.reason.other",
};

function ReasonChips({ reasons }: Readonly<{ reasons: { reason: ReportReason; count: number }[] }>): ReactNode {
  return (
    <div className="reason-chips">
      {reasons.map((item) => (
        <span key={item.reason} className="reason-chip">
          {t("admin.reports.reasonCount", { reason: t(shortReasons[item.reason]), count: item.count })}
        </span>
      ))}
    </div>
  );
}

function appendReportItems(current: ReportItemList | null, more: ReportItemList): ReportItemList {
  if (!current) return more;
  const seen = new Set(current.items.map(itemKey));
  return { ...more, items: [...current.items, ...more.items.filter((item) => !seen.has(itemKey(item)))] };
}

function LoadMore({
  busy,
  label,
  onLoad,
}: Readonly<{ busy: boolean; label: MessageId; onLoad: () => Promise<void> }>): ReactNode {
  return (
    <button
      type="button"
      className="load-more"
      disabled={busy}
      onClick={() => {
        void onLoad();
      }}
    >
      {busy ? t("account.loading") : t(label)}
    </button>
  );
}

function itemKey(item: ReportItem): string {
  return `${item.targetKind}:${item.targetId}`;
}

function personName(person: AdminPerson | null): string {
  return person?.name ?? t("admin.deletedAccount");
}

type Pending = { item: ReportItem; action: "remove" | "dismiss" } | null;
type AuthorPending = { item: ReportItem; action: AuthorAction };

// The page actions say "page" in their names: they never act on one author.
const pageActionLabels: Record<PageAction, MessageId> = {
  freeze: "admin.reports.freezePage",
  unfreeze: "admin.reports.unfreezePage",
  suspend: "admin.reports.suspendPage",
  unsuspend: "admin.reports.unsuspendPage",
};

interface LoadedTranslation {
  key: string;
  value: ReportTranslation | null;
}

// The snapshot that the card shows: the first listed report and its text.
function snapshotKey(item: ReportItem): string {
  return `${item.reports.at(0)?.id ?? ""}\n${item.snapshot}`;
}

/**
 * The translation to show. A translation from the list wins, also an explicit null. A loaded translation counts only
 * for the snapshot it was loaded for.
 */
export function shownTranslation(item: ReportItem, loaded: LoadedTranslation | undefined): ReportTranslation | null {
  if (item.translation !== undefined) return item.translation;
  return loaded?.key === snapshotKey(item) ? loaded.value : null;
}

/**
 * The snapshot in the language of the admin. The list gives a stored translation. Without one, the card asks the
 * server one time; the server uses the stored translation of the content or translates the snapshot.
 */
function useReportTranslation(item: ReportItem): ReportTranslation | null {
  const [loaded, setLoaded] = useState<LoadedTranslation | undefined>(undefined);
  const missing: boolean = item.translation === undefined && item.author !== null;
  // The card shows the snapshot of the first listed report; translate that exact text.
  const reportId: string | undefined = item.reports.at(0)?.id;
  const key: string = snapshotKey(item);
  useEffect((): (() => void) | undefined => {
    if (!missing) return undefined;
    let current = true;
    adminRequest<{ translation: ReportTranslation | null }>("/api/admin/reports/translation", "POST", {
      targetKind: item.targetKind,
      targetId: item.targetId,
      reportId,
      locale: getLocale(),
    }).then(
      (result): void => {
        if (current) setLoaded({ key, value: result.translation });
      },
      // Without a translation, the card shows the original text.
      (): void => {
        if (current) setLoaded({ key, value: null });
      },
    );
    return (): void => {
      current = false;
    };
  }, [missing, item.targetKind, item.targetId, reportId, key]);
  return shownTranslation(item, loaded);
}

/** The reported text, translated when a translation exists, with "Translated from X · Show original". */
function ReportText({ item }: Readonly<{ item: ReportItem }>): ReactNode {
  const translation: ReportTranslation | null = useReportTranslation(item);
  const [original, setOriginal] = useState<boolean>(false);
  const shown: string = translation && !original ? translation.text : item.snapshot;
  return (
    <div className="report-text">
      <blockquote className="report-snapshot" dir="auto">
        {shown}
      </blockquote>
      {translation && (
        <p className="comment-translation">
          {!original && <TranslatedFrom from={translation.from} />}
          <button type="button" aria-pressed={original} onClick={() => setOriginal((value: boolean) => !value)}>
            <Icon name="translate" size={16} />
            {original ? t("discussion.showTranslation") : t("discussion.showOriginal")}
          </button>
        </p>
      )}
    </div>
  );
}

/** The author of a reported item: picture, name, a link to the page of the author, and the moderation state. */
function AuthorLine({ item, kind }: Readonly<{ item: ReportItem; kind: string }>): ReactNode {
  const state = item.authorState;
  return (
    <span className="person report-author">
      <Avatar url={item.author?.avatar ?? null} preset={item.author?.avatarPreset ?? null} className="avatar-40" />
      <span className="report-author-text">
        <span className="report-author-name">
          {state?.handle ? (
            <Link className="text-link" to={`/@${state.handle}`}>
              <bdi>{personName(item.author)}</bdi>
            </Link>
          ) : (
            <strong>
              <bdi>{personName(item.author)}</bdi>
            </strong>
          )}
          <span className="muted"> · {kind}</span>
        </span>
        {state && (state.blocked || state.restricted || state.pageOwner || state.admin) && (
          <span className="author-badges">
            {state.pageOwner && <span className="author-badge">{t("admin.author.pageOwner")}</span>}
            {state.admin && <span className="author-badge">{t("admin.author.isAdmin")}</span>}
            {state.blocked && <span className="author-badge warn">{t("admin.author.blockedBadge")}</span>}
            {state.restricted && <span className="author-badge warn">{t("admin.author.restrictedBadge")}</span>}
          </span>
        )}
      </span>
    </span>
  );
}

/** The actions on the author: block on this page and restrict the account. Admins and deleted accounts have none. */
export function authorActions(item: ReportItem): AuthorAction[] {
  const state = item.authorState;
  if (!state || !item.author?.id || state.admin) return [];
  const actions: AuthorAction[] = [];
  if (!state.pageOwner) actions.push(state.blocked ? "unblock" : "block");
  actions.push(state.restricted ? "lift" : "restrict");
  return actions;
}

export function ItemRow({
  item,
  handle,
  busy,
  onResolve,
  onAuthor,
}: Readonly<{
  item: ReportItem;
  handle: string | null;
  busy: boolean;
  onResolve: (pending: Pending) => void;
  onAuthor: (pending: AuthorPending) => void;
}>): ReactNode {
  const kind = t(item.targetKind === "entry" ? "admin.reports.kindEntry" : "admin.reports.kindComment");
  const newest = Math.max(...item.reports.map((report) => report.createdAt));
  const author = authorActions(item);
  return (
    <li className="report-item" data-item={itemKey(item)} tabIndex={-1}>
      <div className="report-item-head">
        <AuthorLine item={item} kind={kind} />
        <span className="reported-by">
          <Icon name="flag" size={16} />
          {tn("admin.reports.reportedBy", item.reportCount)}
        </span>
      </div>
      <ReportText item={item} />
      <div className="report-item-meta">
        <ReasonChips reasons={item.reasons} />
        <p className="muted reporters">
          {item.reports
            .map((report) => `${personName(report.reporter)} (${t(shortReasons[report.reason])})`)
            .join(", ")}
          {item.reportCount > item.reports.length &&
            `, ${t("admin.reports.moreReporters", { count: item.reportCount - item.reports.length })}`}
          {" · "}
          {t("admin.reports.newest")} <DateTime time={newest} />
        </p>
        {item.entryId && handle && (
          <Link className="text-link" to={`/@${handle}?entry=${item.entryId}`}>
            <Icon name="external" size={16} />
            {t("admin.reports.context")}
          </Link>
        )}
      </div>
      {item.reports
        .filter((report) => report.details)
        .map((report) => (
          <p key={report.id} className="application-note">
            {t("admin.reports.details", { name: personName(report.reporter), details: report.details })}
          </p>
        ))}
      <div className="report-item-actions">
        {item.status === "open" ? (
          <fieldset className="action-row" aria-label={t("admin.reports.itemActions", { kind })}>
            <span className="action-row-label">{t("admin.reports.thisItem")}</span>
            <button type="button" disabled={busy} onClick={() => onResolve({ item, action: "remove" })}>
              <Icon name="trash" size={18} />
              {t("admin.reports.remove")}
            </button>
            <button
              type="button"
              disabled={busy}
              aria-label={t("admin.reports.dismissLabel", { kind })}
              onClick={() => onResolve({ item, action: "dismiss" })}
            >
              <Icon name="check" size={18} />
              {t("admin.reports.dismiss")}
            </button>
          </fieldset>
        ) : (
          <p className="resolved-line">
            <Icon name={item.status === "actioned" ? "trash" : "check"} size={16} />
            {t(item.status === "actioned" ? "admin.reports.removed" : "admin.reports.dismissed")}
            {item.resolvedAt !== null && (
              <>
                {" · "}
                <DateTime time={item.resolvedAt} />
              </>
            )}
          </p>
        )}
        {author.length > 0 && (
          <fieldset
            className="action-row"
            aria-label={t("admin.reports.authorActions", { name: personName(item.author) })}
          >
            <span className="action-row-label">{t("admin.reports.theAuthor")}</span>
            {author.map((action: AuthorAction) => (
              <button
                key={action}
                type="button"
                className={action === "block" || action === "restrict" ? "danger-outline" : ""}
                disabled={busy}
                aria-label={`${authorActionLabel(action)}: ${personName(item.author)}`}
                onClick={() => onAuthor({ item, action })}
              >
                <Icon name={authorActionIcon(action)} size={18} />
                {authorActionLabel(action)}
              </button>
            ))}
          </fieldset>
        )}
      </div>
    </li>
  );
}

function ItemList({
  items,
  byAuthor,
  handle,
  busy,
  onResolve,
  onAuthor,
}: Readonly<{
  items: ReportItem[];
  byAuthor: boolean;
  handle: string | null;
  busy: boolean;
  onResolve: (pending: Pending) => void;
  onAuthor: (pending: AuthorPending) => void;
}>): ReactNode {
  const row = (item: ReportItem): ReactNode => (
    <ItemRow key={itemKey(item)} item={item} handle={handle} busy={busy} onResolve={onResolve} onAuthor={onAuthor} />
  );
  if (items.length === 0) return <p className="muted">{t("admin.reports.nothingInFilter")}</p>;
  if (!byAuthor) return <ul className="report-items">{items.map(row)}</ul>;
  const authors = new Map<string, ReportItem[]>();
  for (const item of items) {
    const key = item.author?.id ?? "";
    authors.set(key, [...(authors.get(key) ?? []), item]);
  }
  return (
    <ul className="author-groups">
      {[...authors.values()]
        .sort((a, b) => b.length - a.length)
        .map((list: ReportItem[]) => (
          <li key={list[0].author?.id ?? "deleted"} className="author-group">
            <h3 className="person author-head">
              <Avatar
                url={list[0].author?.avatar ?? null}
                preset={list[0].author?.avatarPreset ?? null}
                className="avatar-32"
              />
              <span>{tn("admin.reports.authorItems", list.length, { name: personName(list[0].author) })}</span>
            </h3>
            <ul className="report-items">{list.map(row)}</ul>
          </li>
        ))}
    </ul>
  );
}

// The account and page of an author action. Null for a deleted account.
function authorTarget(item: ReportItem, group: ReportGroup, pageName: string): AuthorTarget | null {
  const person = item.author;
  if (!person?.id) return null;
  return { person: { ...person, id: person.id }, page: { id: group.streamerId, name: pageName } };
}

// Busy/error state for async confirmation.
function useConfirm(onConfirm: () => Promise<void>): { busy: boolean; error: string; run: () => void } {
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const run = (): void => {
    setBusy(true);
    setError("");
    onConfirm().catch((error_: unknown) => {
      setError(errorText(error_));
      setBusy(false);
    });
  };
  return { busy, error, run };
}

function ResolveSheet({
  pending,
  onClose,
  onConfirm,
}: Readonly<{ pending: NonNullable<Pending>; onClose: () => void; onConfirm: () => Promise<void> }>): ReactNode {
  const { busy, error, run } = useConfirm(onConfirm);
  const remove = pending.action === "remove";
  const count = pending.item.openCount;
  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      title={t(remove ? "admin.reports.removeTitle" : "admin.reports.dismissTitle")}
      short
      name="resolve-report"
      actions={
        <DialogActions>
          <button type="button" className={remove ? "danger" : "gold"} disabled={busy} onClick={run}>
            <Icon name={remove ? "trash" : "check"} size={18} />
            {t(remove ? "admin.reports.remove" : "admin.reports.dismiss")}
          </button>
        </DialogActions>
      }
    >
      <blockquote className="report-snapshot">{pending.item.snapshot}</blockquote>
      <p>{tn(remove ? "admin.reports.removeBody" : "admin.reports.dismissBody", count)}</p>
      <p className="form-error" role="alert">
        {error}
      </p>
    </Sheet>
  );
}

function DismissAllSheet({
  group,
  onClose,
  onConfirm,
}: Readonly<{ group: ReportGroup; onClose: () => void; onConfirm: () => Promise<void> }>): ReactNode {
  const { busy, error, run } = useConfirm(onConfirm);
  const handle = group.streamer?.handle ?? "";
  return (
    <Sheet
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("admin.reports.dismissAllTitle", { handle })}
      short
      name="dismiss-all"
      actions={
        <DialogActions>
          <button type="button" className="gold" disabled={busy} onClick={run}>
            <Icon name="check" size={18} />
            {t("admin.reports.dismissAll")}
          </button>
        </DialogActions>
      }
    >
      <p>{tn("admin.reports.dismissAllBody", group.open)}</p>
      <p className="form-error" role="alert">
        {error}
      </p>
    </Sheet>
  );
}

type GroupDialog =
  | { kind: "resolve"; pending: NonNullable<Pending> }
  | { kind: "author"; pending: AuthorPending }
  | { kind: "dismiss-all" }
  | { kind: "moderate"; action: PageAction }
  | null;

function GroupCard({
  group,
  filter,
  onChanged,
}: Readonly<{
  group: ReportGroup;
  filter: ReportGroupFilter;
  onChanged: (message: string) => Promise<void>;
}>): ReactNode {
  const [detail, setDetail] = useState<ReportItemList | null>(null);
  const [open, setOpen] = useState<boolean>(false);
  const [byAuthor, setByAuthor] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string>("");
  const [dialog, setDialog] = useState<GroupDialog>(null);
  const page = group.streamer;
  const name = page?.name ?? t("admin.reports.deletedPage");
  const headingId = `group-${group.streamerId}`;
  const detailId = `group-detail-${group.streamerId}`;
  const zoneId = `group-zone-${group.streamerId}`;

  async function load(): Promise<void> {
    setBusy(true);
    setError("");
    try {
      setDetail(await adminRequest<ReportItemList>(`/api/admin/report-groups/${group.streamerId}?status=${filter}`));
    } catch (error_: unknown) {
      setError(errorText(error_));
    } finally {
      setBusy(false);
    }
  }

  // Append items; retain button focus or move to first added item if the button disappears.
  async function loadMore(): Promise<void> {
    const cursor = detail?.next;
    if (busy || !cursor) return;
    setBusy(true);
    setError("");
    try {
      const params = new URLSearchParams({ status: filter, cursor });
      const more = await adminRequest<ReportItemList>(
        `/api/admin/report-groups/${group.streamerId}?${params.toString()}`,
      );
      flushSync(() => {
        setBusy(false);
        setDetail((current: ReportItemList | null) => {
          return appendReportItems(current, more);
        });
      });
      if (!more.next && more.items.length > 0) {
        const key = itemKey(more.items[0]);
        document.getElementById(detailId)?.querySelector<HTMLElement>(`[data-item="${key}"]`)?.focus();
      }
    } catch (error_: unknown) {
      setError(errorText(error_));
    } finally {
      setBusy(false);
    }
  }

  async function toggle(): Promise<void> {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    await load();
  }

  async function changed(message: string): Promise<void> {
    setDialog(null);
    await onChanged(message);
    if (open) await load();
  }

  const moderated: ModeratedPage | null = page;
  const target: AuthorTarget | null = dialog?.kind === "author" ? authorTarget(dialog.pending.item, group, name) : null;
  return (
    <li data-group={group.streamerId} tabIndex={-1}>
      <article
        className={`info-card application-card report-group${open ? " is-open" : ""}`}
        aria-labelledby={headingId}
      >
        <div className="application-head">
          <div className="person">
            {page ? <StreamerLogo streamer={page} className="avatar-48" /> : <Icon name="eye-off" size={40} />}
            <div>
              <h2 id={headingId}>{name}</h2>
              {page && <p className="muted">@{page.handle}</p>}
            </div>
          </div>
          <dl className="group-stats">
            <div>
              <dt>{t(filter === "open" ? "admin.reports.statOpen" : "admin.reports.statReports")}</dt>
              <dd>{filter === "open" ? group.open : group.reports}</dd>
            </div>
            <div>
              <dt>{t("admin.reports.statItems")}</dt>
              <dd>{group.items}</dd>
            </div>
            <div>
              <dt>{t("admin.reports.stat30")}</dt>
              <dd>{group.last30Days}</dd>
            </div>
            <div>
              <dt>{t("admin.reports.statNewest")}</dt>
              <dd>
                <DateTime time={group.newest} />
              </dd>
            </div>
          </dl>
          {page && (
            <div className="mod-status">
              <StatusBadge status={page.status} />
            </div>
          )}
        </div>
        <div className="group-foot">
          <ReasonChips reasons={group.reasons} />
          <button
            type="button"
            className="text-button group-toggle"
            aria-expanded={open}
            aria-controls={detailId}
            onClick={() => {
              void toggle();
            }}
          >
            <Icon name={open ? "chevron-up" : "chevron-down"} size={16} />
            {open ? t("admin.reports.hideItems") : tn("admin.reports.showItems", group.items)}
          </button>
        </div>
        <p className="form-error" role="alert">
          {error}
        </p>
        {open && (
          <div className="group-detail" id={detailId}>
            <fieldset className="segmented group-mode">
              <legend className="group-mode-label">{t("admin.reports.groupBy")}</legend>
              <button
                type="button"
                className={byAuthor ? "" : "active"}
                aria-pressed={!byAuthor}
                onClick={() => setByAuthor(false)}
              >
                <Icon name="comment" size={16} />
                {t("admin.reports.byItem")}
              </button>
              <button
                type="button"
                className={byAuthor ? "active" : ""}
                aria-pressed={byAuthor}
                onClick={() => setByAuthor(true)}
              >
                <Icon name="user" size={16} />
                {t("admin.reports.byAuthor")}
              </button>
            </fieldset>
            {detail ? (
              <ItemList
                items={detail.items}
                byAuthor={byAuthor}
                handle={page?.handle ?? null}
                busy={busy}
                onResolve={(pending) => pending && setDialog({ kind: "resolve", pending })}
                onAuthor={(pending) => setDialog({ kind: "author", pending })}
              />
            ) : (
              <p className="muted">{t("account.loading")}</p>
            )}
            {detail?.next && <LoadMore busy={busy} label="admin.reports.moreItems" onLoad={loadMore} />}
          </div>
        )}
        {(page || (group.open > 0 && filter !== "resolved")) && (
          <section className="page-zone" aria-labelledby={zoneId}>
            <div>
              <h3 id={zoneId}>{t("admin.reports.pageZoneTitle", { name })}</h3>
              <p className="muted">{t("admin.reports.pageZoneHint")}</p>
            </div>
            <div className="application-actions group-actions">
              {group.open > 0 && filter !== "resolved" && (
                <button type="button" onClick={() => setDialog({ kind: "dismiss-all" })}>
                  <Icon name="check" size={18} />
                  {t("admin.reports.dismissAll")}
                </button>
              )}
              {page &&
                pageActions(page.status).map((action: PageAction) => (
                  <button
                    key={action}
                    type="button"
                    className={action === "suspend" ? "danger" : ""}
                    aria-label={`${actionLabel(action)} @${page.handle}`}
                    onClick={() => setDialog({ kind: "moderate", action })}
                  >
                    <Icon name={actionIcon(action)} size={18} />
                    {t(pageActionLabels[action])}
                  </button>
                ))}
            </div>
          </section>
        )}
      </article>
      {dialog?.kind === "resolve" && (
        <ResolveSheet
          pending={dialog.pending}
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            const { item, action } = dialog.pending;
            await adminRequest<unknown>("/api/admin/reports/resolve", "POST", {
              targetKind: item.targetKind,
              targetId: item.targetId,
              action,
            });
            await changed(t(action === "remove" ? "admin.reports.removedDone" : "admin.reports.dismissedDone"));
          }}
        />
      )}
      {dialog?.kind === "dismiss-all" && (
        <DismissAllSheet
          group={group}
          onClose={() => setDialog(null)}
          onConfirm={async () => {
            await adminRequest<unknown>("/api/admin/reports/resolve", "POST", {
              streamerId: group.streamerId,
              action: "dismiss",
            });
            await changed(t("admin.reports.dismissedAllDone", { name }));
          }}
        />
      )}
      {dialog?.kind === "moderate" && moderated && (
        <ModerateSheet
          page={moderated}
          action={dialog.action}
          ownPage={page?.own ?? false}
          onClose={() => setDialog(null)}
          onDone={changed}
        />
      )}
      {dialog?.kind === "author" && target && (
        <AuthorSheet action={dialog.pending.action} target={target} onClose={() => setDialog(null)} onDone={changed} />
      )}
    </li>
  );
}

export function ReportGroups({
  filter,
  query,
  list,
}: Readonly<{ filter: ReportGroupFilter; query: string; list: ReportGroupList }>): ReactNode {
  const revalidator = useRevalidator();
  const [more, setMore] = useState<ReportGroup[]>([]);
  const [cursor, setCursor] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState<boolean>(false);
  const [notice, setNotice] = useState<string>("");
  const [error, setError] = useState<string>("");
  const next = cursor === undefined ? list.next : cursor;
  const seen = new Set<string>();
  const groups = [...list.groups, ...more].filter((group: ReportGroup) => {
    if (seen.has(group.streamerId)) return false;
    seen.add(group.streamerId);
    return true;
  });
  const label = t(reportFilters.find((item) => item.value === filter)?.label ?? "admin.reports.open");

  // Append groups; retain button focus or move to first added group if the button disappears.
  async function loadMore(): Promise<void> {
    if (busy || !next) return;
    setBusy(true);
    setError("");
    try {
      const params = new URLSearchParams({ status: filter, cursor: next });
      if (query) params.set("query", query);
      const page = await adminRequest<ReportGroupList>(`/api/admin/report-groups?${params.toString()}`);
      flushSync(() => {
        setBusy(false);
        setMore((current: ReportGroup[]) => [...current, ...page.groups]);
        setCursor(page.next);
      });
      const first = page.groups.find((group: ReportGroup) => !seen.has(group.streamerId));
      if (!page.next && first) document.querySelector<HTMLElement>(`[data-group="${first.streamerId}"]`)?.focus();
    } catch (error_: unknown) {
      setError(errorText(error_));
    } finally {
      setBusy(false);
    }
  }

  const filterHref = (value: ReportGroupFilter): string => {
    const params = new URLSearchParams({ view: "reports" });
    if (value !== "open") params.set("status", value);
    if (query) params.set("query", query);
    return `/admin?${params.toString()}`;
  };

  return (
    <>
      <p className="muted">{t("admin.reports.intro")}</p>
      <div className="admin-toolbar">
        <search className="search directory-search">
          <Form method="get" action="/admin">
            <input type="hidden" name="view" value="reports" />
            {filter !== "open" && <input type="hidden" name="status" value={filter} />}
            <label className="sr-only" htmlFor="group-search">
              {t("admin.reports.search")}
            </label>
            <input
              id="group-search"
              type="search"
              name="query"
              maxLength={60}
              defaultValue={query}
              placeholder={t("admin.reports.searchPlaceholder")}
            />
            <span className="search-lead" aria-hidden="true">
              <Icon name="search" size={18} />
            </span>
          </Form>
        </search>
        <nav className="tabs status-tabs level-2" aria-label={t("admin.reports.statusLabel")}>
          {reportFilters.map((item) => (
            <Link
              key={item.value}
              to={filterHref(item.value)}
              className={item.value === filter ? "active" : ""}
              aria-current={item.value === filter ? "page" : undefined}
              preventScrollReset
            >
              {t(item.label)}
            </Link>
          ))}
        </nav>
      </div>
      <section aria-labelledby="reports-heading">
        <h2 className="sr-only" id="reports-heading">
          {t("admin.reports.heading", { filter: label })}
        </h2>
        <p className="form-error" role="alert">
          {error}
        </p>
        <output className="admin-notice">{notice}</output>
        {groups.length === 0 ? (
          <EmptyState title={t(filter === "open" ? "admin.reports.emptyOpen" : "admin.nothingYet")} icon="shield-check">
            {t(filter === "open" ? "admin.reports.emptyOpenBody" : "admin.reports.emptyResolvedBody")}
          </EmptyState>
        ) : (
          <ul className="application-list">
            {groups.map((group: ReportGroup) => (
              <GroupCard
                key={group.streamerId}
                group={group}
                filter={filter}
                onChanged={async (message: string) => {
                  setNotice(message);
                  setMore([]);
                  setCursor(undefined);
                  await revalidator.revalidate();
                }}
              />
            ))}
          </ul>
        )}
        {next && <LoadMore busy={busy} label="admin.reports.morePages" onLoad={loadMore} />}
      </section>
    </>
  );
}

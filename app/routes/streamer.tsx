import { canonicalMeta, streamerCanonicalPath } from "../lib/seo";
export { RouteErrorBoundary as ErrorBoundary } from "../components/route-error";
import { withRouteErrors } from "../server/route-errors.server";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Link,
  useLoaderData,
  useLocation,
  useNavigate,
  useRevalidator,
  useSearchParams,
  type LoaderFunctionArgs,
  type ShouldRevalidateFunctionArgs,
} from "react-router";
import { ENTRY_STATUSES } from "../../db/enums";
import { appContext, type AppContext, type AppEnv } from "../env";
import { configuredProviders } from "../server/auth.server";
import { requestViewer } from "../lib/shell.server";
import { cachedForAnonymous } from "../server/anonymous-cache.server";
import { getEntry, getVisibleStreamer, listEntries } from "../server/data.server";
import { attachEntryTranslations } from "../server/entry-translation.server";
import { attachPageTranslations } from "../server/page-translation.server";
import { useEntryTranslations } from "../components/entry-translation";
import { TranslationControl, useOriginals } from "../components/page-translation";
import { requestLocale } from "../i18n/resolve";
import { isAdmin } from "../server/access.server";
import { participation as pageParticipation } from "../server/page-blocks.server";
import { listCards } from "../server/community.server";
import { defaultRange, getEvent, listEvents, listTopicChoices } from "../server/schedule.server";
import { importAfterVisit } from "../server/schedule-import.server";
import { getSupport } from "../server/support.server";
import { EmptyState } from "../components/common";
import { contactEmails } from "../legal";
import { SignInDialog } from "../components/shell/sign-in-dialog";
import { StreamerLogo } from "../components/ui/avatar";
import { readIntent } from "../lib/directory";
import { shellFromMatches, useShell } from "../lib/shell";
import { eventsJsonLd, personJsonLd, postingJsonLd, type JsonLd } from "../lib/structured-data";
import { CommunityView } from "../components/community/community-view";
import { IdeaDialog } from "../components/ideas/idea-dialog";
import { statusLabel } from "../components/ideas/ideas";
import { ScheduleView, scheduleModes, type ScheduleMode } from "../components/schedule/schedule-view";
import { useRememberContentRoute } from "../components/shell/back-link";
import {
  StreamerHeader,
  officialViews,
  streamerHeaderAppearance,
  streamerViews,
  type StreamerView,
} from "../components/shell/streamer-header";
import { EntryDetail } from "../components/streamer/entry-detail";
import { PageBanner } from "../components/streamer/page-banner";
import { ParticipationNotice } from "../components/block-author";
import { AwaitingReview, boardShowsHeld } from "../components/awaiting-review";
import { useBoardRefresh, usePendingTopic } from "../components/streamer/use-board-refresh";
import { useDiscussionViewport } from "../components/streamer/use-discussion-viewport";
import { TopicBoard } from "../components/streamer/topic-board";
import { SupportSection } from "../components/support/support";
import { dialogHref, type DialogState } from "../components/account/dialog-route";
import { Icon } from "../components/ui/icon";
import { useToast } from "../components/ui/toast";
import { t, tn } from "../i18n";
import { ApiError, errorMessage, postJson, requestJson } from "../components/api";
import { CreateEntry } from "../components/create-entry";
import { Discussion } from "../components/discussion";
import { useLivePolls, useLiveRevalidation } from "../components/live";
import { battleMarks, useBattleClock } from "../components/mash/use-mash";
import { useScheduleClock } from "../components/use-clock";
import { liveEventAt } from "../lib/schedule";
import { copyText } from "../lib/clipboard";
import { PollsView, usePollsMainClass } from "../components/streamer/polls-view";
import type {
  BoardSnapshot,
  Entry,
  EntryStatus,
  LiveSnapshot,
  SortOrder,
  StreamEvent,
  Streamer,
  Viewer,
} from "../types";
import type { Route } from "./+types/streamer";
import { detached } from "../lib/detached";
import { cachedPageLoad, pageHidden, pageShown, PRELOAD_PARAM } from "../lib/page-preload";
import { PagePreloads, preloadIntent } from "../components/streamer/page-preload";

type View = StreamerView;
type Dialog = "topic" | "poll" | "idea" | "event" | "card" | null;
// Preserve list history so Back returns to the originating entry.
interface ListReturnState {
  listReturn: true;
}

function cameFromList(state: unknown): boolean {
  return typeof state === "object" && state !== null && (state as Partial<ListReturnState>).listReturn === true;
}
// Official board tabs: Ideas, About, Community.

export function shouldRevalidate({
  formMethod,
  currentUrl,
  nextUrl,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs): boolean {
  if (formMethod || currentUrl.href === nextUrl.href) return defaultShouldRevalidate;
  const current: URL = new URL(currentUrl);
  const next: URL = new URL(nextUrl);
  for (const key of ["discussion", "dialog"]) {
    current.searchParams.delete(key);
    next.searchParams.delete(key);
  }
  return current.href === next.href ? false : defaultShouldRevalidate;
}

export function meta({ loaderData: data, matches }: Route.MetaArgs) {
  if (!data) return [{ title: "StreamBullets" }];
  const { streamer } = data.board;
  if (streamer.status === "suspended")
    return [{ title: `${streamer.name} · StreamBullets` }, { name: "robots", content: "noindex" }];
  const origin: string = shellFromMatches(matches)?.origin ?? "";
  const structured: JsonLd[] = [
    personJsonLd(streamer, origin),
    ...eventsJsonLd(data.events, streamer, origin, data.serverNow),
  ];
  if (data.selected) structured.push(postingJsonLd(data.selected, streamer, origin));
  const title: string = data.selected ? `${data.selected.title} · ${streamer.name}` : streamer.name;
  return [
    ...canonicalMeta(
      matches,
      streamerCanonicalPath(
        streamer.handle,
        data.view,
        data.selected?.id ?? null,
        data.view === "schedule"
          ? ((data.linkedEvent ?? data.events.find((event: StreamEvent) => event.id === data.openEvent))?.id ?? null)
          : null,
      ),
    ),
    { title: `${title} · StreamBullets` },
    {
      name: "description",
      content: streamer.about.slice(0, 160) || t("entry.tagline", { name: streamer.name }),
    },
    ...structured.map((item: JsonLd) => ({ "script:ld+json": item })),
  ];
}

function entryView(entry: Entry): View {
  return entry.kind === "topic" ? "topics" : "polls";
}

function boardFilters(
  params: URLSearchParams,
  view: View,
  official: boolean,
): {
  sort: SortOrder;
  query: string;
  status: EntryStatus | null;
} {
  const requestedSort: string | null = params.get("sort");
  let sort: SortOrder = view === "polls" ? "newest" : "top";
  if (requestedSort === "newest" || requestedSort === "top") sort = requestedSort;
  const requestedStatus: string | null = params.get("status");
  const status: EntryStatus | null =
    official && ENTRY_STATUSES.includes(requestedStatus as EntryStatus) ? (requestedStatus as EntryStatus) : null;
  return { sort, query: params.get("query") || "", status };
}

async function pageSchedule(
  env: AppEnv,
  streamer: Streamer,
  params: URLSearchParams,
  now: number,
  owner: boolean,
): Promise<{
  events: StreamEvent[];
  linkedEvent: StreamEvent | null;
  mode: ScheduleMode;
  openEvent: string | null;
}> {
  const range = defaultRange(now);
  const requestedMode = params.get("mode") as ScheduleMode | null;
  const events: StreamEvent[] = streamer.isOfficial
    ? []
    : await listEvents(env, streamer.id, range.from, range.to, now, owner);
  const openEvent: string | null = params.get("event");
  // Resolve linked streams outside the loaded range only on their own page.
  const linkedEvent: StreamEvent | null =
    openEvent && !streamer.isOfficial && !events.some((event: StreamEvent): boolean => event.id === openEvent)
      ? await getEvent(env, openEvent, now, streamer.id, owner)
      : null;
  return {
    events,
    linkedEvent,
    openEvent,
    mode: requestedMode && scheduleModes.includes(requestedMode) ? requestedMode : "feed",
  };
}

// The owner opened the schedule: read the scheduled streams of the connected channels after the response; the next
// load shows them.
function ownerVisit(env: AppEnv, streamer: Streamer, owner: boolean, view: View): void {
  if (owner && view === "schedule" && !streamer.isOfficial) importAfterVisit(env, streamer.id);
}

async function loadPage(request: Request, app: AppContext, handle: string, viewer: Viewer | null) {
  // Suspended pages return 404 except to owner and admins.
  const streamer = await getVisibleStreamer(app.env, handle.slice(1), viewer?.id ?? null);
  if (!streamer) throw new Response("Streamer not found.", { status: 404 });
  const official = streamer.isOfficial;
  const url: URL = new URL(request.url);
  const allowed = official ? officialViews : streamerViews;
  const requestedView: string = url.searchParams.get("view") || "topics";
  let view: View = allowed.includes(requestedView as View) ? (requestedView as View) : "topics";
  const entryId: string | null = url.searchParams.get("entry");
  const owner = viewer?.id === streamer.ownerId;
  const now = Date.now();
  ownerVisit(app.env, streamer, owner, view);
  const viewerId: string | null = viewer?.id || null;
  const locale = requestLocale(request, viewer?.locale ?? null);
  const keep = viewer?.keepOriginal ?? [];
  // Each D1 read waits only for the reads it needs: a tab switch waits for about three round trips, not seven
  // (docs/performance.md). An open entry decides the view; the board starts with the view of the address, which a
  // link to an entry names, and loads again only when the entry is of the other kind.
  const board = (of: View, filters: ReturnType<typeof boardFilters>) =>
    listEntries(app.env, streamer, viewerId, { kind: of === "polls" ? "polls" : "topics", cursor: null, ...filters });
  const entryPage = async () => {
    const requested = boardFilters(url.searchParams, view, official);
    const [selected, first] = await Promise.all([
      entryId ? getEntry(app.env, entryId, viewerId) : null,
      board(view, requested),
    ]);
    if (entryId && selected?.streamerId !== streamer.id) throw new Response("Conversation not found.", { status: 404 });
    const entryOf: View = selected ? entryView(selected) : view;
    const filters = boardFilters(url.searchParams, entryOf, official);
    const sameBoard: boolean =
      (entryOf === "polls") === (view === "polls") &&
      filters.sort === requested.sort &&
      filters.status === requested.status;
    const loaded = sameBoard ? first : await board(entryOf, filters);
    await attachEntryTranslations(app.env, selected ? [...loaded.entries, selected] : loaded.entries, locale, keep);
    return { selected, board: loaded, view: entryOf, ...filters };
  };
  // An open entry shows the topics or polls view: that view needs no cards and no topic choices.
  const listed: View = entryId ? "topics" : view;
  const pageParts = async () => {
    const [schedule, cards, topicChoices] = await Promise.all([
      pageSchedule(app.env, streamer, url.searchParams, now, owner),
      listed === "community" && !official ? listCards(app.env, streamer.id) : null,
      owner && listed === "schedule" ? listTopicChoices(app.env, streamer.id) : [],
    ]);
    await attachPageTranslations(
      app.env,
      streamer,
      locale,
      cards,
      [...schedule.events, schedule.linkedEvent],
      keep,
      topicChoices,
    );
    return { schedule, cards, topicChoices };
  };

  const [entries, parts, moderator, support, participation] = await Promise.all([
    entryPage(),
    pageParts(),
    viewer ? isAdmin(app.env, viewer.id) : false,
    getSupport(app.env, streamer.id),
    // A blocked or restricted account reads the page without the composer (docs/moderation.md).
    viewer ? pageParticipation(app.env, streamer.id, viewer.id) : ("ok" as const),
  ]);
  const { selected, board: loadedBoard, sort, query, status } = entries;
  view = entries.view;
  const { schedule, cards, topicChoices } = parts;
  return {
    board: loadedBoard,
    selected,
    viewer,
    moderator,
    participation,
    providers: configuredProviders(app.env),
    view,
    sort,
    query,
    status,
    ...schedule,
    serverNow: now,
    cards,
    support,
    topicChoices,
    intent: readIntent(url.searchParams.get("intent")),
  };
}

export const loader = withRouteErrors(async ({ request, context, params }: LoaderFunctionArgs) => {
  const app = context.get(appContext);
  const handle: string | undefined = params.handle;
  if (!handle?.startsWith("@")) throw new Response("Page not found.", { status: 404 });
  const viewer = await requestViewer(request, app);
  if (viewer || app.env.APP_ENV !== "production") return loadPage(request, app, handle, viewer);
  // A signed-out visitor: the data depends only on the address and the language (app/server/anonymous-cache.server.ts).
  // A preload (app/lib/page-preload.ts) shares the key of its address.
  const url: URL = new URL(request.url);
  url.searchParams.delete(PRELOAD_PARAM);
  const key: string = `streamer|${url.pathname}${url.search}|${requestLocale(request, null)}`;
  const now: number = Date.now();
  const data = await cachedForAnonymous(key, now, () => loadPage(request, app, handle, null));
  // The page clocks start from these times: each visitor gets the time of its own request, on a copy.
  return { ...data, board: { ...data.board, serverNow: now }, serverNow: now };
});

// Tabs and topics open from a short browser cache that hover, focus and press fill (app/lib/page-preload.ts). A
// preload gives its fetcher no data: only the navigation that follows reads it.
export async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {
  return (await cachedPageLoad(request.url, serverLoader)) as Awaited<ReturnType<typeof serverLoader>>;
}

// Keep the data of the address on screen for a later visit, and refresh data that came from the cache and is no
// longer fresh.
function usePageCache(data: Parameters<typeof pageShown>[1], revalidate: () => Promise<void>): void {
  const here = useLocation();
  const href: string = `${here.pathname}${here.search}`;
  // Only new data can be stale: a change of the discussion or dialog parameter keeps the data, and asks for nothing.
  const seen = useRef<object | null>(null);
  useEffect(() => {
    const stale: boolean = pageShown(href, data);
    if (seen.current === data) return;
    seen.current = data;
    if (stale) detached(revalidate());
  }, [href, data, revalidate]);
  useEffect(() => () => pageHidden(href), [href]);
}

function mergeLiveEntry(entry: Entry | null, snapshot: LiveSnapshot | null, revision: number): Entry | null {
  if (!entry || !snapshot || snapshot.revision < revision) return entry;
  const update = snapshot.polls.find((poll) => poll.id === entry.id);
  return update ? { ...entry, ...update } : entry;
}

// Each tab has one primary action. Each signed-in viewer can create a poll; the other actions are for the owner.
// The action of a view: the floating button on a phone opens it. Each view also has its own button in the page.
function viewAction(view: View, owner: boolean, official: boolean): { dialog: Dialog; label: string } | null {
  if (official) return view === "topics" ? { dialog: "idea", label: t("ideas.suggest") } : null;
  if (view === "polls") return { dialog: "poll", label: t("streamer.newPoll") };
  if (view === "topics" || !owner) return null;
  if (view === "schedule") return { dialog: "event", label: t("schedule.create") };
  if (view === "community") return { dialog: "card", label: t("community.addCard") };
  return null;
}

function floatingAction(view: View, owner: boolean, official: boolean): ReturnType<typeof viewAction> {
  if ((official && view === "topics") || (!official && view === "polls") || (owner && view === "schedule"))
    return viewAction(view, owner, official);
  return null;
}

function useIntentDialog(intent: ReturnType<typeof readIntent>, viewer: Viewer | null, streamer: Streamer) {
  const intentDialog = (): Dialog => {
    if (intent !== "suggest" || !viewer || streamer.status !== "active") return null;
    return streamer.isOfficial ? "idea" : "topic";
  };
  const [dialog, setDialog] = useState<Dialog>(intentDialog);
  const [signIn, setSignIn] = useState<boolean>(intent === "suggest" && !viewer);
  // Handle intent changes without requiring a remount.
  const [intentSeen, setIntentSeen] = useState<string | null>(intent);
  if (intentSeen !== intent) {
    setIntentSeen(intent);
    if (intent === "suggest") {
      setDialog(intentDialog());
      setSignIn(!viewer);
    }
  }
  return { dialog, setDialog, signIn, setSignIn };
}

function pageRole(owner: boolean, moderator: boolean): "owner" | "admin" | "viewer" {
  if (owner) return "owner";
  return moderator ? "admin" : "viewer";
}

export default function StreamerPage(): ReactNode {
  const data = useLoaderData<typeof loader>();
  const { viewer, moderator, view, sort, query, status, events, support } = data;
  const { board, selected: loadedSelected, refreshing, refresh: refreshData } = useBoardRefresh(data);
  const { streamer } = board;
  useRememberContentRoute(`/@${streamer.handle}`, streamer.name);
  const [searchParams, setSearchParams] = useSearchParams();
  const here = useLocation();
  const go = useNavigate();
  const revalidator = useRevalidator();
  usePageCache(data, revalidator.revalidate);
  const refresh = useCallback(async (): Promise<void> => {
    try {
      await refreshData();
    } catch (error_: unknown) {
      if (error_ instanceof ApiError && error_.status === 404) await revalidator.revalidate();
      else throw error_;
    }
  }, [refreshData, revalidator]);
  const toast = useToast();
  const { dialog, setDialog, signIn, setSignIn } = useIntentDialog(data.intent, viewer, streamer);
  const { providers } = useShell();
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [heldVersion, setHeldVersion] = useState<number>(0);
  const [error, setError] = useState<string>("");
  const [extra, setExtra] = useState<Entry[]>([]);

  const [refreshes, setRefreshes] = useState<number>(0);
  const [cursor, setCursor] = useState<string | null>(board.nextCursor);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const generation = useRef<number>(0);
  const official = streamer.isOfficial;
  const aboutOriginal: boolean = useOriginals().has(streamer.id);
  const live = useLivePolls(streamer.handle, view === "polls");
  const refreshBoard = useCallback(async (): Promise<void> => {
    try {
      await refresh();
    } catch (error_: unknown) {
      setError(errorMessage(error_));
    }
  }, [refresh]);
  useLiveRevalidation(live.status, live.snapshot?.revision, refreshBoard, view === "polls");
  const owner: boolean = viewer?.id === streamer.ownerId;
  const writable: boolean = streamer.status === "active";
  // Topics, polls, comments, votes, and reactions also need an account that is not blocked here or restricted.
  const canPost: boolean = writable && data.participation === "ok";
  const scheduleNow: number = useScheduleClock(data.serverNow, events);
  // A stream that the owner took off the schedule does not count as the scheduled stream of now.
  const listed: StreamEvent[] = events.filter((event: StreamEvent): boolean => !event.hidden);
  const liveEvent: StreamEvent | null = streamer.status === "suspended" ? null : liveEventAt(listed, scheduleNow);
  const boardIds: Set<string> = new Set(board.entries.map((entry: Entry) => entry.id));
  const liveEntries: Entry[] = [
    ...new Map(
      [...board.entries, ...extra.filter((entry: Entry) => !boardIds.has(entry.id))].map((entry: Entry) => [
        entry.id,
        entry,
      ]),
    ).values(),
  ].map((cached: Entry) => {
    const entry: Entry = loadedSelected?.id === cached.id ? loadedSelected : cached;
    return mergeLiveEntry(entry, live.snapshot, board.revision) as Entry;
  });
  // The entries in the language of the reader.
  const shown = useEntryTranslations(liveEntries, loadedSelected, viewer !== null);
  const entries: Entry[] = liveEntries.map(shown);
  const topicSelection = usePendingTopic(entries, loadedSelected);
  const selectedBase: Entry | null = topicSelection.selected || entries[0] || null;
  const selected: Entry | null = shown(mergeLiveEntry(selectedBase, live.snapshot, board.revision));
  // Wake at battle start and end. Only the polls view shows timers: other views do not render each second.
  const now: number = useBattleClock(
    live.snapshot?.serverNow || board.serverNow,
    battleMarks([...entries, selected]),
    view === "polls",
  );
  const pollsClass: string = usePollsMainClass(view === "polls" && loadedSelected ? selected : null, now);
  const discussionFocus: boolean =
    searchParams.get("discussion") === "1" && loadedSelected !== null && selected?.kind !== "mash";
  useDiscussionViewport(discussionFocus, selected?.id ?? null);

  const boardKey: string = JSON.stringify([streamer.id, view, sort, query, status, board.nextCursor, board.revision]);
  const [previousBoard, setPreviousBoard] = useState<string>(boardKey);
  if (previousBoard !== boardKey) {
    setPreviousBoard(boardKey);
    setExtra([]);
    setCursor(board.nextCursor);
    setLoadingMore(false);
    setError("");
  }
  useEffect(() => {
    generation.current += 1;
  }, [boardKey]);

  function navigate(next: View, entryId?: string): void {
    setSearchParams(navigateParams(next, entryId));
  }

  function navigateParams(next: View, entryId?: string): URLSearchParams {
    const params = new URLSearchParams();
    params.set("view", next);
    if (entryId) params.set("entry", entryId);
    if (next === view) {
      params.set("sort", sort);
      if (query) params.set("query", query);
      if (status) params.set("status", status);
    }
    return params;
  }

  // The address of an entry opened from the list: the list filters stay.
  function listEntryParams(next: View, entryId: string): URLSearchParams {
    if (searchParams.has("entry")) return navigateParams(next, entryId);
    const params = new URLSearchParams(searchParams);
    params.set("view", next);
    params.set("entry", entryId);
    params.delete("intent");
    return params;
  }

  // Save list history when opening an entry.
  function openFromList(next: View, entryId: string): void {
    if (searchParams.has("entry")) return navigate(next, entryId);
    setSearchParams(listEntryParams(next, entryId), { state: { listReturn: true } satisfies ListReturnState });
  }

  /** Back to the list: the previous history entry when the list opened this detail, so filters, scroll and focus stay. */
  function backToList(next: View): void {
    if (cameFromList(here.state)) detached(go(-1));
    else navigate(next);
  }

  // Dialog closure must not restore old parameters and remove the newly created entry from the URL.
  const created = useRef<boolean>(false);
  function closeIntentDialog(): void {
    setDialog(null);
    if (created.current) created.current = false;
    else if (searchParams.has("intent")) setParam("intent", null);
  }

  function setParam(name: string, value: string | null): void {
    const params = new URLSearchParams(searchParams);
    if (value === null) params.delete(name);
    else params.set(name, value);
    setSearchParams(params, { replace: name === "event" });
  }

  async function mutate(body: unknown, key: string = "create"): Promise<{ id: string; held?: true }> {
    setPending((current) => new Set([...current, key]));
    setError("");
    try {
      const result = await postJson<{ id: string; held?: true }>(
        `/api/streamers/${encodeURIComponent(streamer.handle)}`,
        body,
      );
      // A held post waits for the owner (docs/moderation.md#ai-review): only the "Awaiting review" list shows it.
      if (result.held) {
        toast(t("review.heldPost"));
        setHeldVersion((value: number) => value + 1);
      }
      if (key !== "create") await refresh();
      return result;
    } finally {
      setPending((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }

  function act(body: unknown, id: string): void {
    mutate(body, id).catch((error_: unknown) => setError(errorMessage(error_)));
  }

  async function loadMore(): Promise<void> {
    if (!cursor || loadingMore) return;
    const revision: number = generation.current;
    setLoadingMore(true);
    setError("");
    const params = new URLSearchParams({ kind: view === "polls" ? "polls" : "topics", sort, query, cursor });
    if (status) params.set("status", status);
    try {
      const result = await requestJson<BoardSnapshot>(
        `/api/streamers/${encodeURIComponent(streamer.handle)}?${params}`,
      );
      if (revision !== generation.current) return;
      setExtra((previous: Entry[]) => [...previous, ...result.entries]);
      setCursor(result.nextCursor);
    } catch (error_: unknown) {
      if (revision === generation.current) setError(errorMessage(error_));
    } finally {
      if (revision === generation.current) setLoadingMore(false);
    }
  }

  function changeBoard(name: "sort" | "query", value: string): void {
    const params = new URLSearchParams(searchParams);
    params.set(name, value);
    params.delete("entry");
    setSearchParams(params);
  }

  async function changed(): Promise<void> {
    await revalidator.revalidate();
  }

  async function deleteEntry(id: string): Promise<void> {
    await postJson<unknown>(`/api/streamers/${encodeURIComponent(streamer.handle)}`, {
      action: "delete",
      id,
    });
    generation.current += 1;
    setExtra([]);
  }

  async function removeSelected(): Promise<void> {
    if (!selected) return;
    await deleteEntry(selected.id);
    navigate(view);
  }

  function openDiscussion(entry: Entry): void {
    const params = new URLSearchParams(searchParams);
    params.set("view", entryView(entry));
    params.set("entry", entry.id);
    params.set("discussion", "1");
    setSearchParams(params, { state: { discussionReturn: true } });
  }

  function closeDiscussion(): void {
    const state: unknown = here.state;
    if (typeof state === "object" && state !== null && "discussionReturn" in state && state.discussionReturn === true)
      detached(go(-1));
    else setParam("discussion", null);
  }

  function renderDiscussion(entry: Entry): ReactNode {
    return (
      <Discussion
        key={entry.id}
        entryId={entry.id}
        handle={streamer.handle}
        viewer={viewer}
        ownerId={streamer.ownerId}
        moderator={moderator}
        status={streamer.status}
        participation={data.participation}
        refreshKey={board.revision}
        onChanged={() => detached(refreshBoard())}
      />
    );
  }

  function copyPageLink(): void {
    const url = `${location.origin}/@${streamer.handle}`;
    copyText(url).then(
      (copied: boolean) => toast(copied ? t("entry.linkCopied") : url),
      () => toast(url),
    );
  }

  function renderEmptyTopics(): ReactNode {
    if (official)
      return (
        <EmptyState
          title={t("ideas.emptyTitle")}
          icon="idea"
          action={
            !viewer && providers.length === 0 ? (
              <a className="button-link" href={`mailto:${contactEmails.support}`}>
                <Icon name="mail" size={18} />
                {t("contact.openEmail")}
              </a>
            ) : (
              canPost && (
                <button type="button" className="gold" onClick={() => (viewer ? setDialog("idea") : setSignIn(true))}>
                  <Icon name="plus" size={18} />
                  {t("ideas.suggest")}
                </button>
              )
            )
          }
        >
          {t(!viewer && providers.length === 0 ? "signIn.off" : "ideas.emptyBody")}
        </EmptyState>
      );
    if (owner)
      return (
        <EmptyState
          title={t("entry.ownerEmptyTitle")}
          icon="link"
          action={
            <button type="button" className="gold" onClick={copyPageLink}>
              <Icon name="copy" size={18} />
              {t("entry.copyPageLink")}
            </button>
          }
        >
          {t("entry.ownerEmptyBody")}
        </EmptyState>
      );
    return (
      <EmptyState
        title={t("entry.emptyTitle")}
        icon="idea"
        action={
          viewer &&
          canPost && (
            <button type="button" className="gold" onClick={() => setDialog("topic")}>
              <Icon name="plus" size={18} />
              {t("entry.suggestFirst")}
            </button>
          )
        }
      >
        {t("entry.emptyBody", { name: streamer.name })}
      </EmptyState>
    );
  }

  /** A search or status filter with no results: the board has content, so offer the way back to all of it. */
  function renderFilteredEmpty(): ReactNode {
    const params = new URLSearchParams({ view: "topics" });
    if (!official) params.set("sort", sort);
    return (
      <EmptyState
        title={status ? t("ideas.noMatch", { status: statusLabel(status) }) : t("entry.noMatch")}
        icon="search-none"
        action={
          <Link className="button-link" to={`?${params}`}>
            <Icon name={status ? "idea" : "close"} size={18} />
            {status ? t("ideas.allIdeas") : t("entry.clearSearch")}
          </Link>
        }
      />
    );
  }

  function renderEmptyList(): ReactNode {
    if (query || status)
      return (
        <>
          {/* Desktop: the detail pane explains the empty result. Topics already show "0 topics" above the list. */}
          {official && <p className="empty desk-empty">{tn("ideas.count", 0)}</p>}
          <div className="list-empty">{renderFilteredEmpty()}</div>
        </>
      );
    return (
      <>
        <p className="empty desk-empty">{t(official ? "ideas.noneYet" : "entry.noneYet")}</p>
        <div className={`list-empty${owner ? " owner-empty" : ""}`}>{renderEmptyTopics()}</div>
      </>
    );
  }

  function renderTopics(): ReactNode {
    const emptyDetail: ReactNode = query || status ? renderFilteredEmpty() : renderEmptyTopics();
    return (
      <TopicBoard
        name={streamer.name}
        entries={entries}
        selected={selected}
        hasSelection={topicSelection.hasSelection || (data.intent === "discuss" && selected !== null)}
        official={official}
        status={status}
        sort={sort}
        query={query}
        more={Boolean(cursor)}
        loadingMore={loadingMore}
        live={liveEvent}
        emptyList={renderEmptyList()}
        detail={
          selected ? (
            <>
              <EntryDetail
                entry={selected}
                viewer={viewer}
                owner={owner}
                moderator={moderator}
                writable={writable}
                canParticipate={data.participation === "ok"}
                pending={pending.has(selected.id) || topicSelection.provisional}
                onBack={() => backToList("topics")}
                onDiscuss={() => openDiscussion(selected)}
                onReact={(value) => act({ action: "react", id: selected.id, value }, selected.id)}
                onDelete={removeSelected}
                onBlocked={() => detached(refreshBoard())}
                onStatusSaved={async () => {
                  await refresh();
                  toast(t("ideas.admin.saved"));
                }}
              />
              {renderDiscussion(selected)}
            </>
          ) : (
            emptyDetail
          )
        }
        onSelect={(id: string) => openFromList("topics", id)}
        preload={(id: string) => preloadIntent(`${here.pathname}?${listEntryParams("topics", id)}`)}
        onSort={(next: SortOrder) => changeBoard("sort", next)}
        onSearch={(next: string) => changeBoard("query", next)}
        onLoadMore={() => void loadMore()}
        action={
          !official &&
          viewer && (
            <button
              type="button"
              id="suggest"
              className="suggest-topic gold"
              aria-label={t("streamer.suggest")}
              title={t("streamer.suggest")}
              disabled={!canPost}
              onClick={() => setDialog("topic")}
            >
              <Icon name="plus" size={18} />
              <span>{t("streamer.suggest")}</span>
            </button>
          )
        }
      />
    );
  }

  function renderPolls(): ReactNode {
    return (
      <PollsView
        name={streamer.name}
        viewer={viewer}
        owner={owner}
        moderator={moderator}
        writable={writable}
        participation={data.participation}
        entries={entries}
        selected={loadedSelected ? selected : null}
        now={now}
        sort={sort}
        liveEvent={liveEvent}
        live={live}
        pending={pending}
        more={Boolean(cursor)}
        loadingMore={loadingMore}
        refreshing={refreshing}
        refreshes={refreshes}
        onCreate={() => setDialog("poll")}
        onOpen={(id: string | null) => (id ? openFromList("polls", id) : backToList("polls"))}
        onSort={(next: SortOrder) => changeBoard("sort", next)}
        onRefresh={() => {
          setRefreshes((value: number) => value + 1);
          detached(refreshBoard());
        }}
        onLoadMore={() => void loadMore()}
        onAction={act}
        onDelete={async (id: string) => {
          if (loadedSelected?.id === id) return removeSelected();
          await deleteEntry(id);
          await refresh();
        }}
        onDeleteSelected={removeSelected}
        onBlocked={() => detached(refreshBoard())}
        discussion={renderDiscussion}
        onDiscussionFocus={openDiscussion}
      />
    );
  }

  function renderAbout(): ReactNode {
    const about: string = (!aboutOriginal && streamer.aboutTranslation) || streamer.about;
    const aboutControl = <TranslationControl id={streamer.id} translated={Boolean(streamer.aboutTranslation)} />;
    if (official)
      return (
        <>
          <span className="eyebrow">{t("ideas.aboutEyebrow")}</span>
          <h1>{streamer.name}</h1>
          <section className="info-card">
            <p className="description">{about || t("ideas.aboutBody")}</p>
            {aboutControl}
            <Link className="text-link" to="?view=topics">
              {t("ideas.tab")}
            </Link>
          </section>
        </>
      );
    return (
      <>
        <span className="eyebrow">{t("about.eyebrow")}</span>
        <h1>{streamer.name}</h1>
        <section className="info-card about-card">
          <div className="about-id">
            <StreamerLogo className="avatar-48" streamer={streamer} />
            <div>
              <strong>{streamer.name}</strong>
              <span className="muted">@{streamer.handle}</span>
            </div>
          </div>
          <p className="description">{about || t("about.empty")}</p>
          {aboutControl}
        </section>
        <SupportSection name={streamer.name} support={support} />
        {owner && writable && (
          <p>
            <Link
              className="button-link small-button"
              to={dialogHref(here, "page")}
              aria-haspopup="dialog"
              state={{ dialogFrom: here.pathname } satisfies DialogState}
              preventScrollReset
            >
              <Icon name="heart" size={16} />
              {t("support.edit")}
            </Link>
          </p>
        )}
      </>
    );
  }

  function renderOfficialCommunity(): ReactNode {
    return (
      <>
        <span className="eyebrow">{t("ideas.howEyebrow")}</span>
        <h1>{t("ideas.howTitle")}</h1>
        <p>
          <Link className="text-link" to="?view=topics">
            {t("ideas.tab")}
          </Link>
        </p>
        <div className="community-grid">
          <section className="info-card community-card">
            <h2>
              <span className="card-icon">
                <Icon name="polls" size={18} />
              </span>
              {t("ideas.prioritizeTitle")}
            </h2>
            <p>{t("ideas.prioritizeBody")}</p>
          </section>
          <section className="info-card community-card">
            <h2>
              <span className="card-icon">
                <Icon name="warning" size={18} />
              </span>
              {t("ideas.bugsTitle")}
            </h2>
            <p>{t("ideas.bugsBody")}</p>
          </section>
        </div>
      </>
    );
  }

  function renderPage(): ReactNode {
    if (view === "topics") return renderTopics();
    let content: ReactNode = null;
    if (view === "polls") content = renderPolls();
    if (view === "about") content = renderAbout();
    if (view === "schedule")
      content = (
        <ScheduleView
          handle={streamer.handle}
          name={streamer.name}
          events={events}
          linked={data.linkedEvent}
          serverNow={data.serverNow}
          owner={owner && writable}
          topics={data.topicChoices}
          mode={data.mode}
          openEvent={data.openEvent}
          creating={dialog === "event"}
          onMode={(mode: ScheduleMode) => setParam("mode", mode === "feed" ? null : mode)}
          onOpenEvent={(id: string | null) => setParam("event", id)}
          onCreating={(open: boolean) => setDialog(open ? "event" : null)}
          onChanged={changed}
        />
      );
    if (view === "community")
      content = official ? (
        renderOfficialCommunity()
      ) : (
        <CommunityView
          name={streamer.name}
          cards={data.cards}
          support={support}
          owner={owner}
          writable={writable}
          adding={dialog === "card"}
          onAdding={(open: boolean) => setDialog(open ? "card" : null)}
          onChanged={changed}
        />
      );
    return (
      <main className={view === "polls" ? `page-panel ${pollsClass}` : "page-panel"} id="main-content">
        <div className={`page-column${view === "schedule" ? " page-column-wide" : ""}`}>{content}</div>
      </main>
    );
  }

  function renderCreateEntry(): ReactNode {
    return (
      <CreateEntry
        key={dialog === "topic" || dialog === "poll" ? dialog : "closed"}
        mode={dialog === "poll" ? "poll" : "topic"}
        open={dialog === "topic" || dialog === "poll"}
        onOpenChange={(open: boolean) => {
          if (!open) closeIntentDialog();
        }}
        onCreate={async (body: unknown) => {
          const result = await mutate(body);
          if (result.held) return;
          created.current = true;
          navigate(dialog === "poll" ? "polls" : "topics", result.id);
        }}
      />
    );
  }

  // The header has an action only on the official page: "Suggest an improvement".
  const action = viewer && official ? viewAction(view, false, true) : null;
  const showFab: boolean = Boolean(viewer && canPost && !pollsClass.includes("mash-page"));
  const fab = showFab ? floatingAction(view, owner, official) : null;
  const role = pageRole(owner, moderator);
  return (
    <div
      className={`streamer-shell${discussionFocus ? " discussion-focus" : ""}`}
      style={
        streamer.background
          ? {
              backgroundImage: `linear-gradient(#0a2025e8,#0a2025e8),url("${streamer.background}")`,
            }
          : undefined
      }
    >
      <StreamerHeader
        streamer={streamer}
        current={view}
        {...streamerHeaderAppearance(streamer)}
        badge={
          liveEvent && (
            <Link className="live-pill" to="?view=schedule">
              <span className="live-dot" aria-hidden="true" />
              {t("live.badge")}
              <span className="sr-only">: {liveEvent.title}</span>
            </Link>
          )
        }
        ticker={
          liveEvent && (
            <Link className="onair-ticker-link" to="?view=schedule">
              <span className="live-dot" aria-hidden="true" />
              <strong>{t("live.badge")}</strong>
              <span className="onair-ticker-title">{liveEvent.title}</span>
            </Link>
          )
        }
        action={
          action && (
            <button
              className="gold"
              id="suggest"
              type="button"
              aria-label={action.label}
              disabled={!canPost}
              onClick={() => setDialog(action.dialog)}
            >
              <span className="suggest-plus" aria-hidden="true">
                <Icon name="plus" size={18} />
              </span>
              <span className="suggest-label">{action.label}</span>
            </button>
          )
        }
      />
      <PageBanner
        status={streamer.status}
        reason={streamer.statusReason}
        changedAt={streamer.statusChangedAt}
        role={role}
        page={streamer}
      />
      {viewer && writable && <ParticipationNotice participation={data.participation} />}
      {boardShowsHeld(viewer, view) && <AwaitingReview handle={streamer.handle} entryId={null} version={heldVersion} />}
      {error && (
        <p className="page-error form-error" role="alert">
          {error}
        </p>
      )}
      {discussionFocus && selected && (
        <div className="discussion-focus-bar">
          <button type="button" className="back" onClick={closeDiscussion}>
            <Icon name="chevron-left" size={18} />
            {t(selected.kind === "topic" ? "discussion.backToTopic" : "discussion.backToPoll")}
          </button>
          <strong>{selected.title}</strong>
        </div>
      )}
      {renderPage()}
      <PagePreloads />
      {fab && (
        <button type="button" className="fab gold" onClick={() => setDialog(fab.dialog)}>
          <Icon name="plus" size={20} />
          {fab.dialog === "idea" ? t("ideas.suggestShort") : fab.label}
        </button>
      )}
      {renderCreateEntry()}
      <SignInDialog
        open={signIn}
        onOpenChange={(open: boolean) => {
          setSignIn(open);
          if (!open && searchParams.has("intent")) setParam("intent", null);
        }}
        providers={providers}
      />
      {official && (
        <IdeaDialog
          key={dialog === "idea" ? "open" : "closed"}
          open={dialog === "idea"}
          onOpenChange={(open: boolean) => {
            setDialog(open ? "idea" : null);
            if (!open) closeIntentDialog();
          }}
          onCreate={async (body) => {
            const result = await mutate({ action: "create", kind: "topic", ...body });
            if (result.held) return;
            created.current = true;
            toast(t("ideas.thanks"));
            setSearchParams(new URLSearchParams({ view: "topics", entry: result.id }));
          }}
        />
      )}
    </div>
  );
}

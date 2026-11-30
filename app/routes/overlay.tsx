import { withRouteErrors } from "../server/route-errors.server";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  isRouteErrorResponse,
  useLoaderData,
  useRevalidator,
  useRouteError,
  useSearchParams,
  type LoaderFunctionArgs,
} from "react-router";
import { appContext } from "../env";
import { t } from "../i18n";
import { getOverlaySnapshot, getStreamer } from "../server/data.server";
import { getOverlayData, getOverlayState, sourceTopics } from "../server/overlay.server";
import { overlayKeyOutput } from "../server/overlay-key.server";
import { overlayPublic } from "../server/overlay-state";
import { useLivePolls, useLiveRevalidation, useServerTime } from "../components/live";
import { useActivityFeed } from "../components/overlay/activity-feed";
import {
  CHARACTERS_READY,
  DesignCanvas,
  OverlayComposition,
  usesActivityFeed,
  usesCharacters,
  usesDesignCanvas,
} from "../components/overlay/overlay-composition";
import type { OverlayPoll, OverlayScene } from "../components/overlay/overlay-stage";
import { useRevalidateAt } from "../components/use-clock";
import { ServerOffset } from "../lib/clock";
import { withPollOverride } from "../lib/overlay-legacy";
import {
  contentSources,
  forOutput,
  onStream,
  parseLayerParam,
  type ContentSource,
  type Orientation,
  type OverlayLayer,
  type OverlayLayers,
} from "../lib/overlay-layers";
import type { LiveSnapshot, OverlayPublic } from "../types";
import "../components/overlay/wasteland/wasteland.css";

export const loader = withRouteErrors(async ({ request, context, params }: LoaderFunctionArgs) => {
  const app = context.get(appContext);
  if (!params.handle?.startsWith("@")) throw new Response("Page not found.", { status: 404 });
  const streamer = await getStreamer(app.env, params.handle.slice(1));
  // Suspended pages have no overlay.
  if (!streamer || streamer.status === "suspended") throw new Response("Streamer not found.", { status: 404 });
  // `?poll=` shows that poll in place of the content layers (shownLayers).
  const search: URLSearchParams = new URL(request.url).searchParams;
  const override: string | null = search.get("poll") || null;
  // The key of the link gives the output. A link without a key shows the horizontal output. A link with a wrong or
  // replaced key shows only a notice: an old OBS source must not put the layout of the other output on stream.
  const key: string | null = search.get("key");
  const keyed: Orientation | null = await overlayKeyOutput(app.env, streamer.id, key);
  if (key !== null && keyed === null) throw new Response("This overlay link is no longer valid.", { status: 410 });
  const output: Orientation = keyed ?? "horizontal";
  const overlay: OverlayPublic = overlayPublic(await getOverlayState(app.env, streamer.id));
  // The content layers on stream load their polls and topics. A null ref is the automatic poll. The first snapshot
  // is the poll of `?poll=`, or the automatic poll.
  const placed: ContentSource[] = contentSources(shownLayers(overlay.layers, override, output));
  const refs = new Set<string | null>([override]);
  for (const source of placed) if (source.type === "poll" || source.type === "auto") refs.add(source.ref);
  const [data, initial, ...more] = await Promise.all([
    getOverlayData(app.env, streamer.id, sourceTopics(placed)),
    ...[...refs].map((ref: string | null) => getOverlaySnapshot(app.env, streamer.id, ref)),
  ]);
  if (override && initial.polls.length === 0) throw new Response("Poll not found.", { status: 404 });
  const polls: OverlayPoll[] = more.reduce(
    (merged: OverlayPoll[], snapshot: LiveSnapshot): OverlayPoll[] => mergeOverlayPolls(merged, snapshot.polls),
    initial.polls,
  );
  return {
    handle: streamer.handle,
    name: streamer.name,
    host: new URL(app.env.APP_ORIGIN).host,
    origin: new URL(app.env.APP_ORIGIN).origin,
    override,
    output,
    overlay,
    initial: { ...initial, polls } satisfies LiveSnapshot,
    data,
  };
});

/**
 * The layers that the page shows: the layers of its output. With `?poll=` the poll layer shows that poll and no other
 * content layer shows.
 */
function shownLayers(layers: OverlayLayers, override: string | null, output: Orientation): OverlayLayers {
  const mine: OverlayLayers = forOutput(layers, output);
  return override === null ? mine : withPollOverride(mine, override);
}

function mergeOverlayPolls(current: readonly OverlayPoll[], initial: readonly OverlayPoll[]): OverlayPoll[] {
  const polls: OverlayPoll[] = [...current];
  for (const poll of initial) if (!polls.some((item: OverlayPoll): boolean => item.id === poll.id)) polls.push(poll);
  return polls;
}

/** The overlay link has a wrong or replaced key. The notice tells the streamer, who sees it in OBS, what to do. */
function ExpiredOverlay(): ReactNode {
  return (
    <main className="overlay-screen ov-screen" id="main-content">
      <output className="overlay-empty overlay-key-expired">
        <img src="/assets/stream-bullets-icon.svg" alt="" width="32" height="34" />
        <span>
          <strong>{t("overlay.keyExpired")}</strong>
          <br />
          {t("overlay.keyExpiredHelp")}
        </span>
      </output>
    </main>
  );
}

export default function Overlay(): ReactNode {
  const loaded = useLoaderData<typeof loader>();
  const [search] = useSearchParams();
  const key: string | null = search.get("key");
  // `?layer=` renders one layer alone (a per-layer OBS source). An unknown layer renders an empty page.
  const layer: OverlayLayer | null | "unknown" = parseLayerParam(search.get("layer"));
  const known: boolean = layer !== "unknown";
  const only: OverlayLayer | null = layer === "unknown" ? null : layer;
  // Every layer reads the live room: it carries the overlay state, so layer changes (show, hide, move, hide
  // commands) apply at once on a per-layer source too. Only a page with the content layers reloads their data.
  // A characters-only source opens no socket while that layer cannot render (#664): it would only hold a seat.
  const content: boolean = known && (only === null || only === "content");
  const liveOn: boolean = known && (CHARACTERS_READY || only !== "characters");
  const { snapshot, status } = useLivePolls(loaded.handle, liveOn, key, true);
  const revalidator = useRevalidator();
  const current: LiveSnapshot = snapshot && snapshot.revision >= loaded.initial.revision ? snapshot : loaded.initial;
  const live: OverlayPublic | null | undefined = snapshot?.overlay;
  const overlay: OverlayPublic = live && live.revision >= loaded.overlay.revision ? live : loaded.overlay;
  useLiveRevalidation(status, snapshot?.revision, revalidator.revalidate, content);
  // Fetch missing content when a content layer changes.
  useLiveRevalidation(status, overlay.revision, revalidator.revalidate, content);
  // The activity socket is open only while a rendered layer needs it, so hiding the chat closes it. One socket carries
  // chat, the alerts and the goal, and, while the characters layer shows, the playground frames: the playground runs
  // only while one listens.
  const layers: OverlayLayers = shownLayers(overlay.layers, loaded.override, loaded.output);
  const feedOn: boolean = known && usesActivityFeed(layers, only);
  const feed = useActivityFeed(loaded.handle, key, feedOn, { characters: usesCharacters(layers, only) });
  // Server time minus local time, measured once per loader response: chat lifetimes use server receive times.
  const [offsets] = useState<ServerOffset>(() => new ServerOffset());
  const serverOffset: number = offsets.for(loaded.initial.serverNow);
  const now: number = useServerTime(current.serverNow);
  const polls: OverlayPoll[] = mergeOverlayPolls(current.polls, loaded.initial.polls);
  // Refresh Up next when the displayed stream starts.
  const nextStart: number | null = content && onStream(layers, "next") ? (loaded.data.next?.startsAt ?? null) : null;
  useRevalidateAt(loaded.initial.serverNow, nextStart, revalidator.revalidate);
  const scene: OverlayScene = {
    name: loaded.name,
    handle: loaded.handle,
    host: loaded.host,
    origin: loaded.origin,
    overlay,
    polls,
    data: loaded.data,
    now,
  };
  const label: string = t("overlay.label", { name: loaded.name });
  // The server refused the key of an open page: the streamer made a new link.
  if (feed.status === "refused") return <ExpiredOverlay />;
  if (!known) return <main className="overlay-screen ov-screen" id="main-content" aria-label={label} />;
  const composition: ReactNode = (
    <OverlayComposition
      scene={scene}
      layers={layers}
      only={only}
      feed={feedOn ? feed : null}
      serverOffset={serverOffset}
      testUntil={overlay.chatTestUntil}
    />
  );
  // The composition and the content layers use the editor preview's canvas of the selected orientation, so OBS shows
  // the same layout at every source size of that aspect ratio. A chat or characters layer alone fills the page.
  const designed: boolean = usesDesignCanvas(only);
  return (
    // data-feed-status exposes the activity feed state for checks and support; nothing shows on stream.
    <main
      className={designed ? "overlay-screen ov-design-screen" : "overlay-screen ov-screen"}
      id="main-content"
      aria-label={label}
      data-feed-status={feed.status}
    >
      <DesignCanvas on={designed} orientation={layers.orientation}>
        {composition}
      </DesignCanvas>
      {/* The overlay never goes offline (it keeps retrying), so it never puts a button on stream. */}
      {content && status !== "live" && (
        <output className="overlay-connection">
          {status === "connecting" ? t("overlay.connecting") : t("overlay.reconnecting")}
        </output>
      )}
    </main>
  );
}

/** Attempts reload the data first; after this many a full page load also recovers a failed route module. */
const ERROR_RELOAD_AFTER = 6;

/**
 * An OBS source runs unattended, so a failed load (a 429, a network blip, a deploy) must not leave the site's error
 * page on stream. This shows nothing over the stream and retries with backoff until the overlay loads again. A wrong or
 * replaced key (410) never works again: the page shows the notice and does not retry.
 */
export function ErrorBoundary(): ReactNode {
  const error: unknown = useRouteError();
  return isRouteErrorResponse(error) && error.status === 410 ? <ExpiredOverlay /> : <RetryingOverlay />;
}

function RetryingOverlay(): ReactNode {
  const { revalidate } = useRevalidator();
  const retry = useRef<() => Promise<void>>(revalidate);
  useEffect(() => {
    retry.current = revalidate;
  }, [revalidate]);
  const attempts = useRef<number>(0);
  /** Counts finished attempts: one that fails and leaves this boundary up schedules the next. */
  const [settled, setSettled] = useState<number>(0);
  useEffect(() => {
    attempts.current += 1;
    const attempt: number = attempts.current;
    const jitter: number = crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
    const delay: number = Math.min(60_000, 5000 * 2 ** (Math.min(attempt, 8) - 1)) * (0.5 + jitter * 0.5);
    function finishAttempt(): void {
      setSettled((value: number) => value + 1);
    }
    const timer = setTimeout(() => {
      if (attempt > ERROR_RELOAD_AFTER) globalThis.location.reload();
      else retry.current().then(finishAttempt, finishAttempt);
    }, delay);
    return (): void => clearTimeout(timer);
  }, [settled]);
  return <main className="overlay-screen ov-screen" id="main-content" aria-busy="true" />;
}

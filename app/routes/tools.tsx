export { RouteErrorBoundary as ErrorBoundary } from "../components/route-error";
import { withRouteErrors } from "../server/route-errors.server";
import { useEffect, useState, type ReactNode } from "react";
import {
  redirect,
  useLoaderData,
  useRevalidator,
  useSearchParams,
  type LoaderFunctionArgs,
  type ShouldRevalidateFunctionArgs,
} from "react-router";
import { appContext } from "../env";
import { t, type Locale } from "../i18n";
import { paths, toolsView, type ToolsView } from "../lib/shell";
import { requestViewer } from "../lib/shell.server";
import { signInProvider } from "../server/api/account";
import { configuredProviders } from "../server/auth.server";
import { listConnections } from "../server/channels.server";
import { readChatBotSettings } from "../server/chat-bot.server";
import { getOverlaySnapshot, getOwnStreamer } from "../server/data.server";
import { hasDockKey } from "../server/dock-key.server";
import { listTipConnections } from "../server/tip-connections.server";
import { overlayKeyOutputs } from "../server/overlay-key.server";
import { getLayouts } from "../server/overlay-layouts.server";
import { getOverlayData, getOverlayState } from "../server/overlay.server";
import { translatedTitles } from "../server/entry-translation.server";
import { requestLocale } from "../i18n/resolve";
import { postJson } from "../components/api";
import { useLivePolls, useLiveRevalidation, useServerTime } from "../components/live";
import { resultMessage } from "../components/channels/channel-panel";
import { ChannelsStep, useChannelNews } from "../components/channels/channels-step";
import { ChatDeliveryContext, useLiveChannels } from "../components/channels/use-live-channels";
import { deliversChat } from "../lib/channel-health";
import { onAnyOutput, type TopicItem } from "../lib/overlay-layers";
import { LiveSection } from "../components/tools/live-section";
import { replyState } from "../components/tools/live-topic-card";
import { BlockedSection } from "../components/tools/blocked-section";
import { ReviewSection } from "../components/tools/review-section";
import { ReportsSection } from "../components/tools/reports-section";
import { NaughtyList } from "../components/tools/naughty-list";
import { ToolsHead } from "../components/tools/tools-head";
import type { OverlayPoll, OverlayScene } from "../components/overlay/overlay-stage";
import { StreamerHeader, streamerHeaderAppearance, type StreamerView } from "../components/shell/streamer-header";
import { useRevalidateAt } from "../components/use-clock";
import { ServerOffset } from "../lib/clock";
import type { LiveSnapshot } from "../types";
import "../components/overlay/wasteland/wasteland.css";
import "../components/overlay/composition.css";
import "../components/tools/live.css";

// Streamer tools can go on the home screen of a phone. It then opens the full-screen chat without browser bars.
export function links(): { rel: string; href: string }[] {
  return [{ rel: "manifest", href: "/tools.webmanifest" }];
}

export function meta() {
  return [{ title: `${t("tools.title")} · StreamBullets` }, { name: "robots", content: "noindex" }];
}

export const loader = withRouteErrors(async ({ request, context }: LoaderFunctionArgs) => {
  const app = context.get(appContext);
  const viewer = await requestViewer(request, app);
  if (!viewer) throw redirect(paths.streamers);
  const streamer = await getOwnStreamer(app.env, viewer.id);
  if (!streamer) throw new Response("Page not found.", { status: 404 });
  const state = await getOverlayState(app.env, streamer.id);
  // Load the poll and the topic of their layers even outside the newest 50, also while a layer is off stream. A
  // null poll is the automatic poll.
  const { poll, topic } = state.layers.items;
  const refs = new Set<string | null>([null, poll.ref]);
  // Live lists the topics and the comments of the topic layer in the language of the owner. The overlay and its
  // preview show them as viewers wrote them.
  const locale: Locale = requestLocale(request, viewer.locale);
  const [data, ...snapshots] = await Promise.all([
    getOverlayData(app.env, streamer.id, topic.ref === null ? [] : [topic.ref], {
      item: topic,
      list: { locale, keep: viewer.keepOriginal },
    }),
    ...[...refs].map((ref: string | null) => getOverlaySnapshot(app.env, streamer.id, ref)),
  ]);
  const polls: OverlayPoll[] = [];
  for (const snapshot of snapshots)
    for (const poll of snapshot.polls) if (!polls.some((item) => item.id === poll.id)) polls.push(poll);
  const origin: string = app.env.APP_ORIGIN;
  const topicTitles: Record<string, string> = await translatedTitles(
    app.env,
    data.topics.map((item): string => item.id),
    locale,
    viewer.keepOriginal,
  );
  return {
    handle: streamer.handle,
    name: streamer.name,
    streamer: {
      handle: streamer.handle,
      name: streamer.name,
      avatar: streamer.avatar,
      logo: streamer.logo,
      ownerAvatarPreset: streamer.ownerAvatarPreset,
      isOfficial: streamer.isOfficial,
    },
    host: new URL(origin).host,
    origin: new URL(origin).origin,
    hasOverlayKey: await overlayKeyOutputs(app.env, streamer.id),
    hasDockKey: await hasDockKey(app.env, streamer.id),
    layouts: await getLayouts(app.env, streamer.id),
    channels: await listConnections(app.env, streamer.id, viewer.id),
    tips: await listTipConnections(app.env, streamer.id),
    chatBot: await readChatBotSettings(app.env.DB, streamer.id),
    providers: configuredProviders(app.env),
    signInProvider: await signInProvider(app.env, viewer.id),
    state,
    data,
    topicTitles,
    initial: { ...snapshots[0], polls } satisfies LiveSnapshot,
  };
});

// The loader does not read the query string. A section tab, the full-screen chat and the result of a channel
// callback change only the query string, so they keep the loaded data. A submission and a same-URL revalidation
// load it again.
export function shouldRevalidate({
  formMethod,
  currentUrl,
  nextUrl,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs): boolean {
  if (formMethod || currentUrl.href === nextUrl.href) return defaultShouldRevalidate;
  return currentUrl.pathname === nextUrl.pathname ? false : defaultShouldRevalidate;
}

/** Asks the server to compare the reply time ranges with the stream that is live now. */
async function checkRanges(): Promise<void> {
  try {
    await postJson<{ ok: true }>("/api/overlay/ranges", {});
  } catch (error: unknown) {
    // The card stays "Not live", and its note tells the owner what to do.
    console.warn("answer_ranges_check_failed", { cause: error instanceof Error ? error.name : "unknown" });
  }
}

export default function ToolsPage(): ReactNode {
  const loaded = useLoaderData<typeof loader>();
  const { snapshot, status, reconnect, overlaySources } = useLivePolls(loaded.handle);
  const revalidator = useRevalidator();
  // The Channels section and the chat layer settings of the studio read the same live channel list.
  const { channels, stale } = useLiveChannels(loaded.channels);
  useChannelNews(channels);
  const [search, setSearch] = useSearchParams();
  const view: ToolsView = toolsView(search.get("view"));
  useLiveRevalidation(status, snapshot?.revision, revalidator.revalidate);
  // Reload changes from other tabs; live messages omit the message draft.
  const liveOverlay = snapshot?.overlay ?? null;
  useLiveRevalidation(
    status,
    liveOverlay?.revision,
    revalidator.revalidate,
    (liveOverlay?.revision ?? 0) > loaded.state.revision,
  );
  const current: LiveSnapshot = snapshot && snapshot.revision >= loaded.initial.revision ? snapshot : loaded.initial;
  const now: number = useServerTime(current.serverNow);
  // Server time minus local time, measured one time for each loader answer, as the overlay page does.
  const [offsets] = useState<ServerOffset>(() => new ServerOffset());
  const serverOffset: number = offsets.for(loaded.initial.serverNow);
  // Refresh Up next at the loaded stream's start, even when its layer is off the grid.
  useRevalidateAt(loaded.initial.serverNow, loaded.data.next?.startsAt ?? null, revalidator.revalidate);
  // The topic card is on stream and waits for a live stream. A stream that is only on the schedule has no stream
  // session, so nothing starts its time ranges. Live asks the server to compare them: when it opens with such a
  // card, and at the start of the next scheduled stream. The page then loads the new state of the reply.
  const topic: TopicItem = loaded.state.layers.items.topic;
  const cardWaits: boolean =
    view === "live" &&
    topic.ref !== null &&
    onAnyOutput(loaded.state.layers, "topic") &&
    replyState(topic, loaded.data.topicComments?.reply ?? null) === "notLive";
  useEffect(() => {
    if (cardWaits) void checkRanges();
  }, [cardWaits]);
  useRevalidateAt(loaded.initial.serverNow, cardWaits ? (loaded.data.next?.startsAt ?? null) : null, checkRanges);
  const polls: OverlayPoll[] = [...current.polls];
  for (const poll of loaded.initial.polls) if (!polls.some((item) => item.id === poll.id)) polls.push(poll);
  const scene: Omit<OverlayScene, "overlay"> = {
    name: loaded.name,
    handle: loaded.handle,
    host: loaded.host,
    origin: loaded.origin,
    polls,
    data: loaded.data,
    now,
  };
  // The live room tells the OBS sources and takes changes only while it is connected.
  const room = {
    initial: loaded.state,
    live: liveOverlay,
    sources: status === "live" ? overlaySources : null,
    connected: status === "live" || status === "connecting",
    reconnect: status === "offline" ? reconnect : undefined,
    scene,
  };
  // The full-screen chat is in the address: Back exits it, and a phone can open it from the home screen.
  const showChat = (open: boolean): void =>
    setSearch(
      (current: URLSearchParams): URLSearchParams => {
        const next = new URLSearchParams(current);
        if (open) next.set("chat", "full");
        else next.delete("chat");
        return next;
      },
      { replace: !open, preventScrollReset: true },
    );
  return (
    <>
      <StreamerHeader
        streamer={loaded.streamer}
        current={null}
        toolsCurrent
        tabHref={(view: StreamerView): string => `${paths.streamer(loaded.handle)}?view=${view}`}
        {...streamerHeaderAppearance(loaded.streamer)}
      />
      <main className="page-panel ov-control" id="main-content">
        <ToolsHead view={view} />
        <ChatDeliveryContext.Provider value={deliversChat(channels)}>
          {view === "live" && (
            <LiveSection
              {...room}
              channels={channels}
              topicTitles={loaded.topicTitles}
              serverOffset={serverOffset}
              chatFull={search.get("chat") === "full"}
              onChatFull={showChat}
              hasOverlayKey={loaded.hasOverlayKey}
              hasDockKey={loaded.hasDockKey}
              layouts={loaded.layouts}
            />
          )}
          {view === "channels" && (
            <ChannelsStep
              channels={channels}
              stale={stale}
              providers={loaded.providers}
              signInProvider={loaded.signInProvider}
              result={resultMessage(search.get("channel"), search.get("result"))}
              chatBot={loaded.chatBot}
              tips={loaded.tips}
            />
          )}
          {view === "reports" && (
            <>
              <ReportsSection />
              <NaughtyList />
            </>
          )}
          {view === "review" && <ReviewSection handle={loaded.handle} />}
          {view === "blocked" && <BlockedSection />}
        </ChatDeliveryContext.Provider>
      </main>
    </>
  );
}

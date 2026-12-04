import { useId, useState, type ReactNode } from "react";
import { intlLocale, t, tn, type MessageId } from "../../i18n";
import { goalBar, type GoalBar } from "../../lib/alert-feed";
import {
  channelHealth,
  deliversChat,
  moderatedPlatforms,
  type ChannelHealth,
  type ChannelView,
} from "../../lib/channel-health";
import type { ShownAlerts } from "../../lib/live-activity";
import {
  forOutput,
  onAnyOutput,
  ORIENTATIONS,
  placedContent,
  type GridLayer,
  type Orientation,
  type OverlayLayers,
  type PlacedContent,
} from "../../lib/overlay-layers";
import type { LayoutAction, OverlayLayouts } from "../../lib/overlay-layouts";
import { shownMessage } from "../../lib/overlay-message";
import { publicPolls } from "../../lib/polls";
import { toolsPath } from "../../lib/shell";
import type { OverlayPublic, OverlayState } from "../../types";
import { errorMessage, postJson } from "../api";
import { PLATFORM_NAMES, channelProblem } from "../channels/channel-panel";
import type { OverlaySources } from "../live";
import { useActivityFeed, type ActivityFeed } from "../overlay/activity-feed";
import { AlertTest } from "../overlay/alerts-settings";
import { CompositionEditor } from "../overlay/composition-editor";
import { ConnectionNote } from "../overlay/connection-note";
import type { LayoutAct } from "../overlay/layout-picker";
import { CHARACTERS_READY } from "../overlay/overlay-composition";
import { OverlayLink, sourcesText } from "../overlay/overlay-link";
import { overlayPoll, type OverlayPoll, type OverlayScene } from "../overlay/overlay-stage";
import { controlLayouts, useOverlayState, type LayoutsAt } from "../overlay/use-overlay-state";
import { PlatformIcon } from "../overlay/wasteland/glyphs";
import { Icon, type IconName } from "../ui/icon";
import { useToast } from "../ui/toast";
import { ActivityView, AlertControls, useLiveAlerts, type LiveAlerts } from "./live-activity";
import { LiveChat } from "./live-chat";
import { LiveMessage } from "./live-message";
import { LivePart } from "./live-part";
import { LivePoll, pollSource } from "./live-poll";
import { LiveTopics } from "./live-topics";

/** The health of a channel in words. A platform that this site does not offer has no line. */
const HEALTH_TEXT: Readonly<Record<Exclude<ChannelHealth, "unavailable">, MessageId>> = {
  healthy: "tools.live.channel.connected",
  attention: "tools.live.channel.attention",
  none: "tools.live.channel.none",
};

type ShownHealth = Exclude<ChannelHealth, "unavailable">;

/** The icon of each health: never colour alone. Its tooltip and its text for screen readers hold the words. */
const HEALTH_ICONS: Readonly<Record<ShownHealth, IconName>> = {
  healthy: "success",
  attention: "rejected",
  none: "minus",
};

/** The state of a channel or of OBS as an icon, as on the cards of the Channels section. */
function HealthIcon({ health, text }: Readonly<{ health: ShownHealth; text: string }>): ReactNode {
  return (
    <span className="ch-state" data-state={health} title={text}>
      <Icon name={HEALTH_ICONS[health]} size={16} />
      <span className="sr-only">{text}</span>
    </span>
  );
}

/**
 * The channels and OBS in one line: what the owner checks before and during a stream. At its end is "OBS setup",
 * which opens the links for OBS (`children`) below the line. It is closed at the start. The links stay in the page
 * while it is closed, so a link that shows needs no new request.
 */
function LiveStatus({
  channels,
  sources,
  now,
  children,
}: Readonly<{
  channels: readonly ChannelView[];
  sources: OverlaySources | null;
  now: number;
  children: ReactNode;
}>): ReactNode {
  const [open, setOpen] = useState<boolean>(false);
  const setupId: string = useId();
  return (
    <LivePart
      name="status"
      title={t("tools.live.status")}
      action={
        <>
          <a className="text-link" href={toolsPath("channels")}>
            {t("tools.live.openChannels")}
          </a>
          <button
            type="button"
            className="small-button tl-obs-toggle"
            aria-expanded={open}
            aria-controls={setupId}
            onClick={() => setOpen(!open)}
            data-obs-setup
          >
            <Icon name="link" size={16} />
            {t("tools.live.obsSetup")}
            <Icon name="chevron-right" size={16} className="tl-obs-mark" />
          </button>
        </>
      }
    >
      <ul className="tl-status" data-live-channels>
        {channels.map((channel: ChannelView) => {
          const health: ChannelHealth = channelHealth(channel);
          if (health === "unavailable") return null;
          const name: string = PLATFORM_NAMES[channel.platform];
          const problem: string | null = channelProblem(channel);
          const text: string = t(HEALTH_TEXT[health], { platform: name }) + (problem ? ` ${problem}` : "");
          return (
            <li key={channel.platform} data-live-channel={channel.platform} data-health={health}>
              <PlatformIcon className="tl-chat-icon" platform={channel.platform} label="" />
              <span aria-hidden="true">{name}</span>
              <HealthIcon health={health} text={text} />
            </li>
          );
        })}
        <li data-live-obs={sources?.count ?? ""}>
          <Icon name="overlay" size={16} />
          <span aria-hidden="true">OBS</span>
          <HealthIcon
            health={sources !== null && sources.count > 0 ? "healthy" : "none"}
            text={sources ? sourcesText(sources, now) : t("tools.live.obsUnknown")}
          />
        </li>
      </ul>
      <div className="tl-obs" id={setupId} hidden={!open} data-obs-panel>
        {children}
      </div>
    </LivePart>
  );
}

/**
 * The short live state of the layers, for the chips of the layer band: the vote count of the poll, the topic and
 * the message banner on air, the alerts that wait, and the count of the goal. The page has each of them at hand.
 */
function layerSummaries(
  scene: OverlayScene,
  layers: OverlayLayers,
  alerts: ShownAlerts,
): Partial<Record<GridLayer, string>> {
  const poll: OverlayPoll | undefined = overlayPoll(pollSource(layers), scene.polls, scene.now);
  const goal: GoalBar = goalBar(layers.goal, alerts.goal);
  const numbers = new Intl.NumberFormat(intlLocale());
  const onAir = (layer: GridLayer): string | undefined =>
    onAnyOutput(layers, layer) ? t("tools.live.onAir") : undefined;
  return {
    poll: poll && tn("poll.votes", poll.total),
    topic: onAir("topic"),
    message: shownMessage(scene.overlay, scene.now) === "" ? undefined : onAir("message"),
    alerts: alerts.waiting > 0 ? tn("tools.live.activity.waiting", alerts.waiting) : undefined,
    goal: t("overlay.goal.progress", { value: numbers.format(goal.value), target: numbers.format(goal.target) }),
  };
}

/**
 * What is on stream, in one line for the full-screen chat: the poll, else the topic, else the message banner. Null
 * when none of them shows.
 */
export function onAirTitle(scene: OverlayScene, layers: OverlayLayers): string | null {
  // The content of the two outputs: each one is on stream.
  const shown: PlacedContent[] = ORIENTATIONS.flatMap((output: Orientation): PlacedContent[] =>
    placedContent(forOutput(layers, output)),
  );
  const poll: PlacedContent | undefined = shown.find((item: PlacedContent): boolean => item.layer === "poll");
  const pollTitle: string | undefined = poll && overlayPoll(poll.source, scene.polls, scene.now)?.title;
  if (pollTitle) return pollTitle;
  const topic: PlacedContent | undefined = shown.find((item: PlacedContent): boolean => item.layer === "topic");
  const topicTitle: string | undefined =
    topic && scene.data.topics.find((item): boolean => item.id === topic.source.ref)?.title;
  if (topicTitle) return topicTitle;
  const message: boolean = shown.some((item: PlacedContent): boolean => item.layer === "message");
  return (message && shownMessage(scene.overlay, scene.now)) || null;
}

/**
 * The first section of Streamer tools: what the owner runs a stream from, on one screen. From top to bottom: the
 * channels and OBS with "OBS setup", the studio "On stream" (the layer band, the picture of what OBS shows, and the
 * details panel of the selected layer), then the chat with the activity list beside it.
 *
 * The on-air controls save through POST /api/overlay, and the live room sends each change to OBS at once. After a
 * reconnect the page shows the state of the server again. The pause and the filters of the chat stay in this
 * browser. One activity socket serves the chat, the activity list, the picture, the count of the goal and, while
 * the characters layer is on stream, the playground.
 */
export function LiveSection({
  initial,
  live,
  scene,
  channels,
  hasOverlayKey,
  hasDockKey,
  layouts: initialLayouts,
  topicTitles = {},
  sources = null,
  connected = true,
  reconnect,
  chatFull = false,
  onChatFull,
  serverOffset = 0,
}: Readonly<{
  initial: OverlayState;
  // Latest live overlay state includes changes from other tabs.
  live?: OverlayPublic | null;
  scene: Omit<OverlayScene, "overlay">;
  channels: readonly ChannelView[];
  // Private-link existence only; never return its key.
  hasOverlayKey: Readonly<Record<Orientation, boolean>>;
  // True when the page has a link for the OBS dock.
  hasDockKey: boolean;
  // The saved layouts of each output, as the page loaded them.
  layouts: OverlayLayouts;
  // The topic titles in the language of the owner, by topic id. A topic without a key shows its own title.
  topicTitles?: Readonly<Record<string, string>>;
  // Server time minus the time of this device: the chat of the picture counts its times from server times.
  serverOffset?: number;
  // The connected OBS sources, from the live room. Null while the room did not tell.
  sources?: OverlaySources | null;
  // Offline changes save but reach OBS after reconnect.
  connected?: boolean;
  reconnect?: () => void;
  // The full-screen chat. The page keeps it in its address, so a phone can open it from the home screen.
  chatFull?: boolean;
  onChatFull?: (open: boolean) => void;
}>): ReactNode {
  const { state, busy, send, run, keepNewest } = useOverlayState(initial, live);
  const toast = useToast();
  const loadedLayouts: LayoutsAt = { layouts: initialLayouts, revision: initial.revision };
  const [savedLayouts, setSavedLayouts] = useState<LayoutsAt>(loadedLayouts);
  const [layoutBusy, setLayoutBusy] = useState<boolean>(false);
  // A layout action changes the layers and the layouts in one request.
  const layoutAct: LayoutAct = async (action: LayoutAction): Promise<boolean> => {
    setLayoutBusy(true);
    try {
      const saved = await postJson<{ overlay: OverlayState; layouts: OverlayLayouts }>("/api/overlay/layouts", action);
      keepNewest(saved.overlay);
      setSavedLayouts({ layouts: saved.layouts, revision: saved.overlay.revision });
      return true;
    } catch (error: unknown) {
      toast(errorMessage(error), { tone: "error" });
      return false;
    } finally {
      setLayoutBusy(false);
    }
  };
  const view: OverlayScene = { ...scene, overlay: state };
  // One socket for the whole screen. It has the playground while the characters layer is on stream in an output.
  const characters: boolean = CHARACTERS_READY && onAnyOutput(state.layers, "characters");
  const feed: ActivityFeed = useActivityFeed(scene.handle, null, true, { characters, owner: true });
  const activity: LiveAlerts = useLiveAlerts(feed, serverOffset);
  const alertsOn: boolean = onAnyOutput(state.layers, "alerts");
  const liveControls = (layer: GridLayer): ReactNode => {
    if (layer === "poll") return <LivePoll scene={view} state={state} busy={busy} run={run} embedded />;
    if (layer === "topic")
      return <LiveTopics scene={view} state={state} busy={busy} run={run} titles={topicTitles} embedded />;
    if (layer === "message")
      return (
        <LiveMessage
          key={`${state.message}:${state.messageStyle}:${state.messageHideAfter}`}
          now={scene.now}
          state={state}
          busy={busy}
          send={send}
          embedded
        />
      );
    if (layer !== "alerts") return null;
    return (
      <>
        {/* The server checks the saved layers, not an unsaved draft. */}
        <AlertTest onStream={alertsOn} />
        <AlertControls alerts={activity.alerts} control={activity.control} />
      </>
    );
  };
  return (
    <>
      <ConnectionNote connected={connected} reconnect={reconnect} />
      <div className="tl-live" data-live-section>
        <LiveStatus channels={channels} sources={sources} now={scene.now}>
          <OverlayLink
            hasKey={hasOverlayKey}
            hasDock={hasDockKey}
            layers={state.layers}
            sources={sources}
            now={scene.now}
            busy={busy}
            onTwitchOnly={(output: Orientation, on: boolean) => run({ action: "layers", twitchOnly: { [output]: on } })}
          />
        </LiveStatus>
        <CompositionEditor
          // The picture shows what is on stream: it has no votes that the viewers do not see.
          scene={{ ...view, polls: publicPolls(view.polls) }}
          state={state}
          onSaved={keepNewest}
          layouts={controlLayouts(savedLayouts, loadedLayouts)}
          layoutBusy={layoutBusy}
          layoutAct={layoutAct}
          feed={feed}
          serverOffset={serverOffset}
          summaries={layerSummaries(view, state.layers, activity.alerts)}
          live={liveControls}
        />
        <div className="tl-feed">
          <LiveChat
            feed={feed}
            delivers={deliversChat(channels)}
            moderated={moderatedPlatforms(channels)}
            hideCommands={state.layers.chat.hideCommands}
            full={chatFull}
            onFull={onChatFull}
            onAir={onAirTitle(view, state.layers)}
          />
          <ActivityView {...activity} now={scene.now} onStream={alertsOn} dock={false} />
        </div>
      </div>
    </>
  );
}

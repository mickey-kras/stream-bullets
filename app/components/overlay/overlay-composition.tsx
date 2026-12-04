import { memo, useCallback, useMemo, useRef, type CSSProperties, type ReactNode } from "react";
import { t } from "../../i18n";
import type { ActivityChat, ActivityPlatform } from "../../lib/activity";
import type { ChatView } from "../../lib/fading-rows";
import { shownMessage } from "../../lib/overlay-message";
import type { RoundView } from "../../lib/playground/protocol";
import {
  CELL_PX,
  cellPixels,
  frameSize,
  layerPixels,
  onStream,
  placedContent,
  shownPlatform,
  type CameraLayer,
  type ContentSource,
  type GridLayer,
  type LayerRect,
  type OverlayLayer,
  type OverlayLayers,
  type Orientation,
  type PlacedContent,
} from "../../lib/overlay-layers";
import type { ActivityFeed } from "./activity-feed";
import { AlertsLayer } from "./alerts-layer";
import { CharactersLayer } from "./characters/characters-layer";
import { usePlaygroundSource } from "./characters/use-playground";
import { viewForPlatform, type PlaygroundView } from "./characters/view";
import { ChatLayer } from "./chat-layer";
import { useFitScale } from "./fit-stage";
import { GoalLayer } from "./goal-layer";
import { OverlayStage, type OverlayScene } from "./overlay-stage";
import { testScene, testSource } from "./test-scene";
import { useChat } from "./use-chat";
import { useDesignScale } from "./use-design-scale";
import { useTestOn, useTestStep } from "./use-test";

/** What a feed-driven layer gets. */
export interface OverlayLayerSlotProps {
  /** The feed with the playground frames, or null for none. */
  feed: ActivityFeed | null;
  /** The layer's cell in design pixels. Its content is laid out in rect.w x rect.h design pixels. */
  rect: LayerRect;
  /** The one platform whose characters show, or null for all platforms. */
  platform?: ActivityPlatform | null;
}

/**
 * Whether the characters layer can render (the playground, #664). The one switch for everything that depends on it:
 * while false the layer reads no activity feed (a socket costs provider quota; YouTube is polled only while one is
 * open), its per-layer source opens no live-room socket, its "Show on stream" control stays disabled and its OBS URL
 * is not offered.
 */
export const CHARACTERS_READY: boolean = true;

/** A failed characters layer stays empty on stream; the browser console (the OBS log) gets a fixed event. */
function charactersFailed(error: Error): void {
  console.error("characters_layer_failed", { cause: error.name });
}

/** The characters layer: the playground of the feed's frames. */
export function CharactersSlot({ feed, rect, platform = null }: Readonly<OverlayLayerSlotProps>): ReactNode {
  const all = usePlaygroundSource(feed);
  const source = useCallback(
    (now: number): PlaygroundView | null => {
      const view: PlaygroundView | null = all(now);
      return view && platform ? viewForPlatform(view, platform) : view;
    },
    [all, platform],
  );
  return (
    <CharactersLayer
      columns={rect.w / CELL_PX}
      rows={rect.h / CELL_PX}
      source={source}
      badges={{
        test: t("overlay.characters.badgeTest"),
        paused: t("overlay.characters.badgePaused"),
        highest: t("overlay.characters.highest"),
        blocks: t("overlay.characters.blocks"),
        round: roundBadge,
      }}
      onError={charactersFailed}
    />
  );
}

/** The badge of a bridge round: the call to type `!build`, the planks and the time left as m:ss, or the result. */
function roundBadge(round: RoundView): string {
  const vars = { laid: round.laid, need: round.need };
  if (round.result === "won") return t("overlay.characters.roundWonBadge", vars);
  if (round.result === "lost") return t("overlay.characters.roundLostBadge", vars);
  const time = `${Math.floor(round.seconds / 60)}:${String(round.seconds % 60).padStart(2, "0")}`;
  return t("overlay.characters.roundBadge", { ...vars, time });
}

/** Whether a page that renders `only` (null: the composition) shows the characters layer, so its feed needs frames. */
export function usesCharacters(layers: OverlayLayers, only: OverlayLayer | null): boolean {
  return CHARACTERS_READY && (only === null || only === "characters") && onStream(layers, "characters");
}

/**
 * Whether a page that renders `only` (null: the composition) shows the alerts layer or the goal layer of its output.
 * The two layers are part of `content`, and they read the alerts and the count of the goal from the activity feed.
 */
export function usesAlerts(layers: OverlayLayers, only: OverlayLayer | null): boolean {
  return (only === null || only === "content") && (onStream(layers, "alerts") || onStream(layers, "goal"));
}

/** Whether a page that renders `only` (null: the composition) needs the activity feed for an enabled layer. */
export function usesActivityFeed(layers: OverlayLayers, only: OverlayLayer | null): boolean {
  const chat: boolean = (only === null || only === "chat") && onStream(layers, "chat");
  return chat || usesCharacters(layers, only) || usesAlerts(layers, only);
}

/**
 * Whether a page that renders `only` lays out in the design canvas of the selected orientation, like the editor
 * preview. The composition (`only` null) and the content layers alone (`content`) do: their layers sit at cells. A
 * chat or characters layer alone fills the viewport.
 */
export function usesDesignCanvas(only: OverlayLayer | null): boolean {
  return only === null || only === "content";
}

/** The style of a scaler for a frame: its design size and the size of 1vw in it. */
export function frameStyle(orientation: Orientation): CSSProperties {
  const { w, h } = frameSize(orientation);
  return { width: w, height: h, "--vw": `${w / 100}px` } as CSSProperties;
}

/**
 * The design canvas for an OBS composition: the same `.ov-scaler` markup as the editor preview, in the frame of the
 * selected orientation, scaled to fit the viewport. At the frame's aspect ratio the scale is viewport width / frame
 * width, as in the preview. At another aspect ratio the whole canvas stays in view and the free space is at the
 * right or bottom.
 *
 * With `on` false the two boxes have no class: a chat or characters layer alone fills the viewport.
 */
export function DesignCanvas({
  on,
  orientation,
  children,
}: Readonly<{ on: boolean; orientation: Orientation; children: ReactNode }>): ReactNode {
  const frame = useRef<HTMLDivElement | null>(null);
  const { w, h } = frameSize(orientation);
  // Off, the frame is not measured: it may have no height.
  useDesignScale(frame, w, h, on);
  return (
    <div className={on ? "ov-design" : undefined} ref={frame}>
      <div className={on ? "ov-scaler" : undefined} style={on ? frameStyle(orientation) : undefined}>
        {children}
      </div>
    </div>
  );
}

function percent(value: number, total: number): string {
  return `${(value / total) * 100}%`;
}

/**
 * A layer box. Its content is rect.w x rect.h design pixels. In the composition the box sits at its cell, in % of
 * the frame, and the content scales to the box width. On its own (a per-layer OBS source) the box fills the
 * viewport and the content scales to fit inside it ("contain"), anchored to the bottom-right corner: the OBS source
 * size may not match the layer's aspect ratio, and chat grows from the bottom (newest row last), so the newest rows
 * stay visible and in place. The free space is left and above.
 *
 * `backgroundOpacity` sets `--ov-bg`, the card background opacity from 0 to 1. wasteland.css scales only the card
 * background of a content layer with it.
 */
function LayerBox({
  layer,
  rect,
  frame,
  alone,
  backgroundOpacity,
  test = false,
  children,
}: Readonly<{
  layer: GridLayer;
  rect: LayerRect;
  frame: { w: number; h: number };
  alone: boolean;
  /** A test plays sample data in the layer: the layer has the TEST tag. */
  test?: boolean;
  /** Percent of the card background that shows (LAYER_BACKGROUND). */
  backgroundOpacity?: number;
  children: ReactNode;
}>): ReactNode {
  const box = useRef<HTMLDivElement | null>(null);
  useDesignScale(box, rect.w, alone ? rect.h : undefined);
  const place: CSSProperties = alone
    ? { left: 0, top: 0, width: "100%", height: "100%" }
    : {
        left: percent(rect.x, frame.w),
        top: percent(rect.y, frame.h),
        width: percent(rect.w, frame.w),
        height: percent(rect.h, frame.h),
      };
  const style: CSSProperties =
    backgroundOpacity === undefined
      ? place
      : ({ ...place, "--ov-bg": String(backgroundOpacity / 100) } as CSSProperties);
  return (
    <div className="ov-layer" data-layer={layer} data-alone={alone || undefined} style={style} ref={box}>
      <div className="ov-layer-canvas" style={{ width: rect.w, height: rect.h }}>
        {children}
        {test && (
          <span className="wl-test" data-layer-test>
            {t("overlay.chat.test")}
          </span>
        )}
      </div>
    </div>
  );
}

/** The content of a layer inside its cell: centred, and scaled down to fit when it is larger than the cell. */
function ContentCell({
  scene,
  source,
  qr,
  hints,
}: Readonly<{ scene: OverlayScene; source: ContentSource; qr: boolean; hints: boolean }>): ReactNode {
  const box = useRef<HTMLDivElement | null>(null);
  useFitScale(box);
  return (
    <div className="ov-fit" ref={box}>
      <OverlayStage scene={scene} source={source} qr={qr} hints={hints} />
    </div>
  );
}

/** The content layers on stream: each layer shows its own source in its cell. */
function ContentLayers({
  scene,
  layers,
  frame,
  hints,
  test,
}: Readonly<{
  scene: OverlayScene;
  layers: OverlayLayers;
  frame: { w: number; h: number };
  hints: boolean;
  /** A test runs: `scene` is the sample scene, and each layer shows its sample. The QR codes do not show. */
  test: boolean;
}>): ReactNode {
  // A message banner that shows nothing has no box on stream, so its background does not stay there.
  const shown = (placed: PlacedContent): boolean =>
    hints || placed.layer !== "message" || shownMessage(scene.overlay, scene.now) !== "";
  return placedContent(layers)
    .filter(shown)
    .map((placed: PlacedContent) => (
      <LayerBox
        key={placed.layer}
        layer={placed.layer}
        rect={cellPixels(placed.rect)}
        frame={frame}
        alone={false}
        backgroundOpacity={placed.item.backgroundOpacity}
        test={test}
      >
        <ContentCell
          scene={scene}
          source={test ? testSource(placed.layer) : placed.source}
          qr={!test && placed.item.qr}
          hints={hints}
        />
      </LayerBox>
    ));
}

/**
 * The camera frame: a frame with a clear window. The streamer puts the camera in OBS under the overlay source and
 * makes it as large as the window. The frame has the look, the band width and the corner radius of `camera`, and
 * its round corners cover the corners of the camera picture. `hint` shows a text in the window of the editor
 * preview. The text never shows on stream.
 */
function CameraFrame({ camera, hint }: Readonly<{ camera: CameraLayer; hint: boolean }>): ReactNode {
  const style: CSSProperties & Record<`--${string}`, string> = {
    "--ov-camera-border": `${camera.border}px`,
    "--ov-camera-radius": `${camera.radius}px`,
  };
  return (
    <div className="ov-camera" data-overlay-camera={camera.style} style={style}>
      {hint && (
        <p className="ov-camera-hint" data-camera-hint>
          {t("overlay.camera.window")}
        </p>
      )}
    </div>
  );
}

/** Memoised, so a page re-render (like the 1 s server clock tick) does not re-render the chat. */
const ChatSlot = memo(function ChatSlot({
  feed,
  hideCommands,
  backgroundOpacity,
  samples,
  serverOffset,
  testUntil,
  platform,
}: Readonly<{
  feed: ActivityFeed | null;
  /** A boolean, not the layer object: a new layers snapshot (a poll update) keeps the memo when the flag is the same. */
  hideCommands: boolean;
  /** Percent of the card background that shows behind each message. */
  backgroundOpacity: number;
  samples?: readonly ActivityChat[];
  serverOffset: number;
  testUntil: number;
  /** The one platform that the output shows, also in a chat test. Null: each platform. */
  platform: ActivityPlatform | null;
}>): ReactNode {
  const test: boolean = useTestOn(testUntil, serverOffset);
  const chat: ChatView = useChat({ feed, samples, hideCommands, serverOffset, test, platform });
  // A new list when a test starts or ends: the cards of the other chat go at once and nothing on screen slides in.
  return (
    <>
      <ChatLayer key={test ? "test" : "chat"} chat={chat} backgroundOpacity={backgroundOpacity} />
      {test && (
        <span className="wl-test" data-chat-test>
          {t("overlay.chat.test")}
        </span>
      )}
    </>
  );
});

/**
 * The overlay: characters at the bottom, then the content layers, then chat on top. OBS and the editor preview render
 * this same component. Each layer shows at its cell when it is on stream. `only` renders one part alone for a
 * per-layer source: the chat or the characters fill the viewport, and `content` is the content layers at their
 * cells. Null renders them all.
 * `testUntil` is the server time when the test ends. During a test each layer shows sample data: the content layers
 * the sample scene (`testScene`), the alerts layer one sample alert after the other, and the goal a count that goes
 * up. Each such layer has the TEST tag. `charactersFeed` replaces `feed` for the characters. The
 * camera frame, the alerts and the goal are part of `content`. `hints` marks two things for the owner: the window of
 * the camera frame, and the place of a message banner that does not show. The picture of the studio sets it, and
 * the overlay page never.
 * The alerts layer shows the alert on stream of `feed`, and the goal layer the count of `feed`. The studio gives the
 * feed of the owner, so its picture shows the real chat, alerts and count. A caller with `samples` reads no feed: its
 * chat plays the samples, its alerts layer shows a sample banner, and its goal layer the count 0.
 */
export function OverlayComposition({
  scene,
  layers,
  only,
  feed,
  charactersFeed = feed,
  samples,
  serverOffset = 0,
  testUntil = 0,
  hints = false,
}: Readonly<{
  scene: OverlayScene;
  layers: OverlayLayers;
  only: OverlayLayer | null;
  feed: ActivityFeed | null;
  charactersFeed?: ActivityFeed | null;
  samples?: readonly ActivityChat[];
  serverOffset?: number;
  testUntil?: number;
  hints?: boolean;
}>): ReactNode {
  const shows = (layer: OverlayLayer): boolean => only === null || only === layer;
  const alone: boolean = only === "chat" || only === "characters";
  const frame = frameSize(layers.orientation);
  const chat: LayerRect | null = onStream(layers, "chat") ? layerPixels(layers, "chat") : null;
  const characters: LayerRect | null = onStream(layers, "characters") ? layerPixels(layers, "characters") : null;
  const camera: LayerRect | null = onStream(layers, "camera") ? layerPixels(layers, "camera") : null;
  const alerts: LayerRect | null = onStream(layers, "alerts") ? layerPixels(layers, "alerts") : null;
  const goal: LayerRect | null = onStream(layers, "goal") ? layerPixels(layers, "goal") : null;
  // An output that shows Twitch only drops the chat, the characters and the alerts of the other platforms. A preview
  // does the same, so the owner sees what the output shows. The goal shows on each output.
  const platform: ActivityPlatform | null = shownPlatform(layers);
  // A test: each second is one step of the sample data. The chat and the characters play their own samples.
  const second: number | null = useTestStep(testUntil, serverOffset, 1_000);
  const test: boolean = second !== null;
  const contentScene: OverlayScene = useMemo(
    () => (second === null ? scene : testScene(scene, second * 1_000)),
    [scene, second],
  );
  const chatSamples: readonly ActivityChat[] | undefined = useMemo(
    () => (platform && samples ? samples.filter((row: ActivityChat): boolean => row.platform === platform) : samples),
    [samples, platform],
  );
  return (
    <div className="ov-composition" data-overlay-only={only ?? undefined} data-overlay-platform={platform ?? undefined}>
      {shows("characters") && characters && (
        <LayerBox layer="characters" rect={characters} frame={frame} alone={alone}>
          <CharactersSlot feed={charactersFeed} rect={characters} platform={platform} />
        </LayerBox>
      )}
      {shows("content") && (
        <ContentLayers scene={contentScene} layers={layers} frame={frame} hints={hints} test={test} />
      )}
      {shows("content") && camera && (
        <LayerBox layer="camera" rect={camera} frame={frame} alone={false}>
          <CameraFrame camera={layers.camera} hint={hints} />
        </LayerBox>
      )}
      {shows("content") && alerts && (
        <LayerBox layer="alerts" rect={alerts} frame={frame} alone={false}>
          <AlertsLayer
            feed={feed}
            serverOffset={serverOffset}
            platform={platform}
            sample={samples !== undefined}
            testUntil={testUntil}
          />
        </LayerBox>
      )}
      {shows("content") && goal && (
        <LayerBox layer="goal" rect={goal} frame={frame} alone={false} test={test}>
          <GoalLayer feed={feed} goal={layers.goal} testSecond={second} />
        </LayerBox>
      )}
      {shows("chat") && chat && (
        <LayerBox layer="chat" rect={chat} frame={frame} alone={alone}>
          <ChatSlot
            feed={feed}
            hideCommands={layers.chat.hideCommands}
            backgroundOpacity={layers.chat.backgroundOpacity}
            samples={chatSamples}
            serverOffset={serverOffset}
            testUntil={testUntil}
            platform={platform}
          />
        </LayerBox>
      )}
    </div>
  );
}

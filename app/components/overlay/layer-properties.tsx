import { useContext, useId, type ReactNode } from "react";
import { t, tAround, type MessageId } from "../../i18n";
import { withEnabled, withItem, withPlaced } from "../../lib/layer-geometry";
import { MASH_NAME } from "../../lib/mash";
import { channelsSectionPath } from "../../lib/shell";
import type { AlertRule, AlertRuleId } from "../../lib/alerts";
import {
  CAMERA_BORDER,
  CAMERA_RADIUS,
  CAMERA_STYLES,
  GRID,
  LAYER_BACKGROUND,
  isContentLayer,
  layerEnabled,
  type CameraLayer,
  type CameraStyle,
  type CellRect,
  type ContentLayer,
  type GoalLayer,
  type GridLayer,
  type Orientation,
  type OverlayLayers,
} from "../../lib/overlay-layers";
import { setShowAnswered, unansweredTopics, useShowAnswered } from "../../lib/show-answered";
import type { OverlayData, OverlayMessageStyle } from "../../types";
import { ChatDeliveryContext } from "../channels/use-live-channels";
import { Icon } from "../ui/icon";
import { IconButton } from "../ui/icon-button";
import { Select, type SelectOption } from "../ui/select";
import type { ActivityFeed } from "./activity-feed";
import { AlertRulesTable } from "./alerts-settings";
import { CharactersControls, type CharactersControl } from "./characters-controls";
import { GoalSettings } from "./goal-settings";
import { LAYER_NAMES } from "./layout-grid";
import { CHARACTERS_READY } from "./overlay-composition";
import type { EditTiming } from "./use-layer-draft";

// Must match overlay_state_message_check.
export const OVERLAY_MESSAGE_MAX = 120;

/** The styles of the message banner and their names. */
export const MESSAGE_STYLES: readonly [OverlayMessageStyle, MessageId][] = [
  ["info", "overlay.style.info"],
  ["hype", "overlay.style.hype"],
];

/** The overlay settings that are not in the layers. `POST /api/overlay` saves them. */
export type OverlayAction =
  | { action: "showResults"; on: boolean }
  | { action: "message"; text: string; style: OverlayMessageStyle; hideAfter?: number };

/** Changes the layers as shown. `when` is "idle" for a change that saves after a pause, like a slider step. */
export type ChangeLayers = (update: (current: OverlayLayers) => OverlayLayers, when?: EditTiming) => void;

/** What the settings of one layer read and change. */
interface SettingsProps {
  /** The layers as shown: saved plus local edits. */
  layers: OverlayLayers;
  data: OverlayData;
  change: ChangeLayers;
}

/** The value of the poll picker for "Latest active poll": a poll layer without a ref. Poll IDs are UUIDs. */
const LATEST_POLL = "latest";

// The picker names the author of each viewer poll.
function pollLabel(poll: OverlayData["polls"][number]): string {
  const title: string = poll.mash ? `${MASH_NAME}: ${poll.title}` : poll.title;
  return poll.byOwner ? title : t("overlay.pollBy", { title, author: poll.author });
}

/** A labelled picker for the poll, topic or card of a layer. `empty` shows when the page has nothing to pick. */
function RefPicker({
  label,
  options,
  value,
  empty,
  onPick,
}: Readonly<{
  label: string;
  options: readonly SelectOption[];
  value: string | undefined;
  empty: string;
  onPick: (value: string) => void;
}>): ReactNode {
  const labelId: string = useId();
  return (
    <div className="ov-props-field" data-props-ref>
      <span className="field-label" id={labelId}>
        {label}
      </span>
      {options.length > 0 ? (
        <Select labelledBy={labelId} options={options} placeholder={label} value={value} onValueChange={onPick} />
      ) : (
        <p className="muted ov-comp-note">{empty}</p>
      )}
    </div>
  );
}

function PollSettings({ layers, data, change }: Readonly<SettingsProps>): ReactNode {
  const options: SelectOption[] = [
    { value: LATEST_POLL, label: t("overlay.props.latestPoll"), icon: "polls" },
    ...data.polls.map(
      (poll): SelectOption => ({ value: poll.id, label: pollLabel(poll), icon: poll.mash ? "zap" : "poll-choice" }),
    ),
  ];
  return (
    <>
      <RefPicker
        label={t("overlay.pickPoll")}
        options={options}
        value={layers.items.poll.ref ?? LATEST_POLL}
        empty=""
        onPick={(value: string) => {
          const ref: string | null = value === LATEST_POLL ? null : value;
          change((current: OverlayLayers) => withItem(current, "poll", { ref }));
        }}
      />
      {data.polls.length === 0 && <p className="muted ov-comp-note">{t("overlay.noPolls")}</p>}
    </>
  );
}

/**
 * The topic of the topic layer. Topics whose comments all have an answer stay out of the list, and the card steps
 * only through comments without an answer, unless "Show answered" is on. The topic on the card stays in the list.
 */
function TopicSettings({ layers, data, change }: Readonly<SettingsProps>): ReactNode {
  const showAnswered: boolean = useShowAnswered();
  const onCard: string | null = layers.items.topic.ref;
  const topics: OverlayData["topics"] = showAnswered ? data.topics : unansweredTopics(data.topics, onCard);
  return (
    <>
      <RefPicker
        label={t("overlay.pickTopic")}
        options={topics.map((topic): SelectOption => ({ value: topic.id, label: topic.title, icon: "topics" }))}
        value={onCard ?? undefined}
        empty={t(data.topics.length > 0 ? "overlay.allTopicsAnswered" : "overlay.noTopics")}
        onPick={(ref: string) => change((current: OverlayLayers) => withItem(current, "topic", { ref }))}
      />
      {data.topics.length > 0 && (
        <label className="choice">
          <input
            type="checkbox"
            checked={showAnswered}
            onChange={(event) => setShowAnswered(event.currentTarget.checked)}
            data-props-show-answered
          />
          <span>{t("overlay.showAnswered")}</span>
        </label>
      )}
    </>
  );
}

function CardSettings({ layers, data, change }: Readonly<SettingsProps>): ReactNode {
  return (
    <RefPicker
      label={t("overlay.pickCard")}
      options={data.cards.map((card): SelectOption => ({ value: card.id, label: card.title }))}
      // A card layer without a ref shows the first card.
      value={layers.items.card.ref ?? data.cards[0]?.id}
      empty={t("overlay.noCards")}
      onPick={(ref: string) => change((current: OverlayLayers) => withItem(current, "card", { ref }))}
    />
  );
}

/** Examples of chat commands beside "Hide commands". Commands are not translated. */
const COMMAND_EXAMPLES: readonly string[] = ["!jump", "!dig"];

function ChatSettings({ layers, change }: Readonly<Pick<SettingsProps, "layers" | "change">>): ReactNode {
  const [downBefore, downAfter] = tAround("overlay.comp.chatDown", "link");
  // The chat is on stream, and no connected platform delivers chat at the moment.
  const down: boolean = !useContext(ChatDeliveryContext) && layerEnabled(layers, "chat");
  return (
    <>
      {down && (
        <p className="ch-problem ov-comp-note" data-comp-chat-down>
          <Icon name="warning" size={16} />
          <span>
            {downBefore}
            <a className="text-link" href={channelsSectionPath}>
              {t("overlay.comp.chatDownLink")}
            </a>
            {downAfter}
          </span>
        </p>
      )}
      <label className="choice ov-props-commands">
        <input
          type="checkbox"
          checked={layers.chat.hideCommands}
          onChange={(event) => {
            const hideCommands: boolean = event.currentTarget.checked;
            change((current: OverlayLayers) => ({ ...current, chat: { ...current.chat, hideCommands } }));
          }}
          data-props-commands
        />
        <span>{t("overlay.comp.hideCommands")}</span>
        {COMMAND_EXAMPLES.map((command: string) => (
          <code key={command} className="ov-props-chip">
            {command}
          </code>
        ))}
      </label>
    </>
  );
}

/** The background opacity of a layer. The preview follows each step. The save waits for a pause. */
function BackgroundRange({
  label,
  value,
  onValue,
}: Readonly<{ label: string; value: number; onValue: (percent: number) => void }>): ReactNode {
  return (
    <PropsRange
      label={label}
      value={value}
      limits={LAYER_BACKGROUND}
      text={t("overlay.comp.chatBackgroundValue", { percent: value })}
      onValue={onValue}
      data-props-background
    />
  );
}

/** A labelled slider with its value beside the label. `text` is the value in words, also for a screen reader. */
function PropsRange({
  label,
  value,
  limits,
  text,
  onValue,
  ...data
}: Readonly<{
  label: string;
  value: number;
  limits: Readonly<{ min: number; max: number; step: number }>;
  text: string;
  onValue: (value: number) => void;
  [key: `data-${string}`]: boolean;
}>): ReactNode {
  const inputId: string = useId();
  return (
    <div className="ov-comp-range" {...data}>
      <label htmlFor={inputId}>{label}</label>
      <input
        id={inputId}
        type="range"
        min={limits.min}
        max={limits.max}
        step={limits.step}
        value={value}
        aria-valuetext={text}
        onChange={(event) => onValue(event.currentTarget.valueAsNumber)}
      />
      {/* The slider already names the value (aria-valuetext), so a screen reader skips this copy. */}
      <span className="ov-comp-range-value" aria-hidden="true" data-props-range-value>
        {text}
      </span>
    </div>
  );
}

/** The background slider of a layer. Only the chat and the content layers have one. */
function LayerBackground({
  layer,
  layers,
  change,
}: Readonly<{ layer: GridLayer; layers: OverlayLayers; change: ChangeLayers }>): ReactNode {
  if (layer === "chat")
    return (
      <BackgroundRange
        label={t("overlay.comp.chatBackground")}
        value={layers.chat.backgroundOpacity}
        onValue={(backgroundOpacity: number) =>
          change((current: OverlayLayers) => ({ ...current, chat: { ...current.chat, backgroundOpacity } }), "idle")
        }
      />
    );
  if (!isContentLayer(layer)) return null;
  return (
    <BackgroundRange
      label={t("overlay.props.background")}
      value={layers.items[layer].backgroundOpacity}
      onValue={(backgroundOpacity: number) =>
        change((current: OverlayLayers) => withItem(current, layer, { backgroundOpacity }), "idle")
      }
    />
  );
}

/**
 * The QR code toggle of a content layer: an icon button that is pressed while the card shows its code. The message
 * banner has no page to open, so it has no toggle.
 */
function QrSetting({
  layer,
  layers,
  change,
}: Readonly<{ layer: GridLayer; layers: OverlayLayers; change: ChangeLayers }>): ReactNode {
  if (!isContentLayer(layer) || layer === "message") return null;
  const qr: boolean = layers.items[layer].qr;
  return (
    <IconButton
      label={t("overlay.props.qr")}
      icon="qr"
      aria-pressed={qr}
      onClick={() => change((current: OverlayLayers) => withItem(current, layer, { qr: !qr }))}
      data-props-qr
    />
  );
}

/** The settings that only one content layer has: what the poll, the topic and the community card show. */
function ContentSettings({ layer, ...props }: Readonly<SettingsProps & { layer: ContentLayer }>): ReactNode {
  if (layer === "poll") return <PollSettings {...props} />;
  if (layer === "topic") return <TopicSettings {...props} />;
  if (layer === "card") return <CardSettings {...props} />;
  return null;
}

const CAMERA_STYLE_NAMES: Readonly<Record<CameraStyle, MessageId>> = {
  plate: "overlay.camera.style.plate",
  line: "overlay.camera.style.line",
  double: "overlay.camera.style.double",
  glow: "overlay.camera.style.glow",
  corners: "overlay.camera.style.corners",
};

/** The look of the camera frame, the width of its band and the radius of its corners. Corners have no radius. */
function CameraSettings({ layers, change }: Readonly<Pick<SettingsProps, "layers" | "change">>): ReactNode {
  const camera: CameraLayer = layers.camera;
  const set = (patch: Partial<CameraLayer>, when: EditTiming = "now"): void =>
    change((current: OverlayLayers) => ({ ...current, camera: { ...current.camera, ...patch } }), when);
  return (
    <>
      <fieldset className="ov-seg-field">
        <legend className="field-label">{t("overlay.camera.style")}</legend>
        <div className="seg ov-props-styles">
          {CAMERA_STYLES.map((style: CameraStyle) => (
            <button
              key={style}
              type="button"
              aria-pressed={camera.style === style}
              onClick={() => set({ style })}
              data-props-camera-style={style}
            >
              {t(CAMERA_STYLE_NAMES[style])}
            </button>
          ))}
        </div>
      </fieldset>
      <PropsRange
        label={t("overlay.camera.border")}
        value={camera.border}
        limits={CAMERA_BORDER}
        text={t("overlay.camera.pixels", { n: camera.border })}
        onValue={(border: number) => set({ border }, "idle")}
        data-props-camera-border
      />
      {camera.style !== "corners" && (
        <PropsRange
          label={t("overlay.camera.radius")}
          value={camera.radius}
          limits={CAMERA_RADIUS}
          text={t("overlay.camera.pixels", { n: camera.radius })}
          onValue={(radius: number) => set({ radius }, "idle")}
          data-props-camera-radius
        />
      )}
    </>
  );
}

/** The whole grid of `orientation`: the cell of characters that fill the screen. */
function fullScreen(orientation: Orientation): CellRect {
  return { c: 0, r: 0, w: GRID[orientation].cols, h: GRID[orientation].rows };
}

/** The lower half of the grid: where characters that leave the full screen go. */
function lowerHalf(orientation: Orientation): CellRect {
  const { cols, rows } = GRID[orientation];
  return { c: 0, r: Math.floor(rows / 2), w: cols, h: rows - Math.floor(rows / 2) };
}

/**
 * "Fill the screen" of the characters: pressed while they have the whole grid. The characters stay behind the other
 * layers, so the cards keep their places over them. A second press gives them the lower half of the grid.
 */
function CharactersScreen({ layers, change }: Readonly<Pick<SettingsProps, "layers" | "change">>): ReactNode {
  const orientation: Orientation = layers.orientation;
  const rect: CellRect | null = layers.cells[orientation].characters;
  const full: CellRect = fullScreen(orientation);
  const filled: boolean = rect !== null && rect.w === full.w && rect.h === full.h;
  return (
    <button
      type="button"
      className="small-button ov-props-fill"
      aria-pressed={filled}
      onClick={() =>
        change(
          (current: OverlayLayers) =>
            withPlaced(current, current.orientation, "characters", filled ? lowerHalf(orientation) : full) ?? current,
        )
      }
      data-props-fill
    >
      <Icon name="maximize" size={16} />
      {t("overlay.characters.fill")}
    </button>
  );
}

/** `layers` with some fields of one alert rule replaced. */
export function withRule(layers: OverlayLayers, rule: AlertRuleId, patch: Partial<AlertRule>): OverlayLayers {
  const rules = { ...layers.alerts.rules, [rule]: { ...layers.alerts.rules[rule], ...patch } };
  return { ...layers, alerts: { ...layers.alerts, rules } };
}

/** `layers` with some fields of the goal replaced. */
export function withGoal(layers: OverlayLayers, patch: Partial<GoalLayer>): OverlayLayers {
  return { ...layers, goal: { ...layers.goal, ...patch } };
}

/**
 * The details panel of the studio, for the selected layer. The head has the name of the layer and the eye that
 * shows the layer on stream or hides it. The body has what the layer shows first (the poll, the topic or the card),
 * then its live controls (`live`), then its settings, with the QR code toggle beside the background slider. The
 * layer leaves the grid by the remove button on the grid. With no layer (`layer` null) a hint shows. Layer settings
 * save through `change` like grid edits. The goal layer has its settings and its count (`feed`).
 */
export function LayerProperties({
  layer,
  live,
  characters,
  feed,
  ...props
}: Readonly<
  SettingsProps & {
    /** The selected layer when it is on the grid, or null. */
    layer: GridLayer | null;
    /** The live controls of the selected layer. Null for a layer that has none. */
    live: ReactNode;
    characters: CharactersControl;
    /** The owner's activity feed, for the count of the goal. Null while it is closed. */
    feed: ActivityFeed | null;
  }
>): ReactNode {
  const titleId: string = useId();
  const { layers, change } = props;
  const rect: CellRect | null = layer && layers.cells[layers.orientation][layer];
  if (layer === null || rect === null)
    return (
      <section className="ov-props" aria-labelledby={titleId} data-comp-props="">
        <div className="ov-props-body">
          <h3 className="ov-props-name" id={titleId}>
            {t("overlay.props.none")}
          </h3>
          <p className="muted ov-comp-note">{t("overlay.props.noneHint")}</p>
        </div>
      </section>
    );
  const onAir: boolean = layerEnabled(layers, layer);
  return (
    <section className="ov-props" aria-labelledby={titleId} data-comp-props={layer}>
      <div className="ov-props-head">
        <h3 className="ov-props-name" id={titleId}>
          {t(LAYER_NAMES[layer])}
        </h3>
        <IconButton
          label={t("overlay.props.show")}
          title={t(onAir ? "overlay.props.shown" : "overlay.props.hidden")}
          icon={onAir ? "eye" : "eye-off"}
          className="ov-props-eye"
          aria-pressed={onAir}
          disabled={layer === "characters" && !CHARACTERS_READY}
          onClick={() => change((current: OverlayLayers) => withEnabled(current, layer, !onAir))}
          data-props-show
        />
      </div>
      <div className="ov-props-body">
        {isContentLayer(layer) && <ContentSettings layer={layer} {...props} />}
        {live}
        {layer === "chat" && <ChatSettings layers={layers} change={change} />}
        {layer === "characters" && (
          <>
            <CharactersScreen layers={layers} change={change} />
            <CharactersControls
              control={characters}
              timeout={layers.characters.timeout}
              onTimeout={(timeout: number) =>
                change((current: OverlayLayers) => ({ ...current, characters: { ...current.characters, timeout } }))
              }
              pushEnabled={layers.characters.pushEnabled}
              onPushEnabled={(pushEnabled: boolean) =>
                change((current: OverlayLayers) => ({ ...current, characters: { ...current.characters, pushEnabled } }))
              }
              max={layers.characters.max}
              onMax={(max: number) =>
                change((current: OverlayLayers) => ({ ...current, characters: { ...current.characters, max } }))
              }
            />
          </>
        )}
        {layer === "camera" && <CameraSettings layers={layers} change={change} />}
        {layer === "alerts" && (
          <AlertRulesTable
            rules={layers.alerts.rules}
            onRule={(rule: AlertRuleId, patch: Partial<AlertRule>, when: EditTiming) =>
              change((current: OverlayLayers) => withRule(current, rule, patch), when)
            }
          />
        )}
        {layer === "goal" && (
          <GoalSettings
            goal={layers.goal}
            feed={feed}
            onGoal={(patch: Partial<GoalLayer>, when: EditTiming) =>
              change((current: OverlayLayers) => withGoal(current, patch), when)
            }
          />
        )}
        <div className="ov-props-row">
          <QrSetting layer={layer} layers={layers} change={change} />
          <LayerBackground layer={layer} layers={layers} change={change} />
        </div>
      </div>
    </section>
  );
}

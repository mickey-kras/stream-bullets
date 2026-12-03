import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { t, type MessageId } from "../../i18n";
import { withItem, withPlaced, withRemoved } from "../../lib/layer-geometry";
import {
  GRID_LAYERS,
  ORIENTATIONS,
  onAnyOutput,
  onStream,
  type CellRect,
  type GridLayer,
  type LayerCells,
  type OverlayLayers,
  type Orientation,
} from "../../lib/overlay-layers";
import type { OverlayState } from "../../types";
import type { LayoutAction, OverlayLayouts } from "../../lib/overlay-layouts";
import { announce } from "../a11y/announcer";
import { motionReduced } from "../station/motion";
import { Icon } from "../ui/icon";
import type { ActivityFeed } from "./activity-feed";
import { type CharactersControl, useCharactersControl } from "./characters-controls";
import { LayerPalette } from "./layer-palette";
import { LayoutPicker, type LayoutAct } from "./layout-picker";
import { LayerProperties, type ChangeLayers } from "./layer-properties";
import {
  GridHelp,
  LAYER_NAMES,
  LayoutGrid,
  type LayoutGridHandle,
  type PreviewBackground,
  type RemoveDrop,
} from "./layout-grid";
import { CHARACTERS_READY } from "./overlay-composition";
import type { OverlayScene } from "./overlay-stage";
import { StepHeading } from "./step-heading";
import { StudioTest } from "./studio-test";
import { useLayerDraft, type EditorError, type EditTiming } from "./use-layer-draft";

const BACKGROUNDS: readonly (readonly [PreviewBackground, MessageId])[] = [
  ["checker", "overlay.comp.bgChecker"],
  ["game", "overlay.comp.bgGame"],
];
const ORIENTATION_NAMES: Readonly<Record<Orientation, MessageId>> = {
  horizontal: "overlay.grid.horizontal",
  vertical: "overlay.grid.vertical",
};

/**
 * The save error under the editor. The error of a change sent while leaving can show when the editor opens, below
 * the visible part of the page, so it scrolls into view (at once with reduced motion).
 */
function EditorAlert({ error }: Readonly<{ error: EditorError }>): ReactNode {
  const box = useRef<HTMLParagraphElement | null>(null);
  const { leaving } = error;
  useEffect(() => {
    if (!leaving) return;
    box.current?.scrollIntoView({ block: "nearest", behavior: motionReduced() ? "auto" : "smooth" });
  }, [error, leaving]);
  const text: string = leaving
    ? t("overlay.comp.leaveFailed", { error: error.message })
    : t("overlay.comp.failed", { error: error.message });
  return (
    <p className="ov-comp-error" role="alert" data-comp-error ref={box}>
      {text}
    </p>
  );
}

/**
 * `layers` with `layer` on the grid at `rect`. A topic layer that comes on the grid without a topic takes
 * `topic`, the newest topic of the page. The grid checks a cell before it places a layer, so a cell that no longer
 * fits changes nothing.
 */
function placedLayers(layers: OverlayLayers, layer: GridLayer, rect: CellRect, topic: string | null): OverlayLayers {
  const orientation: Orientation = layers.orientation;
  const placed: OverlayLayers | null = withPlaced(layers, orientation, layer, rect);
  if (!placed) return layers;
  const added: boolean = layers.cells[orientation][layer] === null;
  const pick: boolean = layer === "topic" && added && placed.items.topic.ref === null && topic !== null;
  return pick ? withItem(placed, "topic", { ref: topic }) : placed;
}

/** Where this browser keeps the lock of the layout. */
const LOCK_KEY = "sb.studio.locked";
// The lock for when storage is blocked, and for each editor of the page at once.
let lockInMemory: boolean | null = null;
const lockListeners = new Set<() => void>();

function subscribeLock(listener: () => void): () => void {
  lockListeners.add(listener);
  return (): void => {
    lockListeners.delete(listener);
  };
}

function storedLock(): boolean {
  if (lockInMemory !== null) return lockInMemory;
  try {
    return globalThis.localStorage?.getItem(LOCK_KEY) === "1";
  } catch {
    // Storage is blocked: the layout starts open for changes.
    return false;
  }
}

function keepLock(locked: boolean): void {
  lockInMemory = locked;
  try {
    globalThis.localStorage?.setItem(LOCK_KEY, locked ? "1" : "0");
  } catch {
    // Storage is blocked: the lock holds until the page closes.
  }
  for (const listener of lockListeners) listener();
}

/** The lock of the layout, kept in this browser. Open on the server and at the start, then as stored. */
function useLayoutLock(): boolean {
  return useSyncExternalStore(subscribeLock, storedLock, (): boolean => false);
}

/**
 * "On stream" in Streamer tools: the studio. It shows what OBS shows, and the owner changes it here.
 *
 * - The toolbar is one line: the title, the output tabs, the layout list with the icon buttons that save a new
 *   layout, reset a preset and start the test, "Lock the layout", the preview background, and the note that changes
 *   are live.
 * - The layer band is one row of chips across the studio (LayerPalette). `summaries` gives the short live state of
 *   some layers.
 * - Below it, the layout grid of the selected output is over a preview with the real content of `feed`, the one
 *   activity socket of the page. Beside the grid is the details panel of the selected layer, at the height of the
 *   grid: its live controls (`live`), then its settings. On a narrow screen the panel is below the grid.
 * - The help for the grid is closed until the owner opens it.
 *
 * A locked layout takes no move, resize, add or remove. The owner still selects a layer and uses the details panel.
 * The lock stays in this browser. Layer edits go live at once.
 */
export function CompositionEditor({
  scene,
  state,
  onSaved,
  layouts,
  layoutBusy,
  layoutAct,
  feed,
  serverOffset,
  summaries,
  live,
}: Readonly<{
  scene: OverlayScene;
  /** The newest saved or live state, with the layers. */
  state: OverlayState;
  onSaved: (overlay: OverlayState) => void;
  /** The saved layouts of each output, and the layout on stream. */
  layouts: OverlayLayouts;
  /** True while a layout action saves. */
  layoutBusy: boolean;
  layoutAct: LayoutAct;
  /** The activity feed of the page. With the characters layer on stream, it also has the playground. */
  feed: ActivityFeed;
  /** Server time minus the time of this device. */
  serverOffset: number;
  /** The short live state of some layers, for the layer band. */
  summaries: Readonly<Partial<Record<GridLayer, string>>>;
  /** The live controls of a layer, for the details panel. Null for a layer that has none. */
  live: (layer: GridLayer) => ReactNode;
}>): ReactNode {
  const { layers } = state;
  const titleId: string = useId();
  const orientationNoteId: string = useId();
  const [background, setBackground] = useState<PreviewBackground>("checker");
  const locked: boolean = useLayoutLock();
  // The selected layer of the grid. It is here, not in the grid, so that other controls can read and set it.
  const [selected, setSelected] = useState<GridLayer | null>(null);
  const grid = useRef<LayoutGridHandle | null>(null);
  // The band takes a layer that a pointer drags off the grid: the grid reads its box and sets what it shows.
  const palette = useRef<HTMLFieldSetElement | null>(null);
  const [removeDrop, setRemoveDrop] = useState<RemoveDrop | null>(null);
  const { shown, status, error, edit, flush } = useLayerDraft(layers, onSaved);
  // True while a layout action runs: the grid edits save first, and the grid takes no edit.
  const [switching, setSwitching] = useState<boolean>(false);
  const actOnLayout: LayoutAct = async (action: LayoutAction): Promise<boolean> => {
    setSwitching(true);
    try {
      await flush();
      return await layoutAct(action);
    } finally {
      setSwitching(false);
    }
  };
  const orientation: Orientation = shown.orientation;
  const cells: LayerCells = shown.cells[orientation];
  // The server checks the saved layers, so an unsaved draft does not make the test or the controls available. The
  // feed of the page has the playground while the saved characters layer is on stream.
  const charactersOn: boolean = CHARACTERS_READY && onStream(layers, "characters");
  const characters: CharactersControl = useCharactersControl(charactersOn ? feed : null, charactersOn, scene.now);
  const placed: GridLayer[] = GRID_LAYERS.filter((layer: GridLayer): boolean => cells[layer] !== null);
  // The details panel shows the selected layer while it is on the grid of this orientation.
  const active: GridLayer | null = selected && cells[selected] ? selected : null;

  const change: ChangeLayers = (update: (current: OverlayLayers) => OverlayLayers, when: EditTiming = "now"): void => {
    if (!switching) edit(update, when);
  };
  const newestTopic: string | null = scene.data.topics[0]?.id ?? null;
  const place = (layer: GridLayer, rect: CellRect, when: EditTiming): void =>
    change((current: OverlayLayers) => placedLayers(current, layer, rect, newestTopic), when);
  const remove = (layer: GridLayer): void =>
    change((current: OverlayLayers) => withRemoved(current, current.orientation, layer));
  // The grid tells its own selections. A selection from the band is told here.
  const selectChip = (layer: GridLayer): void => {
    setSelected(layer);
    announce(t("overlay.grid.selected", { layer: t(LAYER_NAMES[layer]) }));
  };
  // The Remove button goes away with its layer: the focus moves to the chip of that layer in the band.
  const removeSelected = (layer: GridLayer): void => {
    remove(layer);
    announce(t("overlay.grid.removed", { layer: t(LAYER_NAMES[layer]) }));
    palette.current?.querySelector<HTMLButtonElement>(`[data-comp-layer="${layer}"]`)?.focus();
  };

  let statusText: string = "";
  if (status === "saving") statusText = t("overlay.comp.saving");
  else if (status === "saved") statusText = t("overlay.comp.saved");

  return (
    <section
      className="ov-step tl-part ov-comp"
      aria-labelledby={titleId}
      data-step="build"
      data-live-part="stream"
      data-composition-editor
    >
      <div className="ov-comp-bar" data-comp-toolbar>
        <StepHeading id={titleId} title={t("overlay.comp.onStream")} />
        <fieldset className="ov-seg-field">
          <legend className="sr-only">{t("overlay.grid.orientation")}</legend>
          <div className="seg">
            {ORIENTATIONS.map((value: Orientation) => (
              <button
                key={value}
                type="button"
                aria-pressed={orientation === value}
                aria-describedby={orientationNoteId}
                onClick={() => change((current: OverlayLayers) => ({ ...current, orientation: value }))}
                data-comp-orientation={value}
              >
                {t(ORIENTATION_NAMES[value])}
              </button>
            ))}
          </div>
          <p className="sr-only" id={orientationNoteId} data-comp-orientation-note>
            {t("overlay.grid.orientationNote")}
          </p>
        </fieldset>
        <LayoutPicker
          output={orientation}
          layers={shown}
          layouts={layouts}
          busy={layoutBusy || switching}
          act={actOnLayout}
        >
          <StudioTest
            chatUntil={state.chatTestUntil}
            now={scene.now}
            chatOn={onStream(layers, "chat")}
            alertsOn={onAnyOutput(layers, "alerts")}
            characters={characters}
            onSaved={onSaved}
          />
        </LayoutPicker>
        <button
          type="button"
          className="ov-comp-lock"
          aria-pressed={locked}
          onClick={() => keepLock(!locked)}
          data-comp-lock
        >
          <Icon name="lock" size={18} />
          {t("overlay.comp.lock")}
        </button>
        <fieldset className="ov-seg-field">
          <legend className="sr-only">{t("overlay.comp.background")}</legend>
          <div className="seg">
            {BACKGROUNDS.map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={background === value}
                onClick={() => setBackground(value)}
                data-comp-background={value}
              >
                {t(label)}
              </button>
            ))}
          </div>
        </fieldset>
        <p className="ov-live-note" data-comp-live-note>
          <span className="ov-live-dot" aria-hidden="true" />
          {t("overlay.comp.liveNote")}
        </p>
      </div>
      <LayerPalette
        placed={placed}
        selected={active}
        locked={locked}
        summaries={summaries}
        grid={grid}
        onSelect={selectChip}
        drop={removeDrop}
        ref={palette}
      />
      <div className="ov-desk" data-orientation={orientation}>
        <LayoutGrid
          ref={grid}
          layers={shown}
          scene={scene}
          background={background}
          feed={feed}
          testUntil={state.chatTestUntil}
          serverOffset={serverOffset}
          locked={locked}
          selected={active}
          onSelect={setSelected}
          onPlace={place}
          onRemove={remove}
          removeZone={palette}
          onRemoveDrop={setRemoveDrop}
        />
        <LayerProperties
          layer={active}
          live={active && live(active)}
          layers={shown}
          data={scene.data}
          change={change}
          characters={characters}
          feed={feed}
          onRemove={locked ? null : removeSelected}
        />
        <div className="ov-desk-foot">
          <output className="ov-comp-status">{statusText}</output>
          {error && <EditorAlert error={error} />}
        </div>
      </div>
      <GridHelp orientation={orientation} />
    </section>
  );
}

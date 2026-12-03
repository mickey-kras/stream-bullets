import {
  useId,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { t } from "../../i18n";
import type { GridLayer } from "../../lib/overlay-layers";
import { LAYER_NAMES, type LayoutGridHandle, type RemoveDrop } from "./layout-grid";

/**
 * The layers of the layer band, in the sequence of the band: the content and the recognition layers that the owner
 * runs during a stream come first. Each layer of the grid is in the band one time.
 */
export const BAND_LAYERS: readonly GridLayer[] = [
  "poll",
  "topic",
  "message",
  "alerts",
  "goal",
  "chat",
  "characters",
  "camera",
  "next",
  "card",
  "support",
];

/** A press that moves this many pixels is a drag, not a click. */
const DRAG_START_PX = 6;

interface Point {
  x: number;
  y: number;
}

/**
 * One layer. Off the grid: a click, Enter or Space adds it at the first free place, and a drag (mouse, touch or pen)
 * carries the chip to the grid and drops the layer at the pointer. On the grid: the chip shows a dot, and a click,
 * Enter or Space selects the layer. `summary` is a short live state of the layer, such as the vote count of the
 * poll. The chip uses pointer events, not the HTML drag and drop API: that API does not work with touch. With
 * `locked`, a chip of a layer that is off the grid is not available.
 */
function PaletteChip({
  layer,
  placed,
  selected,
  locked,
  summary,
  grid,
  onSelect,
  hintId,
}: Readonly<{
  layer: GridLayer;
  placed: boolean;
  selected: boolean;
  locked: boolean;
  summary: string | undefined;
  grid: RefObject<LayoutGridHandle | null>;
  onSelect: (layer: GridLayer) => void;
  hintId: string;
}>): ReactNode {
  // Where the press started. Null: no press.
  const from = useRef<Point | null>(null);
  // How far the chip is from its place during a drag. Null: no drag.
  const [offset, setOffset] = useState<Point | null>(null);
  // The browser sends a click after the release of a drag. That click must not add the layer.
  const dragged = useRef<boolean>(false);

  const end = (): void => {
    from.current = null;
    setOffset(null);
  };
  const pointerDown = (event: PointerEvent<HTMLButtonElement>): void => {
    dragged.current = false;
    // Only a layer that is off the grid can be carried to it.
    if (event.button !== 0 || placed) return;
    from.current = { x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const pointerMove = (event: PointerEvent<HTMLButtonElement>): void => {
    const start: Point | null = from.current;
    if (!start) return;
    const next: Point = { x: event.clientX - start.x, y: event.clientY - start.y };
    if (!offset && Math.hypot(next.x, next.y) < DRAG_START_PX) return;
    dragged.current = true;
    setOffset(next);
    grid.current?.dragOver(layer, event.clientX, event.clientY);
  };
  const pointerUp = (event: PointerEvent<HTMLButtonElement>): void => {
    if (offset) grid.current?.drop(layer, event.clientX, event.clientY);
    end();
  };
  const pointerCancel = (): void => {
    if (offset) grid.current?.cancelDrop();
    end();
  };
  const click = (): void => {
    if (dragged.current) dragged.current = false;
    else if (placed) onSelect(layer);
    else grid.current?.add(layer);
  };
  const style: CSSProperties | undefined = offset
    ? { transform: `translate(${offset.x}px, ${offset.y}px)` }
    : undefined;
  return (
    <button
      type="button"
      className="ov-palette-chip"
      data-comp-layer={layer}
      data-placed={placed || undefined}
      data-dragging={offset !== null || undefined}
      aria-pressed={placed ? selected : undefined}
      aria-describedby={hintId}
      disabled={locked && !placed}
      style={style}
      onPointerDown={pointerDown}
      onPointerMove={pointerMove}
      onPointerUp={pointerUp}
      onPointerCancel={pointerCancel}
      onClick={click}
    >
      {placed ? <span className="ov-palette-dot" aria-hidden="true" /> : <span aria-hidden="true">+</span>}
      <span className="ov-palette-name">{t(LAYER_NAMES[layer])}</span>
      {placed && <span className="sr-only">{t("overlay.grid.chipPlaced")}</span>}
      {placed && summary && (
        <span className="ov-palette-summary" data-comp-summary>
          {summary}
        </span>
      )}
    </button>
  );
}

/**
 * The layer band: each layer as one chip, in one row across the studio (BAND_LAYERS). Each layer can be on the grid
 * one time. A chip adds its layer to the grid `grid`, or selects it when it is there (see PaletteChip). The band has
 * no visible title: its name is for assistive technology.
 *
 * The text that tells how to use the chips is in the closed help of the grid (GridHelp). The copy here is hidden: it
 * is only the description that a screen reader reads for a chip.
 *
 * The band is also where a layer leaves the grid. While a pointer carries a placed layer (`drop`), a drop place
 * covers the chips and names the action. The grid reads the box of the band through `ref` and takes the drop.
 */
export function LayerPalette({
  placed,
  selected,
  locked,
  summaries,
  grid,
  onSelect,
  drop,
  ref,
}: Readonly<{
  /** The layers on the grid in the selected orientation. */
  placed: readonly GridLayer[];
  /** The selected layer, or null. */
  selected: GridLayer | null;
  /** The layout is locked: the band adds no layer. */
  locked: boolean;
  /** The short live state of some layers. A layer without one shows only its name. */
  summaries: Readonly<Partial<Record<GridLayer, string>>>;
  grid: RefObject<LayoutGridHandle | null>;
  /** Selects a layer that is on the grid. */
  onSelect: (layer: GridLayer) => void;
  /** A pointer carries a placed layer ("ready"), or holds it over the band ("over"). Null: no such drag. */
  drop: RemoveDrop | null;
  ref?: Ref<HTMLFieldSetElement>;
}>): ReactNode {
  const hintId: string = useId();
  return (
    <fieldset className="ov-palette" data-comp-palette data-drop={drop ?? undefined} ref={ref}>
      <legend className="sr-only">{t("overlay.grid.palette")}</legend>
      <div className="ov-palette-chips">
        {BAND_LAYERS.map((layer: GridLayer) => (
          <PaletteChip
            key={layer}
            layer={layer}
            placed={placed.includes(layer)}
            selected={selected === layer}
            locked={locked}
            summary={summaries[layer]}
            grid={grid}
            onSelect={onSelect}
            hintId={hintId}
          />
        ))}
      </div>
      <p hidden id={hintId} data-comp-palette-hint>
        {t("overlay.grid.paletteHint")}
      </p>
      {/* Hidden from screen readers: a pointer drag shows it, and the keyboard has Delete on the grid. */}
      {drop && (
        <p className="ov-palette-drop" data-comp-palette-drop aria-hidden="true">
          {t("overlay.grid.dropRemove")}
        </p>
      )}
    </fieldset>
  );
}

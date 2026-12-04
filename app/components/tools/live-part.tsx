import { useId, type ReactNode } from "react";
import { t, type MessageId } from "../../i18n";
import { ORIENTATIONS, type GridLayer, type Orientation, type OverlayLayers } from "../../lib/overlay-layers";
import { StepHeading } from "../overlay/step-heading";

/**
 * One part of the first section of Streamer tools and of the dock: a titled panel. `name` is for styles and tests.
 * `action` is a control beside the title, at the end of the title line.
 */
export function LivePart({
  name,
  title,
  action,
  children,
}: Readonly<{ name: string; title: string; action?: ReactNode; children: ReactNode }>): ReactNode {
  const id: string = useId();
  return (
    <section className="ov-step tl-part" aria-labelledby={id} data-live-part={name}>
      {action ? (
        <div className="tl-part-head">
          <StepHeading id={id} title={title} />
          {action}
        </div>
      ) : (
        <StepHeading id={id} title={title} />
      )}
      {children}
    </section>
  );
}

/** True when `layer` has a cell in an output, so "Show on stream" can put it on air. */
export function placed(layers: OverlayLayers, layer: GridLayer): boolean {
  return ORIENTATIONS.some((output: Orientation): boolean => layers.cells[output][layer] !== null);
}

const NOT_ON_GRID: Readonly<Record<"poll" | "topic" | "message", MessageId>> = {
  poll: "tools.live.notOnGrid.poll",
  topic: "tools.live.notOnGrid.topic",
  message: "tools.live.notOnGrid.message",
};

/**
 * The note of the dock for a layer without a place on the grid: the dock does not choose a place on stream for the
 * owner. The owner puts the layer on the grid in Streamer tools.
 */
export function NotOnGrid({ layer }: Readonly<{ layer: "poll" | "topic" | "message" }>): ReactNode {
  return (
    <p className="muted tl-note" data-live-not-on-grid={layer}>
      {t(NOT_ON_GRID[layer])}
    </p>
  );
}

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AppEnv } from "../env";
import { assistantName } from "../lib/assistant";
import { withEnabled } from "../lib/layer-geometry";
import { parseStoredLayers } from "../lib/overlay-legacy";
import {
  GRID_LAYERS,
  ORIENTATIONS,
  forOutput,
  layerEnabled,
  onStream,
  storedLayersText,
  type GridLayer,
  type Orientation,
} from "../lib/overlay-layers";
import {
  layoutChoices,
  parseStoredLayouts,
  storedLayoutsText,
  type LayoutChoice,
  type LayoutState,
  type OverlayLayouts,
} from "../lib/overlay-layouts";
import type { OverlayState, Streamer } from "../types";
import { HttpError } from "./http.server";
import {
  READ_ANNOTATIONS,
  WRITE_ANNOTATIONS,
  callKeySchema,
  idSchema,
  once,
  ownStreamer,
  tool,
  type Action,
  type ToolContext,
} from "./mcp-tools.server";
import { nextLayoutState, type LayoutUpdate } from "./overlay-layouts.server";
import { OVERLAY_COLUMNS, overlayValue, type OverlayRow } from "./overlay-state";
import { ownerLayouts } from "./owner-overlay.server";

// The overlay tools of the MCP endpoint: `get_overlay` for each grant, and the tools of the scope `overlay:write`.
// The write tools change the layers and the layouts through the service of Live (`writeLayouts`), as the streamer.

export const OVERLAY_NOTICE: string =
  "set_layer, select_layout and restore_overlay change the stream of the streamer at once. Call them only when the " +
  "streamer asks for it in this conversation. Call them with preview true first to show the streamer the result: " +
  "a preview changes nothing.";

/** The overlay of a page and its saved layouts. A plain read: the overlay service would also store a conversion. */
export async function readOverlay(
  env: AppEnv,
  streamerId: string,
): Promise<{ overlay: OverlayState; layouts: OverlayLayouts }> {
  const row = await env.DB.prepare(`SELECT ${OVERLAY_COLUMNS},layouts FROM overlay_state WHERE streamer_id=?`)
    .bind(streamerId)
    .first<OverlayRow & { layouts: string }>();
  return { overlay: overlayValue(row), layouts: parseStoredLayouts(row?.layouts ?? "{}") };
}

// For each layer: its "Show on stream" setting, and the outputs that show it (it also needs a place on their grid).
// For each output: the layouts that select_layout takes, with the layout on stream.
function overlayView({ layers, layouts }: LayoutState): Record<string, unknown> {
  return {
    layerStatus: Object.fromEntries(
      GRID_LAYERS.map((layer: GridLayer) => [
        layer,
        {
          on: layerEnabled(layers, layer),
          outputs: ORIENTATIONS.filter((output: Orientation): boolean => onStream(forOutput(layers, output), layer)),
        },
      ]),
    ),
    layouts: Object.fromEntries(
      ORIENTATIONS.map((output: Orientation): [Orientation, LayoutChoice[]] => [
        output,
        layoutChoices(layouts, layers, output),
      ]),
    ),
  };
}

type Change = (state: LayoutState, revision: number) => LayoutState;

// The "Show on stream" setting of one layer. The same setting again is no change.
function layerChange(layer: GridLayer, on: boolean): Change {
  return (state: LayoutState): LayoutState =>
    layerEnabled(state.layers, layer) === on
      ? state
      : { layouts: state.layouts, layers: withEnabled(state.layers, layer, on) };
}

const OVERLAY_CHANGE: Action = { entryId: null, commentId: null };

// The state from before the last overlay change of this assistant, if the overlay has not changed since.
async function restoreChange({ env, grant }: ToolContext, streamer: Streamer): Promise<Change> {
  const saved = await env.DB.prepare(
    "SELECT streamer_id, layers, layouts, revision FROM assistant_overlay_restores WHERE user_id=? AND client_id=?",
  )
    .bind(grant.userId, grant.clientId)
    .first<{ streamer_id: string; layers: string; layouts: string; revision: number }>();
  if (saved?.streamer_id !== streamer.id) throw new HttpError(409, "This assistant has no overlay change to restore.");
  return (_state: LayoutState, revision: number): LayoutState => {
    if (revision !== saved.revision)
      throw new HttpError(409, "The overlay changed after the last change of this assistant. Nothing was restored.");
    return { layers: parseStoredLayers(saved.layers), layouts: parseStoredLayouts(saved.layouts) };
  };
}

// After a change, the state before it is the one to restore. After a restore, there is nothing more to restore. A
// change that ends after a later change of the same assistant keeps the row of the later change.
async function keepRestore({ env, grant, now }: ToolContext, streamer: Streamer, update: LayoutUpdate): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO assistant_overlay_restores (user_id,client_id,streamer_id,layers,layouts,revision,created_at)
      VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(user_id,client_id) DO UPDATE SET streamer_id=excluded.streamer_id,layers=excluded.layers,
      layouts=excluded.layouts,revision=excluded.revision,created_at=excluded.created_at
    WHERE excluded.revision>assistant_overlay_restores.revision
      OR excluded.streamer_id<>assistant_overlay_restores.streamer_id`,
  )
    .bind(
      grant.userId,
      grant.clientId,
      streamer.id,
      storedLayersText(update.before.layers),
      storedLayoutsText(update.before.layouts),
      update.overlay.revision,
      now,
    )
    .run();
}

interface OverlayCall {
  name: string;
  key: string;
  preview: boolean;
}

// A preview applies the change to the overlay now and saves nothing. A write saves the change one time for its key.
async function changeOverlay(
  context: ToolContext,
  { name, key, preview }: OverlayCall,
  prepare: (streamer: Streamer) => Change | Promise<Change>,
): Promise<Record<string, unknown>> {
  const { env, grant } = context;
  const streamer: Streamer = await ownStreamer(env, grant.userId);
  if (preview) {
    const { overlay, layouts } = await readOverlay(env, streamer.id);
    const before: LayoutState = { layers: overlay.layers, layouts };
    const after: LayoutState = (await prepare(streamer))(before, overlay.revision);
    return { preview: true, before: overlayView(before), after: overlayView(after) };
  }
  const { duplicate } = await once(context, name, key, async (record) => {
    const change: Change = await prepare(streamer);
    const update: LayoutUpdate = await ownerLayouts(env, streamer, change);
    // A restore writes only over the revision of its row, so that row has the revision before the write. A row of a
    // later change of the same assistant stays.
    if (name === "restore_overlay")
      await env.DB.prepare("DELETE FROM assistant_overlay_restores WHERE user_id=? AND client_id=? AND revision=?")
        .bind(grant.userId, grant.clientId, update.overlay.revision - 1)
        .run();
    else if (update.changed) await keepRestore(context, streamer, update);
    await record(OVERLAY_CHANGE).run();
    return OVERLAY_CHANGE;
  });
  const { overlay, layouts } = await readOverlay(env, streamer.id);
  return { overlay: overlayView({ layers: overlay.layers, layouts }), duplicate };
}

const previewSchema = z
  .boolean()
  .default(false)
  .describe("True: return the overlay before and after the change, and change nothing.");

interface SetLayerArgs {
  layer: GridLayer;
  on: boolean;
  preview: boolean;
  key: string;
}

interface SelectLayoutArgs {
  output: Orientation;
  layoutId: string;
  preview: boolean;
  key: string;
}

// The tools of the scope `overlay:write`.
function registerOverlayWriteTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    "set_layer",
    {
      title: "Show or hide an overlay layer",
      description:
        "Sets the Show on stream setting of an overlay layer. A layer shows only in the outputs where it has a " +
        "place on the grid: get_overlay tells which. Call it only when the streamer asks for it.",
      inputSchema: z.object({
        layer: z.enum(GRID_LAYERS),
        on: z.boolean(),
        preview: previewSchema,
        key: callKeySchema,
      }),
      annotations: { title: "Show or hide an overlay layer", ...WRITE_ANNOTATIONS },
    },
    async ({ layer, on, preview, key }: SetLayerArgs) =>
      tool(() => changeOverlay(context, { name: "set_layer", key, preview }, () => layerChange(layer, on))),
  );

  server.registerTool(
    "select_layout",
    {
      title: "Select an overlay layout",
      description:
        "Puts a saved layout or a preset on stream in one output. get_overlay lists the layouts of each output. A " +
        "layout on stream that is not saved yet is saved first, with the name of this assistant. Call it only when " +
        "the streamer asks for it.",
      inputSchema: z.object({
        output: z.enum(ORIENTATIONS),
        layoutId: idSchema.describe("The id of a layout of the output, from get_overlay."),
        preview: previewSchema,
        key: callKeySchema,
      }),
      annotations: { title: "Select an overlay layout", ...WRITE_ANNOTATIONS },
    },
    async ({ output, layoutId, preview, key }: SelectLayoutArgs) =>
      tool(() => {
        const keep = `Layout before ${assistantName(context.grant.clientId) ?? "the assistant"}`;
        const change: Change = (state: LayoutState) =>
          nextLayoutState(state, { action: "select", output, id: layoutId, keep });
        return changeOverlay(context, { name: "select_layout", key, preview }, () => change);
      }),
  );

  server.registerTool(
    "restore_overlay",
    {
      title: "Restore the overlay",
      description:
        "Restores the layers and the layouts from before the last set_layer or select_layout of this assistant. " +
        "It works one time, and only while nobody changed the overlay after that change. Call it only when the " +
        "streamer asks for it.",
      inputSchema: z.object({ preview: previewSchema, key: callKeySchema }),
      annotations: { title: "Restore the overlay", ...WRITE_ANNOTATIONS },
    },
    async ({ preview, key }: { preview: boolean; key: string }) =>
      tool(() =>
        changeOverlay(context, { name: "restore_overlay", key, preview }, (streamer: Streamer) =>
          restoreChange(context, streamer),
        ),
      ),
  );
}

// get_overlay for each grant. The write tools only with the scope `overlay:write`.
export function registerOverlayTools(server: McpServer, context: ToolContext, write: boolean): void {
  const { env, grant } = context;
  server.registerTool(
    "get_overlay",
    {
      title: "Read the overlay",
      description:
        "The overlay settings of the streamer: layers, their layout in each output, the saved layouts, and the " +
        "message.",
      inputSchema: z.object({}),
      annotations: { title: "Read the overlay", ...READ_ANNOTATIONS },
    },
    async () =>
      tool(async () => {
        const streamer: Streamer = await ownStreamer(env, grant.userId);
        const { overlay, layouts } = await readOverlay(env, streamer.id);
        return {
          overlay: {
            showResults: overlay.showResults,
            message: overlay.message,
            messageStyle: overlay.messageStyle,
            layers: overlay.layers,
            revision: overlay.revision,
            ...overlayView({ layers: overlay.layers, layouts }),
          },
        };
      }),
  );
  if (write) registerOverlayWriteTools(server, context);
}

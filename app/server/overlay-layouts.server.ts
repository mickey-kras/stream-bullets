import type { AppEnv } from "../env";
import { STORED_LAYERS_LENGTH, storedLayersText, testable } from "../lib/overlay-layers";
import {
  LayoutError,
  STORED_LAYOUTS_LENGTH,
  createLayout,
  deleteLayout,
  parseStoredLayouts,
  renameLayout,
  resetLayout,
  selectLayout,
  storedLayoutsText,
  type LayoutAction,
  type LayoutProblem,
  type LayoutState,
  type NewLayout,
  type OverlayLayouts,
} from "../lib/overlay-layouts";
import { featuredTopic } from "../lib/topic-credit";
import type { OverlayState } from "../types";
import { assertStreamerWritable } from "./access.server";
import { HttpError } from "./http.server";
import { featureRecord } from "./overlay.server";
import { OVERLAY_COLUMNS, messageEnd, overlayValue, type OverlayRow } from "./overlay-state";

// The layouts of the overlay: `POST /api/overlay/layouts`. The rules are in app/lib/overlay-layouts.ts. A layout
// action changes the layers and the layouts in one write, so OBS never shows a layout that the list does not have.

/** The error for a layout action that the rules refuse. */
function problemError(problem: LayoutProblem): HttpError {
  if (problem === "unknown") return new HttpError(404, "That layout does not exist.");
  if (problem === "limit")
    return new HttpError(400, "You have the largest number of saved layouts. Delete one first.", "layout_limit");
  if (problem === "active") return new HttpError(400, "This layout is on stream. Select a different layout first.");
  if (problem === "preset") return new HttpError(400, "A preset keeps its name.");
  return new HttpError(400, "The layout on stream is not a preset.");
}

/** The saved layouts of a page. A page without saved state has none. */
export async function getLayouts(env: AppEnv, streamerId: string): Promise<OverlayLayouts> {
  const row = await env.DB.prepare("SELECT layouts FROM overlay_state WHERE streamer_id=?")
    .bind(streamerId)
    .first<{ layouts: string }>();
  return parseStoredLayouts(row?.layouts ?? "{}");
}

/** The state after a layout action. A new layout gets a random ID. */
export function nextLayoutState(state: LayoutState, action: LayoutAction): LayoutState {
  const fresh = (name: string): NewLayout => ({ id: crypto.randomUUID(), name });
  try {
    if (action.action === "select") return selectLayout(state, action.output, action.id, fresh(action.keep));
    if (action.action === "create")
      return createLayout(state, action.output, fresh(action.name), action.from, fresh(action.keep));
    if (action.action === "reset") return resetLayout(state, action.output);
    const layouts: OverlayLayouts =
      action.action === "rename"
        ? renameLayout(state.layouts, action.output, action.id, action.name)
        : deleteLayout(state.layouts, action.output, action.id);
    return { layouts, layers: state.layers };
  } catch (error: unknown) {
    if (error instanceof LayoutError) throw problemError(error.problem);
    throw error;
  }
}

/**
 * The result of `updateLayouts`. `layersChanged` is false for a new name and for a deleted layout. `featured` is the
 * topic that the layout put on stream (`featuredTopic`), or null, as in `updateOverlay`. `before` is the state that
 * the write replaced. `changed` is false when the change gave the same state: then nothing is written.
 */
export interface LayoutUpdate {
  changed: boolean;
  overlay: OverlayState;
  layouts: OverlayLayouts;
  layersChanged: boolean;
  featured: string | null;
  before: LayoutState;
}

// Retry limit for a save that meets a save of another tab.
const WRITE_ATTEMPTS = 3;

export async function updateLayouts(
  env: AppEnv,
  userId: string,
  streamerId: string,
  action: LayoutAction,
): Promise<LayoutUpdate> {
  return writeLayouts(env, userId, streamerId, (state: LayoutState): LayoutState => nextLayoutState(state, action));
}

/**
 * Writes the layers and the layouts that `change` makes of the current state, in one statement. Compare-and-set the
 * revision, as `updateOverlay` does: on conflict, `change` runs again on the new state. `change` gets the revision
 * of the state too, and can refuse with an HttpError. A change that returns its state writes nothing.
 */
export async function writeLayouts(
  env: AppEnv,
  userId: string,
  streamerId: string,
  change: (state: LayoutState, revision: number) => LayoutState,
): Promise<LayoutUpdate> {
  const page = await assertStreamerWritable(env, streamerId, userId);
  if (page.ownerId !== userId) throw new HttpError(403, "Only the streamer can control the overlay.");
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const row = await env.DB.prepare(`SELECT ${OVERLAY_COLUMNS},layouts FROM overlay_state WHERE streamer_id=?`)
      .bind(streamerId)
      .first<OverlayRow & { layouts: string }>();
    const current: OverlayState = overlayValue(row);
    const before: LayoutState = { layouts: parseStoredLayouts(row?.layouts ?? "{}"), layers: current.layers };
    const after: LayoutState = change(before, current.revision);
    if (after === before)
      return {
        changed: false,
        overlay: current,
        layouts: before.layouts,
        layersChanged: false,
        featured: null,
        before,
      };
    const layersText: string = storedLayersText(after.layers);
    const layoutsText: string = storedLayoutsText(after.layouts);
    if (layersText.length > STORED_LAYERS_LENGTH || layoutsText.length > STORED_LAYOUTS_LENGTH)
      throw new HttpError(400, "The layouts are too large to save. Delete a layout.");
    const next: OverlayState = {
      ...current,
      layers: after.layers,
      // The test plays in the layers on stream, so a layout without such a layer also ends a running test.
      chatTestUntil: testable(after.layers) ? current.chatTestUntil : 0,
      revision: current.revision + 1,
    };
    const featured: string | null = featuredTopic(before.layers, after.layers);
    const now: number = Date.now();
    // A layout can put the message banner on stream, or take it off: the time of the banner follows.
    next.messageUntil = messageEnd(current, next, now, false);
    const upsert: D1PreparedStatement = env.DB.prepare(`INSERT INTO overlay_state (streamer_id,layers,layouts,
        chat_test_until,message_until,revision,updated_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(streamer_id) DO UPDATE SET layers=excluded.layers,layouts=excluded.layouts,
        chat_test_until=excluded.chat_test_until,message_until=excluded.message_until,revision=excluded.revision,
        updated_at=excluded.updated_at
      WHERE overlay_state.revision=?`).bind(
      streamerId,
      layersText,
      layoutsText,
      next.chatTestUntil,
      next.messageUntil,
      next.revision,
      now,
      current.revision,
    );
    // The feature of the topic goes in the same batch, as in `updateOverlay`.
    const record: D1PreparedStatement[] =
      featured === null
        ? []
        : [featureRecord(env, streamerId, featured, { revision: next.revision, at: now, layers: layersText })];
    const [result] = await env.DB.batch([upsert, ...record]);
    if (result.meta.changes > 0)
      return {
        changed: true,
        overlay: next,
        layouts: after.layouts,
        layersChanged: after.layers !== before.layers,
        featured,
        before,
      };
  }
  throw new HttpError(409, "The overlay changed in another tab. Try again.");
}

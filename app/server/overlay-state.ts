import { z } from "zod";
import { OVERLAY_MESSAGE_STYLES, OVERLAY_POSITIONS, OVERLAY_SIZES, OVERLAY_SOURCES } from "../../db/enums";
import { LEGACY_DEFAULT, parseStoredLayers } from "../lib/overlay-legacy";
import { onAnyOutput } from "../lib/overlay-layers";
import { shownMessage, validHideAfter } from "../lib/overlay-message";
import type { OverlayPublic, OverlayState } from "../types";

// `air`, `position` and `size` are from before the overlay studio. The server reads them only to convert an old
// `layers` text (app/lib/overlay-legacy.ts) and never writes them.
export interface OverlayRow {
  air: string;
  position: string;
  size: string;
  show_results: number;
  message: string;
  message_style: string;
  message_hide_s: number;
  message_until: number;
  layers: string;
  chat_test_until: number;
  revision: number;
}

export const OVERLAY_COLUMNS =
  "air,position,size,show_results,message,message_style,message_hide_s,message_until,layers,chat_test_until,revision";

// Match `overlay_state_message_check`.
export const OVERLAY_MESSAGE_LENGTH = 120;

/**
 * The end of the message banner after a change at the server time `now`, for `messageUntil`. 0 while the banner
 * does not show, and for a banner that stays. The time starts when the banner comes on stream, and again with each
 * message action (`sent`): a new text, a new style or a new time. Any other change keeps the end, so a banner that
 * hid does not show again.
 */
export function messageEnd(
  current: OverlayState,
  next: Pick<OverlayState, "message" | "messageHideAfter" | "layers">,
  now: number,
  sent: boolean,
): number {
  const shows = (state: Pick<OverlayState, "message" | "layers">): boolean =>
    state.message !== "" && onAnyOutput(state.layers, "message");
  if (!shows(next) || next.messageHideAfter === 0) return 0;
  return sent || !shows(current) ? now + next.messageHideAfter * 1000 : current.messageUntil;
}

// A page with no `overlay_state` row shows the poll layer with the latest active poll: the old default source.
export const DEFAULT_OVERLAY: OverlayState = {
  showResults: true,
  message: "",
  messageStyle: "info",
  messageHideAfter: 0,
  messageUntil: 0,
  layers: parseStoredLayers("{}", LEGACY_DEFAULT),
  chatTestUntil: 0,
  revision: 0,
};

// SQL for a row of `overlay_state`: true when the content layer `layer` (an SQL value) has a cell in an output. The
// two outputs are on stream at the same time. It does not read `enabled`: one more reload of the overlay does no harm.
export function placedLayerSql(layer: string): string {
  return `(json_type(layers, '$.cells.horizontal.' || ${layer})='object'
    OR json_type(layers, '$.cells.vertical.' || ${layer})='object')`;
}

const sourceSchema = z.object({ type: z.enum(OVERLAY_SOURCES), ref: z.string().min(1).max(64).nullable() }).strict();

const rowSchema = z.object({
  position: z.enum(OVERLAY_POSITIONS),
  size: z.enum(OVERLAY_SIZES),
  show_results: z.union([z.literal(0), z.literal(1)]),
  message: z.string().max(OVERLAY_MESSAGE_LENGTH),
  message_style: z.enum(OVERLAY_MESSAGE_STYLES),
  message_hide_s: z.number().int().refine(validHideAfter),
  message_until: z.number().int().nonnegative(),
  chat_test_until: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
});

// Reject malformed stored state before sending it to clients. Invalid layers read as their defaults. An old
// `layers` text reads as its converted layers.
export function overlayValue(row: OverlayRow | null | undefined): OverlayState {
  if (!row) return DEFAULT_OVERLAY;
  const value = rowSchema.parse(row);
  const air = sourceSchema.parse(JSON.parse(row.air));
  return {
    showResults: value.show_results === 1,
    message: value.message,
    messageStyle: value.message_style,
    messageHideAfter: value.message_hide_s,
    messageUntil: value.message_until,
    layers: parseStoredLayers(row.layers, { air, position: value.position, size: value.size }),
    chatTestUntil: value.chat_test_until,
    revision: value.revision,
  };
}

// Public overlay: the message is public only while the message layer is on stream in an output, and before its end
// at the server time `now`. Otherwise it is a draft. The pages also hide the message at `messageUntil`: a state
// that the live room keeps can be older than that time.
export function overlayPublic(state: OverlayState, now: number = Date.now()): OverlayPublic {
  return {
    showResults: state.showResults,
    message: onAnyOutput(state.layers, "message") ? shownMessage(state, now) : "",
    messageStyle: state.messageStyle,
    messageHideAfter: state.messageHideAfter,
    messageUntil: state.messageUntil,
    layers: state.layers,
    chatTestUntil: state.chatTestUntil,
    revision: state.revision,
  };
}

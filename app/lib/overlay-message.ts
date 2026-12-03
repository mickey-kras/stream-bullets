import type { OverlayState } from "../types";

// The message banner hides by itself after a time that the owner sets. The server stores the time of the end with
// the state. Each page reads that time with the clock of the server.

/** The limits of the time in seconds. The value 0 is not in them: it keeps the banner until the owner hides it. */
export const MESSAGE_HIDE = { min: 5, max: 86_400 } as const;

/** The times in seconds that the controls offer as buttons. */
export const MESSAGE_HIDE_PRESETS: readonly number[] = [15, 30, 60, 300];

/** True for a time that the API takes: 0, or whole seconds in MESSAGE_HIDE. */
export function validHideAfter(seconds: number): boolean {
  return seconds === 0 || (Number.isInteger(seconds) && seconds >= MESSAGE_HIDE.min && seconds <= MESSAGE_HIDE.max);
}

/**
 * The text of the message banner at the server time `now`. Empty when the banner has no text, and after its end:
 * the banner then does not show. The caller knows if the message layer is on stream.
 */
export function shownMessage(overlay: Pick<OverlayState, "message" | "messageUntil">, now: number): string {
  return overlay.messageUntil > 0 && now >= overlay.messageUntil ? "" : overlay.message;
}

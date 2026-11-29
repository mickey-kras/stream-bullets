import { type DeckAction, type DeckState, deckStateSchema } from "../../app/lib/stream-deck";
import type { DockLink } from "./dock-link";

/**
 * The call of one key: `POST /api/dock/:handle/deck` with the dock key in the header (docs/api.md#obs-dock). The
 * server runs the controls of the dock and answers the state of the toggle keys.
 */

/**
 * Why a key did nothing. `key`: the dock link is old, because the owner made a new one. `refused`: the server refused
 * the action, with its code. `network`: no answer, or an answer that the plugin does not know.
 */
export type DeckFailure =
  | { reason: "key" }
  | { reason: "refused"; status: number; code: string | null }
  | { reason: "network" };

export type DeckResult = { ok: true; state: DeckState } | ({ ok: false } & DeckFailure);

/** A key waits this long for the server. */
const TIMEOUT_MS = 8000;

function errorCode(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("code" in body)) return null;
  return typeof body.code === "string" ? body.code : null;
}

export async function sendDeckAction(
  link: DockLink,
  action: DeckAction,
  fetcher: typeof fetch = fetch,
): Promise<DeckResult> {
  let response: Response;
  try {
    response = await fetcher(`${link.origin}/api/dock/${link.handle}/deck`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-SB-Dock-Key": link.key },
      body: JSON.stringify(action),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: "network" };
  }
  const body: unknown = await response.json().catch((): null => null);
  if (response.ok) {
    const state = deckStateSchema.safeParse(body);
    return state.success ? { ok: true, state: state.data } : { ok: false, reason: "network" };
  }
  const code: string | null = errorCode(body);
  if (response.status === 403 && code === "dock_key") return { ok: false, reason: "key" };
  return { ok: false, reason: "refused", status: response.status, code };
}

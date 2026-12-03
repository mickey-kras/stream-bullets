import { z } from "zod";
import type { AppEnv } from "../../env";
import type { LiveSnapshot, Streamer } from "../../types";
import { alertControlSchema, type AlertsReply } from "../../lib/alert-control";
import { chatModerationSchema } from "../../lib/chat-moderation";
import { ORIENTATIONS, type Orientation } from "../../lib/overlay-layers";
import { deckActionSchema, type DeckAction, type DeckLayer, type DeckState } from "../../lib/stream-deck";
import { isStreamerListed } from "../access.server";
import { controlAlerts } from "../alert-control.server";
import { followAnswerRanges } from "../answer-ranges.server";
import { moderateLiveChat } from "../chat-moderation.server";
import { activityAvailable } from "../channel-tokens.server";
import { consumeMutationQuota, getOverlaySnapshot, getOwnStreamer, getStreamer, mutateEntry } from "../data.server";
import { dockKeyMatches, regenerateDockKey } from "../dock-key.server";
import { HttpError, getOrigin, json, readJson } from "../http.server";
import { callIngest } from "../ingest-call.server";
import { notifyDockKey, notifyOverlay, notifyRoom } from "../live.server";
import {
  getOverlayState,
  overlayActionSchema,
  updateOverlay,
  type OverlayAction,
  type OverlayUpdate,
} from "../overlay.server";
import { notHeld } from "../poll-sql";
import { notifyTopicCredit } from "../topic-credit.server";
import { openWrite, write, type ApiRoute } from "./router";

// The private OBS dock. The owner makes the dock link with a session. The dock page then has no session: its
// requests carry the dock key in a header. The key grants the live controls of the Live section and nothing else.
// An overlay key is not a dock key, so it never grants a control action.

/** The header of a dock request with the dock key. A header is not in a server log or in the browser history. */
export const DOCK_KEY_HEADER = "X-SB-Dock-Key";

/**
 * The page of a dock request. The answer is the same for a page that does not exist, a page that is suspended, and
 * a key that is wrong: a request without the key learns nothing about the pages.
 */
async function dockPage(env: AppEnv, handle: string, request: Request): Promise<Streamer> {
  const streamer: Streamer | null = await getStreamer(env, handle);
  const allowed: boolean =
    streamer !== null &&
    isStreamerListed(streamer.status) &&
    (await dockKeyMatches(env, streamer.id, request.headers.get(DOCK_KEY_HEADER)));
  if (!streamer || !allowed) throw new HttpError(403, "Use the dock link of this page.", "dock_key");
  return streamer;
}

/**
 * The layers that the dock can change, and their fields. The dock never changes the layout or a setting. The
 * comment fields are of the topic layer only: the schema of the action refuses them on each other layer.
 */
const DOCK_LAYERS: ReadonlySet<string> = new Set<string>(["poll", "topic", "message"]);
const DOCK_FIELDS: ReadonlySet<string> = new Set<string>([
  "enabled",
  "ref",
  "qr",
  "comment",
  "commentText",
  "commentLocale",
  "replying",
]);

/** The refusal of a change that the dock key does not allow. */
function dockRefusal(): HttpError {
  return new HttpError(403, "The dock cannot make this change. Use Streamer tools.", "dock_action");
}

/**
 * `action` when the dock may send it: the results switch, the message, and for the poll, the topic, and the message
 * banner the switch "Show on stream", the picked item, and the QR code. For the topic also the comment on its card,
 * the text of that comment, and "Stop replying". Each other change belongs to the owner's session in Streamer tools.
 */
export function dockAction(action: OverlayAction): OverlayAction {
  if (action.action === "showResults" || action.action === "message") return action;
  const refused: HttpError = dockRefusal();
  if (action.action !== "layers") throw refused;
  const { items, ...others } = action;
  // `others` holds the action name and each other field of the patch.
  if (!items || Object.keys(others).length > 1) throw refused;
  for (const [layer, item] of Object.entries(items))
    if (!DOCK_LAYERS.has(layer) || Object.keys(item).some((field: string): boolean => !DOCK_FIELDS.has(field)))
      throw refused;
  return action;
}

/** A change of the overlay for the owner, as from the dock: the write quota, the update, and the topic credit. */
async function dockOverlay(env: AppEnv, streamer: Streamer, action: OverlayAction): Promise<OverlayUpdate> {
  await consumeMutationQuota(env, streamer.ownerId);
  const update: OverlayUpdate = await updateOverlay(env, streamer.ownerId, streamer.id, action);
  // The time ranges of the replies follow the topic layer, as from Streamer tools.
  if (update.changed && action.action === "layers") await followAnswerRanges(env, streamer.id, Date.now(), "change");
  if (update.changed) notifyOverlay(env, streamer.id);
  // A topic that the dock put on stream credits its author, as from Streamer tools.
  notifyTopicCredit(env, streamer.id, update);
  return update;
}

/** The topics that "next topic" reads: the newest topics of the page, as many as the overlay lists. */
const DECK_TOPICS = 50;

/** The oldest of the newest topics that was never on stream (no row in `stream_features`), or null. */
async function nextTopic(env: AppEnv, streamerId: string): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT e.id FROM entries e WHERE e.id IN (SELECT id FROM entries WHERE streamer_id=?1 AND kind='topic'
        ORDER BY created_at DESC, id DESC LIMIT ${DECK_TOPICS})
      AND ${notHeld("e")}
      AND NOT EXISTS (SELECT 1 FROM stream_features f WHERE f.streamer_id=?1 AND f.entry_id=e.id)
      ORDER BY e.created_at, e.id LIMIT 1`,
  )
    .bind(streamerId)
    .first<{ id: string }>();
  return row?.id ?? null;
}

/** The poll of the poll layer when it takes votes: the picked poll, or the automatic one. Null for a Mash Battle. */
async function votingPoll(env: AppEnv, streamerId: string): Promise<string | null> {
  const { layers } = await getOverlayState(env, streamerId);
  const snapshot: LiveSnapshot = await getOverlaySnapshot(env, streamerId, layers.items.poll.ref);
  const poll = snapshot.polls[0];
  if (!poll || poll.mash || poll.revealed || (poll.endsAt !== null && poll.endsAt <= Date.now())) return null;
  return poll.id;
}

/** The ID of the newest alert that a replay can still play, or null. */
async function latestAlert(env: AppEnv, streamerId: string): Promise<string | null> {
  const response: Response = await callIngest(env, streamerId, "alert-latest");
  const body = z
    .object({ id: z.string().min(1).max(160).nullable() })
    .safeParse(await response.json().catch(() => null));
  if (!response.ok || !body.success) throw new HttpError(503, "The alerts are not available. Try again.");
  return body.data.id;
}

/** The items patch of "Take off air". */
function offAirItems(layer: DeckLayer): Record<string, { enabled: false }> {
  const layers: string[] = layer === "all" ? ["poll", "topic", "message"] : [layer];
  return Object.fromEntries(layers.map((name: string) => [name, { enabled: false }]));
}

/** The state of the two toggle keys. `muted` is null on a server without the activity feed. */
async function deckState(env: AppEnv, streamer: Streamer): Promise<DeckState> {
  const { showResults } = await getOverlayState(env, streamer.id);
  if (!activityAvailable(env)) return { results: showResults, muted: null };
  const alerts: AlertsReply = await controlAlerts(env, streamer.id, streamer.ownerId, { op: "status" });
  return { results: showResults, muted: alerts.muted };
}

/** Runs one key action of the Stream Deck plugin. The refusals of the dock and of the alerts apply. */
async function runDeckAction(env: AppEnv, streamer: Streamer, action: DeckAction): Promise<void> {
  switch (action.action) {
    case "state":
      return;
    case "nextTopic": {
      // Only a topic layer with a place on a grid shows the topic and records its feature, so the next press moves on.
      const { layers } = await getOverlayState(env, streamer.id);
      if (!ORIENTATIONS.some((output: Orientation): boolean => layers.cells[output].topic !== null))
        throw new HttpError(409, "Put the topic layer on a grid first.", "deck_topic_off_grid");
      const id: string | null = await nextTopic(env, streamer.id);
      if (id === null) throw new HttpError(409, "Each new topic was on stream.", "deck_no_topic");
      await dockOverlay(env, streamer, { action: "layers", items: { topic: { enabled: true, ref: id } } });
      return;
    }
    case "results": {
      const { showResults } = await getOverlayState(env, streamer.id);
      await dockOverlay(env, streamer, { action: "showResults", on: !showResults });
      return;
    }
    case "closePoll": {
      const id: string | null = await votingPoll(env, streamer.id);
      if (id === null) throw new HttpError(409, "The poll on stream takes no votes.", "deck_no_poll");
      await mutateEntry(env, streamer.ownerId, streamer.id, { action: "reveal", id });
      notifyRoom(env, streamer.id);
      return;
    }
    case "offAir":
      await dockOverlay(env, streamer, { action: "layers", items: offAirItems(action.layer) });
      return;
    case "mute": {
      const { muted } = await controlAlerts(env, streamer.id, streamer.ownerId, { op: "status" });
      await controlAlerts(env, streamer.id, streamer.ownerId, { op: "mute", on: !muted });
      return;
    }
    case "replayLast": {
      if (!activityAvailable(env)) throw new HttpError(503, "Alerts are off on this server.");
      const id: string | null = await latestAlert(env, streamer.id);
      if (id === null) throw new HttpError(404, "No alert to replay.", "alert_gone");
      await controlAlerts(env, streamer.id, streamer.ownerId, { op: "replay", id });
      return;
    }
  }
}

export const dockRoutes: ApiRoute[] = [
  // POST /api/dock/key {} → {url}: a new dock link for the page of the signed-in owner. The link shows one time.
  // The old link stops at once.
  write("POST", /dock\/key/, async ({ request, env, viewer }) => {
    await readJson(request, z.object({}).strict());
    const streamer = await getOwnStreamer(env, viewer.id);
    if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
    await consumeMutationQuota(env, viewer.id, true);
    const key: string = await regenerateDockKey(env, viewer.id, streamer);
    notifyDockKey(env, streamer.id);
    return json({ url: `${getOrigin(env)}/@${streamer.handle}/dock?key=${key}` });
  }),
  // POST /api/dock/:handle/overlay {action: showResults|message|layers, ...} → {overlay}: a live control from the
  // dock, with the dock key in the header.
  openWrite("POST", /dock\/([a-z0-9_]{3,30})\/overlay/, async ({ request, env, match }) => {
    const streamer: Streamer = await dockPage(env, match[1], request);
    const action: OverlayAction = dockAction(await readJson(request, overlayActionSchema));
    // The dock acts for the owner: its changes use the write quota of the owner.
    const update: OverlayUpdate = await dockOverlay(env, streamer, action);
    return json({ overlay: update.overlay });
  }),
  // POST /api/dock/:handle/alerts {op: status|test|mute|skip|replay, kind?, on?, id?} → {at, muted, current,
  // waiting, goal}: a control of the alerts from the dock, with the dock key in the header. The dock acts for the
  // owner: a test and a replay use the write quota of the owner. A new count of the goal belongs to the session of
  // the owner.
  openWrite("POST", /dock\/([a-z0-9_]{3,30})\/alerts/, async ({ request, env, match }) => {
    const streamer: Streamer = await dockPage(env, match[1], request);
    const control = await readJson(request, alertControlSchema);
    if (control.op === "goalReset") throw dockRefusal();
    return json(await controlAlerts(env, streamer.id, streamer.ownerId, control));
  }),
  // POST /api/dock/:handle/deck {action, layer?} → {results, muted}: a key of the Stream Deck plugin, with the dock
  // key in the header. The server finds the topic, the poll or the alert of the key and runs the controls of the
  // dock. The answer is the state of the toggle keys after the action.
  openWrite("POST", /dock\/([a-z0-9_]{3,30})\/deck/, async ({ request, env, match }) => {
    const streamer: Streamer = await dockPage(env, match[1], request);
    await runDeckAction(env, streamer, await readJson(request, deckActionSchema));
    return json(await deckState(env, streamer));
  }),
  // POST /api/dock/:handle/moderate {platform, action, messageId, userId, durationSec?} → {result}: a moderation in the
  // chat of the dock, with the dock key in the header. The dock acts for the owner, with the write quota of the owner.
  openWrite("POST", /dock\/([a-z0-9_]{3,30})\/moderate/, async ({ request, env, match }) => {
    const streamer: Streamer = await dockPage(env, match[1], request);
    await moderateLiveChat(env, streamer, await readJson(request, chatModerationSchema), "dock");
    return json({ result: "done" });
  }),
  // POST /api/dock/:handle/poll {id} → {id}: closes the voting of a poll of the page.
  openWrite("POST", /dock\/([a-z0-9_]{3,30})\/poll/, async ({ request, env, match }) => {
    const streamer: Streamer = await dockPage(env, match[1], request);
    const { id } = await readJson(request, z.object({ id: z.string().uuid() }).strict());
    const result = await mutateEntry(env, streamer.ownerId, streamer.id, { action: "reveal", id });
    notifyRoom(env, streamer.id);
    return json(result);
  }),
];

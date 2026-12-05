import { z } from "zod";
import type { AppEnv } from "../../env";
import { requestLocale } from "../../i18n/resolve";
import { getOwnStreamer, getVisibleStreamer } from "../data.server";
import { HttpError, json, readJson } from "../http.server";
import { refreshOverlayFor } from "../overlay.server";
import { attachPageTranslations, translatePageAfterSave } from "../page-translation.server";
import { createEvents, deleteEvent, listEvents, patchEvent } from "../schedule.server";
import {
  assertPublishTargets,
  gameQuerySchema,
  listPublications,
  ownPublishView,
  patchPublishSettings,
  publishEvent,
  searchGames,
  syncEvent,
} from "../schedule-publish.server";
import { publishTargetsSchema, type PublishPlatform } from "../../lib/schedule-publish";
import { eventRangeSchema } from "../validation";
import { get, parsedQuery, requireViewer, write, type ApiRoute } from "./router";

const eventPath = /events\/([a-f0-9-]{36})/;

function eventId(match: RegExpExecArray): string {
  if (!z.string().uuid().safeParse(match[1]).success) throw new HttpError(404, "Stream not found.");
  return match[1];
}

// A new or changed stream gets its translations after the response. A removal deletes the stored results.
async function scheduleChanged(env: AppEnv, ownerId: string): Promise<void> {
  await refreshOverlayFor(env, ownerId, ["next"]);
  const page = await getOwnStreamer(env, ownerId);
  if (page) translatePageAfterSave(env, page.id);
}

// The platforms that a save asks for (`publishTo`), and whether the save sends the stream to the platforms. The
// schemas of the save check the body; this read only routes it.
function publishIntent(body: unknown): { targets: PublishPlatform[]; sync: boolean } {
  const parsed = z.object({ action: z.string().optional(), publishTo: publishTargetsSchema.catch([]) }).safeParse(body);
  if (!parsed.success) return { targets: [], sync: false };
  const { action, publishTo } = parsed.data;
  return { targets: publishTo, sync: action === undefined || action === "edit" || action === "cancel" };
}

// Schedule reads are public; only the owner writes.
export const scheduleRoutes: ApiRoute[] = [
  // GET /api/streamers/:handle/events?from&to → {events, serverNow}
  get(/streamers\/([a-z0-9_]{3,30})\/events/, async ({ request, env, match, viewer }) => {
    const range = parsedQuery(request, ["from", "to"], eventRangeSchema);
    const streamer = await getVisibleStreamer(env, match[1], viewer?.id ?? null);
    if (!streamer) throw new HttpError(404, "Streamer not found.");
    const now = Date.now();
    const events = await listEvents(env, streamer.id, range.from, range.to, now, viewer?.id === streamer.ownerId);
    await attachPageTranslations(
      env,
      streamer,
      requestLocale(request, viewer?.locale ?? null),
      [],
      events,
      viewer?.keepOriginal ?? [],
    );
    return json({ events, serverNow: now });
  }),
  // Schedule writes refresh overlays showing Up next.
  // POST /api/events {...stream, game, publishTo} → {event, publications}
  write("POST", /events/, async ({ request, env, viewer }) => {
    const body: unknown = await readJson(request, z.unknown());
    const { targets } = publishIntent(body);
    await assertPublishTargets(env, viewer.id, targets);
    const event = await createEvents(env, viewer.id, body);
    await scheduleChanged(env, viewer.id);
    return json({ event, publications: await syncEvent(env, event.id, targets) });
  }),
  // POST /api/events/:id/publish {platforms} → {publications}: a retry, or a platform added after the save.
  write("POST", /events\/([a-f0-9-]{36})\/publish/, async ({ request, env, match, viewer }) => {
    const publications = await publishEvent(env, viewer.id, eventId(match), await readJson(request, z.unknown()));
    return json({ publications });
  }),
  // PATCH /api/events/:id {action: "edit", scope, ...} | {action: "cancel"} | {action: "replay", vodUrl} →
  // {event}
  write("PATCH", eventPath, async ({ request, env, match, viewer }) => {
    const body: unknown = await readJson(request, z.unknown());
    const { targets, sync } = publishIntent(body);
    await assertPublishTargets(env, viewer.id, targets, eventId(match));
    const event = await patchEvent(env, viewer.id, eventId(match), body);
    await scheduleChanged(env, viewer.id);
    return json({ event, publications: sync ? await syncEvent(env, event.id, targets) : undefined });
  }),
  // DELETE /api/events/:id, optional body {scope: "one" | "following"} → {deleted: true}
  write("DELETE", eventPath, async ({ request, env, match, viewer }) => {
    const body = request.headers.get("Content-Type") ? await readJson(request, z.unknown()) : {};
    const left = await deleteEvent(env, viewer.id, eventId(match), body);
    await scheduleChanged(env, viewer.id);
    return json({ deleted: true, left });
  }),
  // GET /api/schedule/publishing → {settings, states}; PATCH with the fields that change.
  get(/schedule\/publishing/, async ({ env, viewer }) => {
    return json(await ownPublishView(env, requireViewer(viewer).id));
  }),
  write("PATCH", /schedule\/publishing/, async ({ request, env, viewer }) => {
    return json(await patchPublishSettings(env, viewer.id, await readJson(request, z.unknown())));
  }),
  // GET /api/schedule/publications → {publications}: the state of each upcoming published stream, for the owner.
  get(/schedule\/publications/, async ({ env, viewer }) => {
    return json({ publications: await listPublications(env, requireViewer(viewer).id, Date.now()) });
  }),
  // GET /api/schedule/games?q= → {games}: the shared game list (Twitch categories).
  get(/schedule\/games/, async ({ request, env, viewer }) => {
    const { id } = requireViewer(viewer);
    const { q } = parsedQuery(request, ["q"], gameQuerySchema);
    return json({ games: await searchGames(env, id, q) });
  }),
];

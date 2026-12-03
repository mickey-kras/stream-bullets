import { z } from "zod";
import { assertStreamerWritable } from "../access.server";
import { controlAlerts } from "../alert-control.server";
import { followAnswerRanges } from "../answer-ranges.server";
import { activityAvailable } from "../channel-tokens.server";
import { consumeMutationQuota, getOwnStreamer } from "../data.server";
import { HttpError, getOrigin, json, readJson } from "../http.server";
import { notifyMash, notifyOverlay, notifyOverlayKey, notifyPlayground } from "../live.server";
import { mashStartSchema, runMashAction, type MashAction } from "../mash.server";
import { callIngest } from "../ingest-call.server";
import { alertControlSchema } from "../../lib/alert-control";
import { allContentSources, onAnyOutput } from "../../lib/overlay-layers";
import { playgroundControlSchema, playgroundStatusSchema } from "../../lib/playground/protocol";
import { overlayKeySchema, regenerateOverlayKey, showOverlayKey } from "../overlay-key.server";
import { getOverlayData, getOverlayState, overlayActionSchema, sourceTopics, updateOverlay } from "../overlay.server";
import { layoutActionSchema } from "../../lib/overlay-layouts";
import { requestLocale } from "../../i18n/resolve";
import { getLayouts, updateLayouts, type LayoutUpdate } from "../overlay-layouts.server";
import { notifyTopicCredit } from "../topic-credit.server";
import { get, requireViewer, write, type ApiRoute } from "./router";

// Mash controls use HTTP; taps use the live WebSocket. Create battles with `POST /api/streamers/:handle
// {action:"create", kind:"mash"}`.
export const liveRoutes: ApiRoute[] = [
  // POST /api/mash/:id/start {countdown?} | /end {} | /restart {} → {ok: true}
  write("POST", /mash\/([0-9a-f-]{36})\/(start|end|restart)/, async ({ request, env, match, viewer }) => {
    const input = await readJson(request, mashStartSchema);
    const { streamerId } = await runMashAction(env, viewer.id, match[1], match[2] as MashAction, input);
    notifyMash(env, streamerId, match[1]);
    return json({ ok: true });
  }),
  // GET /api/overlay → {overlay, data, handle}: the owner's overlay control state.
  get(/overlay/, async ({ request, env, viewer }) => {
    const owner = requireViewer(viewer);
    const streamer = await getOwnStreamer(env, owner.id);
    if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
    const overlay = await getOverlayState(env, streamer.id);
    const data = await getOverlayData(env, streamer.id, sourceTopics(allContentSources(overlay.layers)), {
      item: overlay.layers.items.topic,
      list: { locale: requestLocale(request, owner.locale), keep: owner.keepOriginal },
    });
    return json({ overlay, data, handle: streamer.handle, layouts: await getLayouts(env, streamer.id) });
  }),
  // POST /api/overlay/key/show {output?} → {url}: the current link of one output, horizontal without `output`.
  // `url` is null when the output has no key that the server kept.
  write("POST", /overlay\/key\/show/, async ({ request, env, viewer }) => {
    const { output } = await readJson(request, overlayKeySchema);
    const streamer = await getOwnStreamer(env, viewer.id);
    if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
    await consumeMutationQuota(env, viewer.id, true);
    const key = await showOverlayKey(env, viewer.id, streamer.id, output);
    return json({ url: key === null ? null : `${getOrigin(env)}/@${streamer.handle}/overlay?key=${key}` });
  }),
  // POST /api/overlay/key {output?} → {url}: a new key for one output, horizontal without `output`. The old key of
  // that output stops working. The key of the other output stays.
  write("POST", /overlay\/key/, async ({ request, env, viewer }) => {
    const { output } = await readJson(request, overlayKeySchema);
    const streamer = await getOwnStreamer(env, viewer.id);
    if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
    await consumeMutationQuota(env, viewer.id, true);
    const key = await regenerateOverlayKey(env, viewer.id, streamer, output);
    notifyOverlayKey(env, streamer.id, output);
    return json({ url: `${getOrigin(env)}/@${streamer.handle}/overlay?key=${key}` });
  }),
  // POST /api/overlay/characters {op: status|test|stopTest|pause|resume|reset|clear|round|stopRound|remove, id?} →
  // {paused, testEndsAt, round}: the character playground. `status` only reads. Starting a test or a bridge round, a
  // reset, a clear and a removal use the write quota; the others never do, so the owner can always read, stop or pause.
  write("POST", /overlay\/characters/, async ({ request, env, viewer }) => {
    const control = await readJson(request, playgroundControlSchema);
    const streamer = await getOwnStreamer(env, viewer.id);
    if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
    await assertStreamerWritable(env, streamer.id, viewer.id);
    if (!activityAvailable(env)) throw new HttpError(503, "Characters are off on this server.");
    const starts: boolean = control.op === "test" || control.op === "round";
    if (starts && !onAnyOutput((await getOverlayState(env, streamer.id)).layers, "characters"))
      throw new HttpError(400, "Put the characters layer on stream first.");
    if (starts || control.op === "reset" || control.op === "clear" || control.op === "remove")
      await consumeMutationQuota(env, viewer.id);
    const response = await callIngest(env, streamer.id, "playground", {
      init: { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(control) },
    });
    if (response.status === 404) throw new HttpError(404, "That character is not on the playground.");
    if (!response.ok) throw new HttpError(503, "The character playground is not available. Try again.");
    const status = playgroundStatusSchema.safeParse(await response.json().catch((): null => null));
    if (!status.success) throw new Error("playground status invalid");
    return json(status.data);
  }),
  // POST /api/overlay/alerts {op: status|test|mute|skip|replay|goalReset, kind?, on?, id?} → {at, muted, current,
  // waiting, goal}: the alerts and the goal of the page. `status` only reads. A test, a replay and a new count of
  // the goal use the write quota; the others never do, so the owner can always read, mute or skip.
  write("POST", /overlay\/alerts/, async ({ request, env, viewer }) => {
    const control = await readJson(request, alertControlSchema);
    const streamer = await getOwnStreamer(env, viewer.id);
    if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
    return json(await controlAlerts(env, streamer.id, viewer.id, control));
  }),
  // POST /api/overlay/layouts {action: select|create|rename|delete|reset, output, ...} → {overlay, layouts}: the saved
  // layouts of one output and the layout on stream. A selected layout reaches OBS as each other layer change does.
  write("POST", /overlay\/layouts/, async ({ request, env, viewer }) => {
    const action = await readJson(request, layoutActionSchema);
    const streamer = await getOwnStreamer(env, viewer.id);
    if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
    await consumeMutationQuota(env, viewer.id);
    const update: LayoutUpdate = await updateLayouts(env, viewer.id, streamer.id, action);
    const { overlay, layouts, layersChanged } = update;
    // A layout can take the topic layer off stream, or put it there: the time ranges of the replies follow.
    if (layersChanged) await followAnswerRanges(env, streamer.id, Date.now(), "change");
    // Each layout action moves the revision. The other tabs of the owner load the layouts again from that message.
    notifyOverlay(env, streamer.id);
    // Only the layers configure the character playground.
    if (layersChanged) notifyPlayground(env, streamer.id);
    // A layout that puts a topic on stream credits its author, as a feature in Live does.
    notifyTopicCredit(env, streamer.id, update);
    return json({ overlay, layouts });
  }),
  // POST /api/overlay/ranges {} → {ok: true}: compares the automatic time ranges of the replies with the stream of
  // the page now. Live Studio sends it at the start of a stream that is only on the schedule: no stream session
  // starts the ranges of such a stream.
  write("POST", /overlay\/ranges/, async ({ request, env, viewer }) => {
    await readJson(request, z.object({}).strict());
    const streamer = await getOwnStreamer(env, viewer.id);
    if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
    await consumeMutationQuota(env, viewer.id);
    await followAnswerRanges(env, streamer.id, Date.now(), "stream");
    return json({ ok: true });
  }),
  // POST /api/overlay {action: showResults|message|layers|chatTest, ...} → {overlay}
  write("POST", /overlay/, async ({ request, env, viewer }) => {
    const action = await readJson(request, overlayActionSchema);
    const streamer = await getOwnStreamer(env, viewer.id);
    if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
    // Layer edits arrive from grid drags and keys, so they share the write quota with starting a chat test. Stop
    // costs no quota, so the owner can always end a test.
    if (action.action === "layers" || (action.action === "chatTest" && action.on))
      await consumeMutationQuota(env, viewer.id);
    const update = await updateOverlay(env, viewer.id, streamer.id, action);
    const { overlay, changed } = update;
    // The time ranges of the replies follow the topic layer. They are ready before the pages load the new state.
    if (changed && action.action === "layers") await followAnswerRanges(env, streamer.id, Date.now(), "change");
    // An ignored old layer write changed nothing, so the overlay pages need no update.
    if (changed) notifyOverlay(env, streamer.id);
    // Only the layers configure the character playground.
    if (changed && action.action === "layers") notifyPlayground(env, streamer.id);
    // A topic that the change put on stream credits its author.
    notifyTopicCredit(env, streamer.id, update);
    return json({ overlay });
  }),
];

import { notifyGoalCount, notifyRoom } from "../live.server";
import { topicKey, voteKey } from "../goal-votes";
import { translateAfterPost } from "../translation-jobs.server";
import { attachAboutTranslations, translatePageAfterSave } from "../page-translation.server";
import { requestLocale } from "../../i18n/resolve";
import { attachEntryTranslations } from "../entry-translation.server";
import {
  getOwnStreamer,
  getStreamer,
  getVisibleStreamer,
  listEntries,
  listStreamers,
  mutateEntry,
  saveStreamer,
  updateStreamer,
} from "../data.server";
import { HttpError, json, readJson } from "../http.server";
import { createMash, mashCreateSchema } from "../mash.server";
import { requireAdminSession } from "../stepup.server";
import {
  directoryQuerySchema,
  entryActionSchema,
  entryQuerySchema,
  streamerEditSchema,
  streamerSchema,
} from "../validation";
import { get, parsedQuery, write, type ApiRoute } from "./router";

export const streamerRoutes: ApiRoute[] = [
  // GET /api/streamers?cursor&query → {streamers, nextCursor}. Official pages first; suspended pages left out.
  get(/streamers/, async ({ request, env, viewer }) => {
    const input = parsedQuery(request, ["cursor", "query"], directoryQuerySchema);
    const directory = await listStreamers(env, input.cursor, input.query);
    await attachAboutTranslations(
      env,
      directory.streamers,
      requestLocale(request, viewer?.locale ?? null),
      viewer?.keepOriginal ?? [],
    );
    return json(directory);
  }),
  get(/streamers\/([a-z0-9_]{3,30})/, async ({ request, env, match, viewer }) => {
    const input = parsedQuery(request, ["kind", "sort", "query", "cursor", "status"], entryQuerySchema);
    const streamer = await getVisibleStreamer(env, match[1], viewer?.id ?? null);
    if (!streamer) throw new HttpError(404, "Streamer not found.");
    const page = await listEntries(env, streamer, viewer?.id ?? null, input);
    await attachEntryTranslations(
      env,
      page.entries,
      requestLocale(request, viewer?.locale ?? null),
      viewer?.keepOriginal ?? [],
    );
    return json(page);
  }),
  write("POST", /streamers\/([a-z0-9_]{3,30})/, async ({ request, app, env, match, viewer }) => {
    const input = await readJson(request, mashCreateSchema.or(entryActionSchema));
    const streamer = await getStreamer(env, match[1]);
    if (!streamer) throw new HttpError(404, "Streamer not found.");
    // Both call `assertStreamerWritable`. Mash Battles use a choice entry plus a side table.
    // Admin removals require the admin routes' step-up check.
    const result =
      input.action === "create" && input.kind === "mash"
        ? await createMash(env, viewer.id, streamer.id, input)
        : await mutateEntry(env, viewer.id, streamer.id, input, () => requireAdminSession(request, app));
    // A post that the AI review held (docs/moderation.md#ai-review) is only in the review queue: nothing else changed.
    if (result.held) return json(result);
    notifyRoom(env, streamer.id);
    // A poll vote and a new topic count for a goal that counts votes. A changed vote has the same key.
    if (input.action === "vote") notifyGoalCount(env, streamer.id, voteKey(input.id, viewer.id));
    if (input.action === "create" && input.kind === "topic") notifyGoalCount(env, streamer.id, topicKey(result.id));
    // A new topic, poll or comment gets its translations after the response.
    if (input.action === "create") translateAfterPost(env, "entry", result.id, viewer.id);
    if (input.action === "comment") translateAfterPost(env, "comment", result.id, viewer.id);
    return json(result);
  }),
  // PATCH /api/streamer {name?, about?, handle?, logoMode?: "profile" | "logo"} → {streamer}
  write("PATCH", /streamer/, async ({ request, env, viewer }) => {
    const streamer = await updateStreamer(env, viewer.id, await readJson(request, streamerEditSchema));
    translatePageAfterSave(env, streamer.id);
    return json({ streamer });
  }),
  // POST /api/streamer creates a page for approved accounts/admins. PATCH handles later edits.
  write("POST", /streamer/, async ({ request, env, viewer }) => {
    const input = await readJson(request, streamerSchema);
    if (await getOwnStreamer(env, viewer.id)) throw new HttpError(409, "You already have a streamer page.");
    const streamer = await saveStreamer(env, viewer.id, input);
    translatePageAfterSave(env, streamer.id);
    return json({ streamer });
  }),
];

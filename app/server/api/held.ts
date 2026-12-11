import { requestLocale } from "../../i18n/resolve";
import { consumeMutationQuota, getStreamer } from "../data.server";
import { topicKey } from "../goal-votes";
import {
  heldActionSchema,
  heldTranslationSchema,
  listHeldQueue,
  listOwnHeld,
  resolveHeld,
  translateHeld,
  type HeldResult,
} from "../held-posts.server";
import { HttpError, json, queryParams, readJson } from "../http.server";
import { notifyGoalCount, notifyRoom } from "../live.server";
import { translateAfterPost } from "../translation-jobs.server";
import type { AppEnv } from "../../env";
import { get, requireViewer, write, type ApiRoute } from "./router";

/** A published held post gets what a new post gets: the live update, the goal count and the translations. */
function afterPublish(env: AppEnv, published: NonNullable<HeldResult["published"]>): void {
  const { kind, id, streamerId, authorId } = published;
  notifyRoom(env, streamerId);
  if (kind === "topic") notifyGoalCount(env, streamerId, topicKey(id));
  translateAfterPost(env, kind === "comment" || kind === "edit" ? "comment" : "entry", id, authorId);
}

// The AI review of posts (docs/moderation.md#ai-review).
export const heldRoutes: ApiRoute[] = [
  // GET /api/held?cursor= → {items: HeldPost[], next}: the review queue of the own page, newest first, 50 for each
  // page, with the stored translations in the language of the owner.
  get(/held/, async ({ request, env, viewer }) => {
    const user = requireViewer(viewer);
    const cursor = queryParams(request, ["cursor"]).get("cursor");
    return json(await listHeldQueue(env, user.id, requestLocale(request, user.locale), user.keepOriginal, cursor));
  }),
  // GET /api/streamers/:handle/held → {items: OwnHeldPost[]}: the own held posts of the viewer on the page.
  get(/streamers\/([a-z0-9_]{3,30})\/held/, async ({ request, env, match, viewer }) => {
    const user = requireViewer(viewer);
    queryParams(request, []);
    const streamer = await getStreamer(env, match[1]);
    if (!streamer) throw new HttpError(404, "Streamer not found.");
    return json({ items: await listOwnHeld(env, user.id, streamer.id) });
  }),
  // POST /api/held {action: "approve" | "remove" | "block" | "withdraw", id} → {published}. The page owner approves,
  // removes, or blocks the author; the author withdraws an own held post.
  write("POST", /held/, async ({ request, env, viewer }) => {
    const input = await readJson(request, heldActionSchema);
    await consumeMutationQuota(env, viewer.id);
    const result: HeldResult = await resolveHeld(env, viewer.id, input);
    if (result.published) afterPublish(env, result.published);
    return json({ published: result.published ? { kind: result.published.kind, id: result.published.id } : null });
  }),
  // POST /api/held/translation {id, locale} → {translation: {text, from?} | null}: the page owner only.
  write("POST", /held\/translation/, async ({ request, env, viewer }) => {
    const input = await readJson(request, heldTranslationSchema);
    return json({ translation: await translateHeld(env, viewer.id, input, viewer.keepOriginal) });
  }),
];

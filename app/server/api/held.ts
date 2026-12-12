import { z } from "zod";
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
  type OfficialGate,
} from "../held-posts.server";
import { HttpError, json, queryParams, readJson } from "../http.server";
import { notifyGoalCount, notifyRoom } from "../live.server";
import { translateAfterPost } from "../translation-jobs.server";
import type { AppEnv } from "../../env";
import { requireAdminSession } from "../stepup.server";
import { get, requireViewer, write, type ApiContext, type ApiRoute } from "./router";

/** A published held post gets what a new post gets: the live update, the goal count and the translations. */
function afterPublish(env: AppEnv, published: NonNullable<HeldResult["published"]>): void {
  const { kind, id, streamerId, authorId } = published;
  notifyRoom(env, streamerId);
  if (kind === "topic") notifyGoalCount(env, streamerId, topicKey(id));
  translateAfterPost(env, kind === "comment" || kind === "edit" ? "comment" : "entry", id, authorId);
}

/** The admin session check, with its step-up, for the held posts of the official Ideas board. */
function officialGate({ request, app }: ApiContext): OfficialGate {
  return async (): Promise<void> => {
    await requireAdminSession(request, app);
  };
}

/** Whether the queue may list the official Ideas board: an administrator who passes the admin session check. */
async function officialQueue(context: ApiContext): Promise<boolean> {
  try {
    await officialGate(context)();
    return true;
  } catch (error: unknown) {
    if (error instanceof HttpError) return false;
    throw error;
  }
}

// The AI review of posts (docs/moderation.md#ai-review).
export const heldRoutes: ApiRoute[] = [
  // GET /api/held?cursor= → {items: HeldPost[], next}: the review queue of the own page, newest first, 50 for each
  // page, with the stored translations in the language of the owner.
  get(/held/, async (context) => {
    const { request, env } = context;
    const user = requireViewer(context.viewer);
    const cursor = queryParams(request, ["cursor"]).get("cursor");
    const locale = requestLocale(request, user.locale);
    return json(await listHeldQueue(env, user.id, locale, user.keepOriginal, cursor, await officialQueue(context)));
  }),
  // GET /api/streamers/:handle/held?entry=&cursor= → {items: OwnHeldPost[], next}: the own held posts of the viewer
  // in one place of the page: its topics, polls and Mash Battles, or the comments of the entry `entry`.
  get(/streamers\/([a-z0-9_]{3,30})\/held/, async ({ request, env, match, viewer }) => {
    const user = requireViewer(viewer);
    const params = queryParams(request, ["entry", "cursor"]);
    const entryId = params.get("entry");
    if (entryId !== null && !z.uuid().safeParse(entryId).success) throw new HttpError(400, "Invalid entry.");
    const streamer = await getStreamer(env, match[1]);
    if (!streamer) throw new HttpError(404, "Streamer not found.");
    return json(await listOwnHeld(env, user.id, streamer.id, { entryId, cursor: params.get("cursor") }));
  }),
  // POST /api/held {action: "approve" | "remove" | "block" | "withdraw", id} → {published}. The page owner approves,
  // removes, or blocks the author; the author withdraws an own held post.
  write("POST", /held/, async (context) => {
    const { request, env, viewer } = context;
    const input = await readJson(request, heldActionSchema);
    await consumeMutationQuota(env, viewer.id);
    const result: HeldResult = await resolveHeld(env, viewer.id, input, officialGate(context));
    if (result.published) afterPublish(env, result.published);
    return json({ published: result.published ? { kind: result.published.kind, id: result.published.id } : null });
  }),
  // POST /api/held/translation {id, locale} → {translation: {text, from?} | null}: the page owner only.
  write("POST", /held\/translation/, async (context) => {
    const { request, env, viewer } = context;
    const input = await readJson(request, heldTranslationSchema);
    const gate = officialGate(context);
    return json({ translation: await translateHeld(env, viewer.id, input, viewer.keepOriginal, gate) });
  }),
];

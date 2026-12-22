import { consumeMutationQuota } from "../data.server";
import type { AppEnv } from "../../env";
import { json, queryParams, readJson } from "../http.server";
import { notifyRoom } from "../live.server";
import { refreshPageOverlay } from "../overlay.server";
import { blockActionSchema, listPageBlocks, ownerBlock } from "../page-blocks.server";
import { get, requireViewer, write, type ApiRoute } from "./router";

/** After a changed block: the posts of the account can leave the page and the overlay, or come back. */
export async function publishBlock(env: AppEnv, streamerId: string): Promise<void> {
  notifyRoom(env, streamerId);
  await refreshPageOverlay(env, streamerId, ["poll", "topic"]);
}

// Page blocks of the own page (docs/moderation.md). Admins use `/api/admin/streamers/:id/blocks`.
export const pageBlockRoutes: ApiRoute[] = [
  // GET /api/page-blocks?cursor= → {blocks: PageBlock[], next}. The blocked accounts of the own page, newest first,
  // 100 for each page; `next` is the cursor of the next page or null.
  get(/page-blocks/, async ({ request, env, viewer }) => {
    const cursor = queryParams(request, ["cursor"]).get("cursor");
    return json(await listPageBlocks(env, requireViewer(viewer).id, cursor));
  }),
  // POST /api/page-blocks {action: "block" | "unblock", userId, reason?, hide?} → {blocked, changed}
  write("POST", /page-blocks/, async ({ request, env, viewer }) => {
    const input = await readJson(request, blockActionSchema);
    await consumeMutationQuota(env, viewer.id);
    const { streamerId, blocked, changed } = await ownerBlock(env, viewer.id, input);
    if (changed) await publishBlock(env, streamerId);
    return json({ blocked, changed });
  }),
];

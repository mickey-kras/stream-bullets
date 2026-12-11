import { consumeMutationQuota } from "../data.server";
import { json, queryParams, readJson } from "../http.server";
import { blockActionSchema, listPageBlocks, ownerBlock } from "../page-blocks.server";
import { get, requireViewer, write, type ApiRoute } from "./router";

// Page blocks of the own page (docs/moderation.md). Admins use `/api/admin/streamers/:id/blocks`.
export const pageBlockRoutes: ApiRoute[] = [
  // GET /api/page-blocks → {blocks: PageBlock[]}. The blocked accounts of the own page, newest first.
  get(/page-blocks/, async ({ request, env, viewer }) => {
    queryParams(request, []);
    return json({ blocks: await listPageBlocks(env, requireViewer(viewer).id) });
  }),
  // POST /api/page-blocks {action: "block" | "unblock", userId, reason?} → {blocked, changed}
  write("POST", /page-blocks/, async ({ request, env, viewer }) => {
    const input = await readJson(request, blockActionSchema);
    await consumeMutationQuota(env, viewer.id);
    const { blocked, changed } = await ownerBlock(env, viewer.id, input);
    return json({ blocked, changed });
  }),
];

import { z } from "zod";
import { listAssistantGrants, revokeAssistant } from "../assistants.server";
import { HttpError, json, readJson } from "../http.server";
import { get, requireViewer, write, type ApiRoute } from "./router";

const revokeSchema = z.object({ clientId: z.string().min(1).max(512) }).strict();

export const assistantRoutes: readonly ApiRoute[] = [
  // The assistants that the account connected, for Settings.
  get(/assistants/, async ({ env, viewer }) => {
    const user = requireViewer(viewer);
    return json({ assistants: await listAssistantGrants(env, user.id) });
  }),
  write("POST", /assistants\/revoke/, async ({ request, env, viewer }) => {
    const { clientId } = await readJson(request, revokeSchema);
    if (!(await revokeAssistant(env, viewer.id, clientId)))
      throw new HttpError(404, "This assistant is not connected.");
    return json({ ok: true });
  }),
];

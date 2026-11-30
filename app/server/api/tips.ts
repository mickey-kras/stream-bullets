import { z } from "zod";
import { TIP_SERVICES } from "../../../db/enums";
import type { AppEnv } from "../../env";
import { TIP_SECRET, tipHookUrl, type TipService, type TipServiceView } from "../../lib/tips";
import type { Streamer } from "../../types";
import { assertStreamerWritable } from "../access.server";
import { requireRecentSignIn } from "../auth.server";
import { consumeMutationQuota, getOwnStreamer } from "../data.server";
import { HttpError, getOrigin, json, queryParams, readJson } from "../http.server";
import {
  createTipConnection,
  disconnectTip,
  listTipConnections,
  rotateTipKey,
  saveTipSecret,
} from "../tip-connections.server";
import { get, requireViewer, write, type ApiRoute, type WriteContext } from "./router";

/** Making a URL, making a new URL, and disconnecting take no options. */
const emptySchema = z.object({}).strict();
/** The secret: printable ASCII without spaces, 8 to 256 characters (TIP_SECRET). The route checks it first. */
const secretSchema = z.object({ secret: z.string().max(1000) }).strict();

const RECENT_SIGN_IN = "Sign in again to change tip services.";
const SERVICE = `(${TIP_SERVICES.join("|")})`;

async function ownStreamer(env: AppEnv, userId: string): Promise<Streamer> {
  const streamer: Streamer | null = await getOwnStreamer(env, userId);
  if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
  return streamer;
}

function serviceOf(match: RegExpExecArray): TipService {
  return z.enum(TIP_SERVICES).parse(match[1]);
}

/** The state of one service after a change. */
async function stateOf(env: AppEnv, streamerId: string, service: TipService): Promise<TipServiceView> {
  const states: TipServiceView[] = await listTipConnections(env, streamerId);
  const state: TipServiceView | undefined = states.find((item: TipServiceView): boolean => item.service === service);
  if (!state) throw new Error("tip service missing");
  return state;
}

/**
 * The checks of a change, in the order of the channel connections: the owner's page, a writable page when
 * `writable` is set (a disconnect works on a frozen page), a recent sign-in, and the content quota.
 */
async function changeTarget({ request, env, viewer }: WriteContext, options: { writable: boolean }): Promise<Streamer> {
  const streamer: Streamer = await ownStreamer(env, viewer.id);
  if (options.writable) await assertStreamerWritable(env, streamer.id, viewer.id);
  await requireRecentSignIn(request, env, Date.now(), RECENT_SIGN_IN);
  await consumeMutationQuota(env, viewer.id, true);
  return streamer;
}

/**
 * Tip services for the owner's page (docs/tip-services.md). Changes need a recent sign-in and count against the
 * content quota. Only the answer of a new URL has the key, inside the webhook URL. No answer has the hash of the key
 * or the secret: the secret is write-only.
 */
export const tipRoutes: ApiRoute[] = [
  // GET /api/tips → {tips}
  get(/tips/, async ({ request, env, viewer }) => {
    queryParams(request, []);
    const owner = requireViewer(viewer);
    const streamer: Streamer = await ownStreamer(env, owner.id);
    return json({ tips: await listTipConnections(env, streamer.id) });
  }),
  // POST /api/tips/:service/connect {} → {url, tip}. The URL shows only in this answer.
  write("POST", new RegExp(`tips/${SERVICE}/connect`), async (context: WriteContext) => {
    await readJson(context.request, emptySchema);
    const streamer: Streamer = await changeTarget(context, { writable: true });
    const service: TipService = serviceOf(context.match);
    const key: string = await createTipConnection(context.env, streamer.id, service, Date.now(), context.viewer.id);
    return json({
      url: tipHookUrl(getOrigin(context.env), service, key),
      tip: await stateOf(context.env, streamer.id, service),
    });
  }),
  // POST /api/tips/:service/rotate {} → {url, tip}. The old URL stops at once. The new URL shows only in this answer.
  write("POST", new RegExp(`tips/${SERVICE}/rotate`), async (context: WriteContext) => {
    await readJson(context.request, emptySchema);
    const streamer: Streamer = await changeTarget(context, { writable: true });
    const service: TipService = serviceOf(context.match);
    const key: string = await rotateTipKey(context.env, streamer.id, service, Date.now(), context.viewer.id);
    return json({
      url: tipHookUrl(getOrigin(context.env), service, key),
      tip: await stateOf(context.env, streamer.id, service),
    });
  }),
  // PUT /api/tips/:service/secret {secret} → {tip}. After the save, only the new secret checks a notification.
  write("PUT", new RegExp(`tips/${SERVICE}/secret`), async (context: WriteContext) => {
    const { secret } = await readJson(context.request, secretSchema);
    if (!TIP_SECRET.test(secret))
      throw new HttpError(400, "Paste the secret of the tip service.", "tip_secret_invalid");
    const streamer: Streamer = await changeTarget(context, { writable: true });
    const service: TipService = serviceOf(context.match);
    await saveTipSecret(context.env, streamer.id, service, secret, Date.now(), context.viewer.id);
    return json({ tip: await stateOf(context.env, streamer.id, service) });
  }),
  // DELETE /api/tips/:service → {tip}. A frozen page may still disconnect: it only removes access. The ledger stays.
  write("DELETE", new RegExp(`tips/${SERVICE}`), async (context: WriteContext) => {
    // Like DELETE /api/channels/:platform: no body, or an empty JSON object.
    if (context.request.headers.get("Content-Type")) await readJson(context.request, emptySchema);
    const streamer: Streamer = await changeTarget(context, { writable: false });
    const service: TipService = serviceOf(context.match);
    await disconnectTip(context.env, streamer.id, service, Date.now(), context.viewer.id);
    return json({ tip: await stateOf(context.env, streamer.id, service) });
  }),
];

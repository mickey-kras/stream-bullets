import { z } from "zod";
import { chatModerationSchema, chatReleaseSchema } from "../../lib/chat-moderation";
import { readNaughtyList } from "../chat-ai-check.server";
import { patchChatBotSettings, readChatBotSettings } from "../chat-bot.server";
import { moderateLiveChat, releaseLiveChat } from "../chat-moderation.server";
import { getOwnStreamer } from "../data.server";
import { HttpError, json, queryParams, readJson, requireNotCrossSite } from "../http.server";
import { get, requireViewer, write, type ApiRoute } from "./router";

/** The chatbot of the owner's page (docs/chat-bot.md). Only the owner of a page reads and changes it. */
export const chatBotRoutes: ApiRoute[] = [
  get(/chat-bot/, async ({ request, env, viewer }) => {
    queryParams(request, []);
    const owner = requireViewer(viewer);
    const streamer = await getOwnStreamer(env, owner.id);
    if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
    return json(await readChatBotSettings(env.DB, streamer.id));
  }),
  write("PATCH", /chat-bot/, async ({ request, env, viewer }) =>
    json(await patchChatBotSettings(env, viewer.id, await readJson(request, z.unknown()))),
  ),
  // POST /api/chat-bot/moderate {platform, action: delete|timeout|ban, messageId, userId, durationSec?} → {result}:
  // a moderation in Live chat as the owner's account (docs/chat-bot.md#moderation).
  write("POST", /chat-bot\/moderate/, async ({ request, env, viewer }) => {
    const moderation = await readJson(request, chatModerationSchema);
    const streamer = await getOwnStreamer(env, viewer.id);
    if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
    await moderateLiveChat(env, streamer, moderation, "tools");
    return json({ result: "done" });
  }),
  // POST /api/chat-bot/release {platform, messageId} → {result}: the owner says that a message that the AI check
  // flagged is not a problem. The overlays can show it (docs/chat-bot.md#ai-check).
  write("POST", /chat-bot\/release/, async ({ request, env, viewer }) => {
    const release = await readJson(request, chatReleaseSchema);
    const streamer = await getOwnStreamer(env, viewer.id);
    if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
    await releaseLiveChat(env, streamer, release);
    return json({ result: "done" });
  }),
  // GET /api/chat-bot/naughty-list → {chatters}: the viewers with violations of the AI check in the last 90 days
  // (docs/chat-bot.md#naughty-list). Private: only the owner, and no cross-site read.
  get(/chat-bot\/naughty-list/, async ({ request, env, viewer }) => {
    requireNotCrossSite(request, env);
    queryParams(request, []);
    const owner = requireViewer(viewer);
    const streamer = await getOwnStreamer(env, owner.id);
    if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
    return json({ chatters: await readNaughtyList(env, streamer.id, Date.now()) });
  }),
];

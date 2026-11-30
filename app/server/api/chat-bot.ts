import { z } from "zod";
import { chatModerationSchema } from "../../lib/chat-moderation";
import { patchChatBotSettings, readChatBotSettings } from "../chat-bot.server";
import { moderateLiveChat } from "../chat-moderation.server";
import { getOwnStreamer } from "../data.server";
import { HttpError, json, queryParams, readJson } from "../http.server";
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
];

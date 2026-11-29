import { z } from "zod";
import { readChatBotSettings, saveChatBotSettings } from "../chat-bot.server";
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
  write("PUT", /chat-bot/, async ({ request, env, viewer }) =>
    json(await saveChatBotSettings(env, viewer.id, await readJson(request, z.unknown()))),
  ),
];

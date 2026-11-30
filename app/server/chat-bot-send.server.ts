import { z } from "zod";
import type { AppEnv } from "../env";
import type { ActivityPlatform } from "../lib/activity";
import { ProviderError, ReauthRequired, providerClient } from "./channel-providers.server";
import { EXTERNAL_TIMEOUT_MS } from "./http.server";

/**
 * Posts one chat message as the streamer's own account (docs/chat-bot.md). The caller gives a reply that
 * `safeReply` made. A refused token throws ReauthRequired; each other failure throws ProviderError with the status,
 * and never with the text of the message.
 */

export interface ChatPost {
  platform: ActivityPlatform;
  /** The id of the channel on the platform: the broadcaster, who is also the sender. */
  channelId: string;
  accessToken: string;
  text: string;
  /** The message that the reply answers. YouTube has no replies: it posts a new message. */
  replyTo: string | null;
  /** The live chat of the YouTube broadcast. Null on Twitch and Kick. */
  liveChatId: string | null;
}

const twitchSentSchema = z.object({ data: z.array(z.object({ is_sent: z.boolean() })).min(1) });

async function postJson(url: string, headers: Record<string, string>, body: unknown): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
  });
  if (response.status === 401) throw new ReauthRequired();
  if (!response.ok) throw new ProviderError(response.status);
  // Twitch answers 200 with `is_sent: false` when it drops a message (for example a duplicate or AutoMod).
  if (url.startsWith("https://api.twitch.tv/")) {
    const answer = twitchSentSchema.safeParse(await response.json().catch((): null => null));
    if (answer.success && !answer.data.data[0].is_sent) throw new ProviderError(response.status, "not_sent");
  }
}

export async function postChat(env: AppEnv, post: ChatPost): Promise<void> {
  const auth = { Authorization: `Bearer ${post.accessToken}` };
  if (post.platform === "twitch")
    return postJson(
      "https://api.twitch.tv/helix/chat/messages",
      { ...auth, "Client-Id": providerClient(env, "twitch").id },
      {
        broadcaster_id: post.channelId,
        sender_id: post.channelId,
        message: post.text,
        ...(post.replyTo ? { reply_parent_message_id: post.replyTo } : {}),
      },
    );
  if (post.platform === "kick")
    return postJson("https://api.kick.com/public/v1/chat", auth, {
      content: post.text,
      type: "user",
      broadcaster_user_id: Number(post.channelId),
      ...(post.replyTo ? { reply_to_message_id: post.replyTo } : {}),
    });
  if (post.liveChatId === null) throw new ProviderError(404, "liveChatNotFound");
  return postJson("https://www.googleapis.com/youtube/v3/liveChat/messages?part=snippet", auth, {
    snippet: {
      liveChatId: post.liveChatId,
      type: "textMessageEvent",
      textMessageDetails: { messageText: post.text },
    },
  });
}

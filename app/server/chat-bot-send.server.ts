import { z } from "zod";
import type { AppEnv } from "../env";
import type { ActivityPlatform } from "../lib/activity";
import { platformTimeout, type ChatModeration } from "../lib/chat-moderation";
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

/** One moderation call as the streamer's own account (docs/chat-bot.md#moderation). */
export interface ModerationCall {
  moderation: ChatModeration;
  /** The id of the channel on the platform: the broadcaster, who is also the moderator. */
  channelId: string;
  accessToken: string;
  /** The live chat of the YouTube broadcast. Null on Twitch and Kick. */
  liveChatId: string | null;
}

async function send(
  method: "POST" | "DELETE",
  url: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<void> {
  const response = await fetch(url, {
    method,
    headers: {
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
  });
  if (response.status === 401) throw new ReauthRequired();
  if (!response.ok) throw new ProviderError(response.status);
}

/**
 * Deletes a message, or times out or bans its sender. A refused token throws ReauthRequired; each other failure
 * throws ProviderError with the status. No call sends a reason: the platforms keep their own moderation log.
 */
export async function moderateChat(env: AppEnv, call: ModerationCall): Promise<void> {
  const { moderation } = call;
  const auth = { Authorization: `Bearer ${call.accessToken}` };
  const duration: number | null = moderation.action === "timeout" ? moderation.durationSec : null;
  if (moderation.platform === "twitch") {
    const twitch = { ...auth, "Client-Id": providerClient(env, "twitch").id };
    const query = new URLSearchParams({ broadcaster_id: call.channelId, moderator_id: call.channelId });
    if (moderation.action === "delete") {
      query.set("message_id", moderation.messageId);
      return send("DELETE", `https://api.twitch.tv/helix/moderation/chat?${query}`, twitch);
    }
    return send("POST", `https://api.twitch.tv/helix/moderation/bans?${query}`, twitch, {
      data: {
        user_id: moderation.userId,
        ...(duration === null ? {} : { duration: platformTimeout("twitch", duration) }),
      },
    });
  }
  if (moderation.platform === "kick") {
    if (moderation.action === "delete")
      return send("DELETE", `https://api.kick.com/public/v1/chat/${encodeURIComponent(moderation.messageId)}`, auth);
    return send("POST", "https://api.kick.com/public/v1/moderation/bans", auth, {
      broadcaster_user_id: Number(call.channelId),
      user_id: Number(moderation.userId),
      // Kick takes minutes. Each timeout choice is a whole number of minutes.
      ...(duration === null ? {} : { duration: platformTimeout("kick", duration) }),
    });
  }
  if (moderation.action === "delete")
    return send(
      "DELETE",
      `https://www.googleapis.com/youtube/v3/liveChat/messages?${new URLSearchParams({ id: moderation.messageId })}`,
      auth,
    );
  if (call.liveChatId === null) throw new ProviderError(404, "liveChatNotFound");
  return send("POST", "https://www.googleapis.com/youtube/v3/liveChat/bans?part=snippet", auth, {
    snippet: {
      liveChatId: call.liveChatId,
      type: duration === null ? "permanent" : "temporary",
      bannedUserDetails: { channelId: moderation.userId },
      ...(duration === null ? {} : { banDurationSeconds: platformTimeout("youtube", duration) }),
    },
  });
}

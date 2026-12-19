import { z } from "zod";
import { EXTERNAL_TIMEOUT_MS } from "./http.server";

/**
 * The emoji pictures of a YouTube live chat. The YouTube Data API sends YouTube's own emoji and the member emoji of a
 * channel as `:code:` text with no image. Only the web chat of youtube.com has the pictures, in each message that
 * uses one. That chat is not a documented API: the poll reads it signed out, next to the Data API, only to learn the
 * pictures. When a read fails, the codes stay labels (channel-normalize.ts) and the chat poll goes on.
 */

/** The web chat of one live video: the token of the next read and the web client version that it needs. */
export interface YoutubeWebChat {
  videoId: string;
  clientVersion: string;
  continuation: string;
}

/** The picture of one emoji code. `seenAt` is when a chat message last used it. */
export interface YoutubeEmoji {
  id: string;
  url: string;
  seenAt: number;
}

/** The known emoji pictures of a channel, by code (`:_hello:`, `:face-blue-smiling:`). */
export type YoutubeEmojis = Readonly<Record<string, YoutubeEmoji>>;

/** At most this many codes are kept for a channel; the ones that chat used least recently go first. */
export const MAX_YOUTUBE_EMOJIS = 1000;
/** A code that no chat message used for this long is dropped: a channel can replace its member emoji. */
export const YOUTUBE_EMOJI_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A code is written again only when it was last seen longer ago than this, so a busy chat does not write each poll. */
const SEEN_REFRESH_MS = 24 * 60 * 60 * 1000;

const WEB = "https://www.youtube.com";
const HEADERS: Readonly<Record<string, string>> = {
  // The web chat answers a desktop browser; SOCS skips the consent page that some regions get first.
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
  Cookie: "SOCS=CAI",
};
const MAX_PAGE_LENGTH = 4_000_000;
const INITIAL_DATA = 'window["ytInitialData"] = ';
const CLIENT_VERSION = /"INNERTUBE_CLIENT_VERSION":"(\d{1,4}\.\d{8}\.\d{1,4}\.\d{1,4})"/;

/** A web chat read that cannot go on. The code names why, for the log; it holds no chat data. */
export class WebChatError extends Error {
  constructor(code: string) {
    super(code);
    this.name = "WebChatError";
  }
}

const continuationSchema = z.object({ continuation: z.string().min(1).max(4000) });
const continuationsSchema = z
  .array(z.record(z.string(), z.unknown()))
  .max(10)
  .transform((items): string | null => {
    for (const item of items)
      for (const value of Object.values(item)) {
        const parsed = continuationSchema.safeParse(value);
        if (parsed.success) return parsed.data.continuation;
      }
    return null;
  });

// A picture of a YouTube or member emoji: a key on a ggpht host and size options. Unicode emoji have pictures on
// another host; the Data API sends them as text, so they are left out.
const IMAGE = /^https:\/\/(yt[34]\.ggpht\.com)\/([\w-]{20,400})=[\w-]{1,80}$/;
const emojiSchema = z.object({
  emojiId: z.string().regex(/^[\w/-]{1,128}$/),
  shortcuts: z
    .array(z.string().regex(/^:[\w-]{1,64}:$/))
    .min(1)
    .max(8),
  image: z.object({
    thumbnails: z
      .array(z.object({ url: z.string().max(600) }))
      .min(1)
      .max(8),
  }),
});

/** The picture URL of an emoji, rebuilt at 48 pixels from a checked key, or null for another kind of picture. */
function emojiUrl(thumbnails: readonly { url: string }[]): string | null {
  const match = IMAGE.exec(thumbnails[0].url);
  return match ? `https://${match[1]}/${match[2]}=w48-h48-c-k-nd` : null;
}

/** The emoji of an `emoji` object with a picture on a ggpht host, by code, or null for another object. */
function emojiOf(value: unknown, now: number): Record<string, YoutubeEmoji> | null {
  if (value === undefined) return null;
  const emoji = emojiSchema.safeParse(value);
  const url: string | null = emoji.success ? emojiUrl(emoji.data.image.thumbnails) : null;
  if (!emoji.success || url === null) return null;
  const { emojiId, shortcuts } = emoji.data;
  return Object.fromEntries(
    shortcuts.map((code: string): [string, YoutubeEmoji] => [code, { id: emojiId, url, seenAt: now }]),
  );
}

/** The emoji in a chat response, by code: each `emoji` object that has a picture on a ggpht host. */
export function chatEmojis(data: unknown, now: number): Record<string, YoutubeEmoji> {
  const found: Record<string, YoutubeEmoji> = {};
  const stack: unknown[] = [data];
  for (let visited = 0; stack.length > 0 && visited < 200_000; visited += 1) {
    const node: unknown = stack.pop();
    if (typeof node !== "object" || node === null) continue;
    const values: unknown[] = Array.isArray(node) ? node : Object.values(node);
    const emoji = Array.isArray(node) ? null : emojiOf((node as Record<string, unknown>).emoji, now);
    if (emoji) Object.assign(found, emoji);
    else stack.push(...values);
  }
  return found;
}

async function webFetch(url: string, init: RequestInit): Promise<Response> {
  const response = await fetch(url, {
    ...init,
    headers: { ...HEADERS, ...init.headers },
    redirect: "manual",
    signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
  });
  if (!response.ok) throw new WebChatError(`status_${response.status}`);
  return response;
}

/** Opens the web chat of a live video: its first token and the emoji of the messages that the page shows. */
export async function openYoutubeWebChat(
  videoId: string,
  now: number,
): Promise<{ chat: YoutubeWebChat; emojis: Record<string, YoutubeEmoji> }> {
  if (!/^[\w-]{11}$/.test(videoId)) throw new WebChatError("video_id");
  const response = await webFetch(`${WEB}/live_chat?${new URLSearchParams({ v: videoId, is_popout: "1" })}`, {
    headers: { Accept: "text/html" },
  });
  const page: string = (await response.text()).slice(0, MAX_PAGE_LENGTH);
  const clientVersion: string | undefined = CLIENT_VERSION.exec(page)?.[1];
  const start: number = page.indexOf(INITIAL_DATA);
  const end: number = start < 0 ? -1 : page.indexOf(";</script>", start);
  if (!clientVersion || end < 0) throw new WebChatError("page_shape");
  let data: unknown;
  try {
    data = JSON.parse(page.slice(start + INITIAL_DATA.length, end));
  } catch {
    throw new WebChatError("page_json");
  }
  const chat = z
    .object({ contents: z.object({ liveChatRenderer: z.object({ continuations: continuationsSchema }) }) })
    .safeParse(data);
  const continuation: string | null = chat.success ? chat.data.contents.liveChatRenderer.continuations : null;
  if (continuation === null) throw new WebChatError("no_chat");
  return { chat: { videoId, clientVersion, continuation }, emojis: chatEmojis(data, now) };
}

/** Reads the web chat messages since the token: their emoji and the token of the next read. */
export async function readYoutubeWebChat(
  chat: YoutubeWebChat,
  now: number,
): Promise<{ chat: YoutubeWebChat; emojis: Record<string, YoutubeEmoji> }> {
  const response = await webFetch(`${WEB}/youtubei/v1/live_chat/get_live_chat?prettyPrint=false`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      context: { client: { clientName: "WEB", clientVersion: chat.clientVersion, hl: "en", gl: "US" } },
      continuation: chat.continuation,
    }),
  });
  const data: unknown = await response.json();
  const parsed = z
    .object({
      continuationContents: z.object({ liveChatContinuation: z.object({ continuations: continuationsSchema }) }),
    })
    .safeParse(data);
  const continuation: string | null = parsed.success
    ? parsed.data.continuationContents.liveChatContinuation.continuations
    : null;
  if (continuation === null) throw new WebChatError("no_continuation");
  return { chat: { ...chat, continuation }, emojis: chatEmojis(data, now) };
}

/**
 * The known emoji with the ones just read, or `known` itself when nothing worth a write changed. Codes unused for
 * YOUTUBE_EMOJI_TTL_MS go, then the least recently used beyond MAX_YOUTUBE_EMOJIS.
 */
export function mergeEmojis(
  known: YoutubeEmojis,
  read: Readonly<Record<string, YoutubeEmoji>>,
  now: number,
): YoutubeEmojis {
  const changed: boolean = Object.entries(read).some(([code, emoji]: [string, YoutubeEmoji]): boolean => {
    const before: YoutubeEmoji | undefined = known[code];
    return before?.url !== emoji.url || before.id !== emoji.id || now - before.seenAt >= SEEN_REFRESH_MS;
  });
  const expired: boolean = Object.values(known).some(
    (emoji: YoutubeEmoji): boolean => now - emoji.seenAt >= YOUTUBE_EMOJI_TTL_MS,
  );
  if (!changed && !expired) return known;
  const kept: [string, YoutubeEmoji][] = Object.entries({ ...known, ...read })
    .filter(([, emoji]: [string, YoutubeEmoji]): boolean => now - emoji.seenAt < YOUTUBE_EMOJI_TTL_MS)
    .sort((a, b): number => b[1].seenAt - a[1].seenAt)
    .slice(0, MAX_YOUTUBE_EMOJIS);
  return Object.fromEntries(kept);
}

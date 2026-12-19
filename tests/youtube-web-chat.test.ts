import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chatEmojis,
  MAX_YOUTUBE_EMOJIS,
  mergeEmojis,
  openYoutubeWebChat,
  readYoutubeWebChat,
  YOUTUBE_EMOJI_TTL_MS,
  type YoutubeEmoji,
  type YoutubeEmojis,
} from "../app/server/youtube-web-chat.server";
import { emojiRun, UNICODE_RUN, WEB_CHAT_VERSION, webChatPage, webChatRead } from "./helpers/youtube-web-chat";

const HELLO_KEY = "hello-key-0123456789abcdef";
const WAVE_KEY = "wave-key-0123456789abcdefg";
const now = 1_800_000_000_000;

function answers(...responses: (() => Response)[]): Request[] {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", (input: string, init?: RequestInit): Promise<Response> => {
    requests.push(new Request(input, init));
    return Promise.resolve(responses[Math.min(requests.length - 1, responses.length - 1)]());
  });
  return requests;
}

afterEach((): void => {
  vi.unstubAllGlobals();
});

describe("YouTube web chat emoji", (): void => {
  it("opens the chat of a video with its token, client version and the emoji of the page", async (): Promise<void> => {
    const page = webChatPage([[{ text: "hi " }, emojiRun([":_hello:", ":hello:"], HELLO_KEY)], [UNICODE_RUN]]);
    const requests = answers(() => new Response(page, { headers: { "Content-Type": "text/html" } }));
    const opened = await openYoutubeWebChat("abcdefghijk", now);
    expect(opened.chat).toEqual({ videoId: "abcdefghijk", clientVersion: WEB_CHAT_VERSION, continuation: "token-0" });
    const hello: YoutubeEmoji = {
      id: `UCowner0000000000000000/${HELLO_KEY.slice(0, 12)}`,
      url: `https://yt3.ggpht.com/${HELLO_KEY}=w48-h48-c-k-nd`,
      seenAt: now,
    };
    // The Unicode emoji comes as text from the Data API, so its Noto picture is left out.
    expect(opened.emojis).toEqual({ ":_hello:": hello, ":hello:": hello });
    expect(requests[0].url).toBe("https://www.youtube.com/live_chat?v=abcdefghijk&is_popout=1");
    expect(requests[0].headers.get("Cookie")).toBe("SOCS=CAI");
  });

  it("reads the messages since the token and keeps the next token", async (): Promise<void> => {
    const requests = answers(() => Response.json(webChatRead([[emojiRun([":wave:"], WAVE_KEY)]], "token-1")));
    const chat = { videoId: "abcdefghijk", clientVersion: WEB_CHAT_VERSION, continuation: "token-0" };
    const read = await readYoutubeWebChat(chat, now);
    expect(read.chat).toEqual({ ...chat, continuation: "token-1" });
    expect(Object.keys(read.emojis)).toEqual([":wave:"]);
    expect(requests[0].method).toBe("POST");
    expect(requests[0].url).toBe("https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?prettyPrint=false");
    expect(await requests[0].json()).toEqual({
      context: { client: { clientName: "WEB", clientVersion: WEB_CHAT_VERSION, hl: "en", gl: "US" } },
      continuation: "token-0",
    });
  });

  it("refuses a bad video ID, a refused request, a page without a chat and an answer without a token", async (): Promise<void> => {
    const chat = { videoId: "abcdefghijk", clientVersion: WEB_CHAT_VERSION, continuation: "token-0" };
    await expect(openYoutubeWebChat("../watch", now)).rejects.toThrow("video_id");
    answers(() => new Response("blocked", { status: 429 }));
    await expect(openYoutubeWebChat("abcdefghijk", now)).rejects.toThrow("status_429");
    answers(() => new Response("<html>Sign in to confirm you're not a bot</html>"));
    await expect(openYoutubeWebChat("abcdefghijk", now)).rejects.toThrow("page_shape");
    const disabled = webChatPage([]).replace(/"continuations":\[[^\]]*\]/, '"continuations":[]');
    answers(() => new Response(disabled));
    await expect(openYoutubeWebChat("abcdefghijk", now)).rejects.toThrow("no_chat");
    answers(() => Response.json({ responseContext: {} }));
    await expect(readYoutubeWebChat(chat, now)).rejects.toThrow("no_continuation");
  });

  it("takes pictures only from ggpht keys, rebuilt at 48 pixels", (): void => {
    const other = emojiRun([":x:"], HELLO_KEY) as { emoji: { image: { thumbnails: { url: string }[] } } };
    other.emoji.image.thumbnails = [{ url: `https://evil.example/${HELLO_KEY}=w24-h24` }];
    const query = emojiRun([":y:"], HELLO_KEY) as typeof other;
    query.emoji.image.thumbnails = [{ url: `https://yt3.ggpht.com/${HELLO_KEY}=w24?x=<script>` }];
    const yt4 = emojiRun([":z:"], WAVE_KEY) as typeof other;
    yt4.emoji.image.thumbnails = [{ url: `https://yt4.ggpht.com/${WAVE_KEY}=s24-c-k-nd` }];
    expect(Object.keys(chatEmojis([other, query, { nested: [yt4] }], now))).toEqual([":z:"]);
    expect(chatEmojis([yt4], now)[":z:"].url).toBe(`https://yt4.ggpht.com/${WAVE_KEY}=w48-h48-c-k-nd`);
  });

  it("writes only a change, drops unused codes even without one, and keeps the most recently used ones", (): void => {
    const emoji = (seenAt: number, url = "https://yt3.ggpht.com/a=w48-h48-c-k-nd"): YoutubeEmoji => ({ id: "e", url, seenAt });
    const known: YoutubeEmojis = { ":a:": emoji(now - 1000), ":old:": emoji(now - YOUTUBE_EMOJI_TTL_MS) };
    const fresh: YoutubeEmojis = { ":a:": emoji(now - 1000) };
    expect(mergeEmojis(fresh, { ":a:": emoji(now) }, now)).toBe(fresh);
    // An expired code goes even when the read brings nothing new.
    expect(Object.keys(mergeEmojis(known, {}, now))).toEqual([":a:"]);
    const merged = mergeEmojis(known, { ":b:": emoji(now) }, now);
    expect(Object.keys(merged).sort()).toEqual([":a:", ":b:"]);
    const many: Record<string, YoutubeEmoji> = Object.fromEntries(
      Array.from({ length: MAX_YOUTUBE_EMOJIS + 5 }, (_: unknown, index: number) => [`:e${index}:`, emoji(now - index)]),
    );
    const capped = mergeEmojis({}, many, now);
    expect(Object.keys(capped)).toHaveLength(MAX_YOUTUBE_EMOJIS);
    expect(capped[`:e${MAX_YOUTUBE_EMOJIS}:`]).toBeUndefined();
  });
});

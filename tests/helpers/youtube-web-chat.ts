/** Stand-ins for the YouTube web chat (app/server/youtube-web-chat.server.ts), in the shape of live answers. */

export const WEB_CHAT_VERSION = "2.20261217.11.00";

/** An `emoji` run of a web chat message: YouTube emoji and member emoji have their picture on yt3.ggpht.com. */
export function emojiRun(
  shortcuts: string[],
  key: string,
  id = `UCowner0000000000000000/${key.slice(0, 12)}`,
): { emoji: unknown } {
  return {
    emoji: {
      emojiId: id,
      shortcuts,
      searchTerms: shortcuts.map((code: string): string => code.slice(1, -1)),
      image: {
        thumbnails: [
          { url: `https://yt3.ggpht.com/${key}=w24-h24-c-k-nd`, width: 24, height: 24 },
          { url: `https://yt3.ggpht.com/${key}=w48-h48-c-k-nd`, width: 48, height: 48 },
        ],
        accessibility: { accessibilityData: { label: shortcuts[0] } },
      },
      isCustomEmoji: true,
    },
  };
}

/** A Unicode emoji run: YouTube shows it with a Noto picture, which the parser leaves out. */
export const UNICODE_RUN = {
  emoji: {
    emojiId: "😊",
    shortcuts: [":blush:"],
    searchTerms: ["blush"],
    image: { thumbnails: [{ url: "https://fonts.gstatic.com/s/e/notoemoji/15.1/1f60a/72.png", width: 72, height: 72 }] },
  },
};

function actions(runs: unknown[][]): unknown[] {
  return runs.map((message: unknown[], index: number) => ({
    addChatItemAction: {
      item: { liveChatTextMessageRenderer: { id: `web-${index}`, message: { runs: message } } },
    },
  }));
}

/** The live_chat page of a video: the web client version and ytInitialData with the messages and the first token. */
export function webChatPage(runs: unknown[][], continuation = "token-0"): string {
  const data = {
    responseContext: {},
    contents: {
      liveChatRenderer: {
        continuations: [{ invalidationContinuationData: { timeoutMs: 10000, continuation } }],
        actions: actions(runs),
      },
    },
  };
  return [
    "<!DOCTYPE html><html><head><script>",
    `ytcfg.set({"INNERTUBE_CLIENT_VERSION":"${WEB_CHAT_VERSION}","INNERTUBE_CLIENT_NAME":"WEB"});`,
    `</script></head><body><script>window["ytInitialData"] = ${JSON.stringify(data)};</script></body></html>`,
  ].join("");
}

/** A get_live_chat answer: the messages since the token and the next token. */
export function webChatRead(runs: unknown[][], continuation: string): unknown {
  return {
    responseContext: {},
    continuationContents: {
      liveChatContinuation: {
        continuations: [{ invalidationContinuationData: { timeoutMs: 10000, continuation } }],
        actions: actions(runs),
      },
    },
  };
}

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { resultMessage } from "../app/components/channels/channel-panel";
import { ChannelsStep } from "../app/components/channels/channels-step";
import type { ChannelView } from "../app/lib/channel-health";
import { DEFAULT_CHAT_BOT, type ChatBotSettings, type ModerationState, type PostingState } from "../app/lib/chat-bot";

/** The chatbot panel below the channel cards (docs/chat-bot.md). */

function channel(
  platform: ChannelView["platform"],
  posting: PostingState,
  connected = true,
  moderation: ModerationState = "off",
): ChannelView {
  return {
    platform,
    available: true,
    connection: connected
      ? { displayName: "Host", status: "active", code: null, connectedAt: 1, lastEventAt: null, updatedAt: 1 }
      : null,
    support: true,
    posting,
    moderation,
  };
}

function panel(channels: ChannelView[], chatBot: ChatBotSettings | null = DEFAULT_CHAT_BOT): string {
  const Stub = createRoutesStub([
    {
      path: "/tools",
      Component: () =>
        createElement(ChannelsStep, {
          channels,
          providers: ["google"],
          signInProvider: "google",
          result: null,
          chatBot,
        }),
    },
  ]);
  const markup: string = renderToStaticMarkup(createElement(Stub, { initialEntries: ["/tools"] }));
  const at: number = markup.indexOf('<section class="ch-bot"');
  return at < 0 ? "" : markup.slice(at);
}

describe("the chatbot panel", (): void => {
  it("has a switch for each connected platform only, off by default", (): void => {
    const markup: string = panel([channel("twitch", "off"), channel("youtube", "off", false), channel("kick", "off")]);
    expect(markup).toMatch(
      /<section class="ch-bot" aria-labelledby="[^"]+" data-chat-bot="true"><h3 id="[^"]+">Chatbot<\/h3>/,
    );
    expect(markup.match(/data-chat-bot-platform="/g)).toHaveLength(2);
    expect(markup).toContain("Post in Twitch chat");
    expect(markup).toContain("Post in Kick chat");
    expect(markup).not.toContain("Post in YouTube chat");
    // Moderation in Live chat has its own switch for each connected platform.
    expect(markup).toContain("Moderate Twitch chat in Live");
    expect(markup).toContain("Moderate Kick chat in Live");
    expect(markup).not.toContain("Moderate YouTube chat in Live");
    // 2 for each of the 2 platforms, 4 filters, and 3 built-in commands.
    expect(markup.match(/<input type="checkbox" role="switch"[^>]*aria-checked="(true|false)"/g)).toHaveLength(11);
    // Each filter is off by default.
    for (const filter of ["words", "links", "repeats", "caps"])
      expect(markup).toMatch(
        new RegExp(`data-chat-bot-filter="${filter}"><label class="choice"><input[^>]*aria-checked="false"`),
      );
    expect(markup).not.toMatch(/data-chat-bot-platform="[a-z]+"><label class="choice"><input[^>]*checked=""/);
    expect(markup).toMatch(/data-chat-bot-platform="twitch"><label class="choice"><input[^>]*aria-checked="false"/);
  });

  it("asks one reconnect for moderation, for posting and moderation, and says when YouTube moderation stopped", (): void => {
    const on: ChatBotSettings = {
      ...DEFAULT_CHAT_BOT,
      platforms: { twitch: true, youtube: false, kick: false },
      moderation: { twitch: true, youtube: true, kick: true },
    };
    const markup: string = panel(
      [
        channel("twitch", "reconnect", true, "reconnect"),
        channel("youtube", "off", true, "paused"),
        channel("kick", "off", true, "reconnect"),
      ],
      on,
    );
    expect(markup).toContain("Reconnect Twitch one time to allow posting and moderation.");
    expect(markup).toContain("Reconnect Kick one time to allow moderation.");
    expect(markup).not.toContain("Reconnect Twitch one time to allow posting.");
    expect(markup.match(/Reconnect (Twitch|Kick)<\/button>/g)).toHaveLength(2);
    expect(markup).toContain("YouTube moderation stopped for today");
    expect(markup).toContain('aria-checked="true" checked=""/><span>Moderate Kick chat in Live');
  });

  it("asks for a reconnect, and says when YouTube posting stopped for the day", (): void => {
    const on: ChatBotSettings = { ...DEFAULT_CHAT_BOT, platforms: { twitch: true, youtube: true, kick: false } };
    const markup: string = panel(
      [channel("twitch", "reconnect"), channel("youtube", "paused"), channel("kick", "off")],
      on,
    );
    expect(markup).toContain("Reconnect Twitch one time to allow posting.");
    expect(markup).toMatch(/<button type="button" class="small-button">Reconnect Twitch<\/button>/);
    expect(markup).toContain("YouTube replies stopped for today");
    expect(markup.match(/Reconnect (YouTube|Kick)<\/button>/g)).toBeNull();
  });

  it("lists the three commands with a switch and a wait in seconds", (): void => {
    const settings: ChatBotSettings = {
      ...DEFAULT_CHAT_BOT,
      builtins: { ...DEFAULT_CHAT_BOT.builtins, poll: { enabled: false, cooldownSec: 90 } },
    };
    const markup: string = panel([channel("twitch", "off")], settings);
    for (const command of ["topic", "poll", "schedule"]) {
      expect(markup).toContain(`data-chat-bot-command="${command}"`);
      expect(markup).toContain(`aria-label="Seconds before !${command} answers again"`);
    }
    expect(markup).toMatch(/min="5" max="600" step="1" aria-label="Seconds before !poll answers again" value="90"\/>/);
    expect(markup).toContain("<code>!poll</code>");
    expect(markup).toMatch(/<details class="ch-more"><summary>How the chatbot works<\/summary>/);
  });

  it("says to connect a channel first, and the step shows no panel without settings", (): void => {
    expect(panel([channel("twitch", "off", false)])).toContain("Connect a channel to use the chatbot.");
    expect(panel([channel("twitch", "off")], null)).toBe("");
  });

  it("explains a callback that did not give the permission to post", (): void => {
    expect(resultMessage("kick", "chat_denied")).toBe(
      "The channel is connected for chat. Kick did not give the permission to post, so the chatbot posts nothing there. Reconnect to try again.",
    );
  });
});

import { describe, expect, it, vi } from "vitest";
import { CUSTOM_MAX, type ChatBotSettings } from "../app/lib/chat-bot";
import { tokenStatement } from "../app/server/channel-tokens.server";
import { POST_GAP_MS } from "../app/server/chat-bot-host";
import { READ_SCOPES, page, useChatBotHarness } from "./helpers/chat-bot";

vi.mock("cloudflare:workers", () => import("./helpers/room"));

/** The custom commands of the chatbot (docs/chat-bot.md): their changes through the API and their answers. */

const h = useChatBotHarness();
const { call, chat, state, deliver, posts, postText, addConnection, saveSettings } = h;

async function read(): Promise<ChatBotSettings> {
  return (await call("GET", "chat-bot", { user: "owner" })).json<ChatBotSettings>();
}

async function storedText(): Promise<string | null> {
  const row = await h.env.DB.prepare("SELECT settings FROM chat_bot_settings WHERE streamer_id=?")
    .bind(page)
    .first<{ settings: string }>();
  return row?.settings ?? null;
}

/** Posting on Twitch with a custom command `!hello`. */
async function hello(changes: { enabled?: boolean; cooldownSec?: number } = {}): Promise<void> {
  await addConnection("twitch", [...READ_SCOPES.twitch, "user:write:chat"]);
  const saved = await saveSettings({
    platforms: { twitch: true },
    custom: { a1: { name: "hello", reply: "Hi there, welcome in!", ...changes } },
  });
  expect(saved.status).toBe(200);
  await state().drain();
}

/** Delivers a Twitch message without waiting for the answers, which a held refresh keeps waiting. */
async function send(text: string): Promise<void> {
  const response = await h.ingest
    .get(h.ingest.idFromName(page))
    .fetch(`https://channel-ingest.internal/event?${new URLSearchParams({ streamerId: page, platform: "twitch" })}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deliveryId: crypto.randomUUID(), channelId: "111", events: [chat(text)] }),
    });
  expect(response.status).toBeLessThan(300);
}

/** The next token refresh waits until the returned function runs. The stored Twitch token is old. */
async function holdRefresh(): Promise<() => void> {
  await h.env.DB.batch([
    await tokenStatement(
      h.env,
      "conn-twitch",
      "twitch",
      { accessToken: "twitch-old-access", refreshToken: "twitch-stored-refresh", expiresAt: Date.now() - 1_000 },
      100,
    ),
  ]);
  let release = (): void => undefined;
  const held = new Promise<void>((resolve): void => {
    release = resolve;
  });
  h.fake.duringRefresh = (): Promise<void> => held;
  return release;
}

describe("PATCH /api/chat-bot with custom commands and timers", (): void => {
  it("adds, changes and deletes one item under its id", async (): Promise<void> => {
    expect((await saveSettings({ custom: { a1: { name: "hello", reply: "Hi" } } })).status).toBe(200);
    expect((await read()).custom).toEqual({ a1: { name: "hello", reply: "Hi", enabled: true, cooldownSec: 30 } });
    expect((await saveSettings({ custom: { a1: { reply: "Hello again", cooldownSec: 45 } } })).status).toBe(200);
    expect((await read()).custom.a1).toEqual({ name: "hello", reply: "Hello again", enabled: true, cooldownSec: 45 });
    expect((await saveSettings({ timers: { t1: { message: "Follow the page", intervalMin: 10 } } })).status).toBe(200);
    expect((await saveSettings({ custom: { a1: null }, timersOnYoutube: true })).status).toBe(200);
    const settings: ChatBotSettings = await read();
    expect(settings.custom).toEqual({});
    expect(Object.keys(settings.timers)).toEqual(["t1"]);
    const { startedAt, ...timer } = settings.timers.t1;
    expect(timer).toEqual({ message: "Follow the page", intervalMin: 10, enabled: true });
    // The server sets when a timer started. A patch cannot set it.
    expect(startedAt).toBeGreaterThan(0);
    expect(
      (await call("PATCH", "chat-bot", { user: "owner", body: { timers: { t1: { startedAt: 1 } } } })).status,
    ).toBe(400);
    expect(settings.timersOnYoutube).toBe(true);
  });

  it("keeps the changes of two tabs that change different items, also at the same time", async (): Promise<void> => {
    expect((await saveSettings({ custom: { a1: { name: "hello", reply: "Hi" } } })).status).toBe(200);
    // Each tab still shows only !hello. One adds !rules, the other changes the reply of !hello.
    const [first, second] = await Promise.all([
      saveSettings({ custom: { b2: { name: "rules", reply: "Be kind" } } }),
      saveSettings({ custom: { a1: { reply: "Welcome" } } }),
    ]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect((await read()).custom).toEqual({
      a1: { name: "hello", reply: "Welcome", enabled: true, cooldownSec: 30 },
      b2: { name: "rules", reply: "Be kind", enabled: true, cooldownSec: 30 },
    });
  });

  it("refuses a change that breaks a rule after the merge, and changes nothing", async (): Promise<void> => {
    const items = Object.fromEntries(
      Array.from({ length: CUSTOM_MAX }, (_, index: number) => [`c${index}`, { name: `cmd${index}`, reply: "Hi" }]),
    );
    expect((await saveSettings({ custom: items })).status).toBe(200);
    const before: string | null = await storedText();
    const refused = [
      // A 21st command.
      { custom: { z1: { name: "more", reply: "Hi" } } },
      // A name that another command has, a built-in command, a playground command.
      { custom: { c1: { name: "cmd0" } } },
      { custom: { c1: { name: "topic" } } },
      { custom: { c1: { name: "build" } } },
      // A new item without its name.
      { custom: { z2: { reply: "Hi" } } },
      // A reply that could run a command.
      { custom: { c1: { reply: "!ban someone" } } },
    ];
    for (const body of refused) {
      const response = await call("PATCH", "chat-bot", { user: "owner", body });
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(await storedText()).toBe(before);
  });
});

describe("the answers of custom commands", (): void => {
  it("answers a custom command with its reply, in reply to the message", async (): Promise<void> => {
    await hello();
    await deliver([chat("!Hello everyone", { id: "m1" })]);
    expect(posts()).toHaveLength(1);
    expect(postText(0)).toBe("Hi there, welcome in!");
    expect(posts()[0].body).toMatchObject({ reply_parent_message_id: "m1" });
  });

  it("never answers a disabled command, a message that is not live, or a name it does not have", async (): Promise<void> => {
    await hello({ enabled: false });
    await deliver([chat("!hello")]);
    expect(posts()).toHaveLength(0);
    expect((await saveSettings({ custom: { a1: { enabled: true } } })).status).toBe(200);
    await state().drain();
    await deliver([chat("!hello", { live: false }), chat("!helo")]);
    expect(posts()).toHaveLength(0);
  });

  it("waits its cooldown, and gives one viewer one answer a minute", async (): Promise<void> => {
    await hello({ cooldownSec: 5 });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      await deliver([chat("!hello", { user: "v1" })]);
      vi.advanceTimersByTime(POST_GAP_MS);
      await deliver([chat("!hello", { user: "v2" })]);
      expect(posts()).toHaveLength(1);
      vi.advanceTimersByTime(5_000);
      await deliver([chat("!hello", { user: "v1" })]);
      expect(posts()).toHaveLength(1);
      await deliver([chat("!hello", { user: "v2" })]);
      expect(posts()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends no answer whose reply or name the owner changed while it waited", async (): Promise<void> => {
    await hello();
    let release: () => void = await holdRefresh();
    await send("!hello");
    expect((await saveSettings({ custom: { a1: { reply: "A new reply" } } })).status).toBe(200);
    release();
    await state().drain();
    expect(posts()).toHaveLength(0);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    try {
      release = await holdRefresh();
      await send("!hello");
      expect((await saveSettings({ custom: { a1: { name: "welcome" } } })).status).toBe(200);
      release();
      await state().drain();
    } finally {
      vi.useRealTimers();
    }
    expect(posts()).toHaveLength(0);
  });
});

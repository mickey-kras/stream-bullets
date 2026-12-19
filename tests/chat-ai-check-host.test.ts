import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityChat, ActivityPlatform } from "../app/lib/activity";
import { MODERATION_SCOPES } from "../app/lib/chat-bot";
import { AI_CHECKS_PER_WINDOW, STREAM_FALLBACK_MS } from "../app/lib/chat-ai-check";
import { cleanExpiredData } from "../app/server/cleanup.server";
import { ChatBotHost, moderationReady, type ChatBotDeps, type Config } from "../app/server/chat-bot-host";
import { ChatAiHost, type AiHostLink } from "../app/server/chat-ai-host";
import { releaseViolation } from "../app/server/chat-ai-check.server";
import { chatBotSettingsSchema } from "../app/lib/chat-bot";
import type { ModerationResult } from "../app/lib/chat-moderation";
import type { AppEnv } from "../app/env";
import type { StoredTokens } from "../app/server/channel-tokens.server";
import type { ProviderCall } from "./helpers/channels";
import { READ_SCOPES, day, page, useChatBotHarness, type SettingsInput } from "./helpers/chat-bot";

vi.mock("cloudflare:workers", () => import("./helpers/room"));

/** The AI check in the ingest object (docs/chat-bot.md#ai-check): flags, the ladder, the never-ban rule. */

const h = useChatBotHarness();
const { addConnection, saveSettings, state } = h;

/** The fake model: it answers each text with the answer that `verdicts` names, else `safe`. */
let verdicts: Map<string, unknown>;
let run: ReturnType<typeof vi.fn>;

beforeEach(async (): Promise<void> => {
  verdicts = new Map();
  run = vi.fn((_model: string, input: { messages: { content: string }[] }): Promise<unknown> => {
    const answer: unknown = verdicts.get(input.messages[0].content) ?? "safe";
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve({ response: answer });
  });
  h.env.AI = { run } as unknown as Ai;
  await h.env.DB.batch([
    h.env.DB.prepare("DELETE FROM moderation_actions"),
    h.env.DB.prepare("DELETE FROM chat_violations"),
  ]);
});

let next = 0;
function message(text: string, platform: ActivityPlatform = "twitch", more: Partial<ActivityChat> = {}): ActivityChat {
  next += 1;
  const id = `9d9d7a10-0000-4000-8000-${String(next).padStart(12, "0")}`;
  return { ...h.chat(text, { id, user: "222", platform }), ...more };
}

function calls(): ProviderCall[] {
  return h.fake.calls.filter(
    (item: ProviderCall): boolean =>
      /helix\/moderation|public\/v1\/chat\/|public\/v1\/moderation|liveChat\/bans/.test(item.url.pathname) ||
      (item.method === "DELETE" && item.url.pathname.endsWith("liveChat/messages")),
  );
}

async function checking(platform: ActivityPlatform, settings: SettingsInput, moderation = true): Promise<void> {
  await addConnection(platform, [...READ_SCOPES[platform], ...MODERATION_SCOPES[platform]]);
  expect((await saveSettings({ moderation: { [platform]: moderation }, ...settings })).status).toBe(200);
  await state().drain();
  // The first message loads the copy of the settings.
  await h.deliver([message("warm up", platform)], platform);
  run.mockClear();
}

async function violations(): Promise<{ category: string | null; decision: string; duration_sec: number | null }[]> {
  const { results } = await h.env.DB.prepare(
    "SELECT category, decision, duration_sec FROM chat_violations WHERE streamer_id=? ORDER BY created_at, rowid",
  )
    .bind(page)
    .all<{ category: string | null; decision: string; duration_sec: number | null }>();
  return results;
}

function timeouts(): number[] {
  return calls()
    .filter((item: ProviderCall): boolean => item.method === "POST")
    .map((item: ProviderCall): number => (JSON.parse(item.body) as { data: { duration: number } }).data.duration);
}

describe("the AI check", (): void => {
  it("flags a message, keeps it in a record without its text, and does nothing on the platform in the mode hide", async (): Promise<void> => {
    await checking("twitch", { aiCheck: { enabled: true } });
    verdicts.set("you are vile", "unsafe\nS10");
    await h.deliver([message("you are vile"), message("hello there")]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(await violations()).toEqual([{ category: "harassment", decision: "hidden", duration_sec: null }]);
    const stored = await h.env.DB.prepare("SELECT * FROM chat_violations").first<Record<string, unknown>>();
    expect(JSON.stringify(stored)).not.toContain("vile");
    expect(calls()).toEqual([]);
  });

  it("is off by default and costs nothing", async (): Promise<void> => {
    await checking("twitch", {});
    await h.deliver([message("you are vile")]);
    expect(run).not.toHaveBeenCalled();
  });

  it("leaves the streamer, the moderators and the other exempt badges", async (): Promise<void> => {
    await checking("twitch", { aiCheck: { enabled: true } });
    await h.deliver([
      message("hello host", "twitch", { user: { id: "111", displayName: "Host" } }),
      message("hello mod", "twitch", { badges: [{ id: "moderator", label: "moderator" }] }),
      message("hello lead", "twitch", { badges: [{ id: "lead_moderator", label: "lead" }] }),
      message("hello owner", "twitch", { badges: [{ id: "broadcaster", label: "broadcaster" }] }),
    ]);
    expect(run).not.toHaveBeenCalled();
  });

  it("fails open when the model fails: no flag, no record, no action", async (): Promise<void> => {
    await checking("twitch", { aiCheck: { enabled: true, mode: "timeout" } });
    verdicts.set("you are vile", new Error("model down"));
    verdicts.set("strange answer", "I am not sure");
    const warn = vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    await h.deliver([message("you are vile"), message("strange answer")]);
    expect(await violations()).toEqual([]);
    expect(calls()).toEqual([]);
    expect(warn).toHaveBeenCalledWith("chat_ai_check_failed", { cause: "Error" });
    expect(warn).toHaveBeenCalledWith("chat_ai_check_failed", { cause: "answer" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("vile");
  });

  it(`checks at most ${AI_CHECKS_PER_WINDOW} messages of a page each minute`, async (): Promise<void> => {
    await checking("twitch", { aiCheck: { enabled: true } });
    await h.deliver(Array.from({ length: AI_CHECKS_PER_WINDOW + 5 }, (_, index) => message(`message ${index}`)));
    // The warm-up message took one check of the minute.
    expect(run).toHaveBeenCalledTimes(AI_CHECKS_PER_WINDOW - 1);
  });

  it("times out on the ladder within one stream: 30 minutes, 2 hours, then 24 hours, and deletes each message", async (): Promise<void> => {
    await checking("twitch", { aiCheck: { enabled: true, mode: "timeout" } });
    verdicts.set("you are vile", "unsafe\nS10");
    for (let index = 0; index < 4; index += 1) await h.deliver([message("you are vile")]);
    expect(timeouts()).toEqual([1_800, 7_200, 86_400, 86_400]);
    expect(calls().filter((item: ProviderCall): boolean => item.method === "DELETE")).toHaveLength(4);
    expect((await violations()).map((row) => row.duration_sec)).toEqual([1_800, 7_200, 86_400, 86_400]);
    const audit = await h.env.DB.prepare(
      "SELECT metadata FROM moderation_actions WHERE action='chat_timeout' ORDER BY created_at, rowid LIMIT 1",
    ).first<{ metadata: string }>();
    expect(JSON.parse(audit?.metadata ?? "{}")).toEqual({
      platform: "twitch",
      source: "ai",
      category: "harassment",
      level: 1,
      durationSec: 1_800,
    });
  });

  it("starts the ladder again for a new stream: older violations in the 90 days never set the length", async (): Promise<void> => {
    await checking("twitch", { aiCheck: { enabled: true, mode: "timeout" } });
    // Many violations of the same viewer in earlier streams, inside the 90 days of the naughty list.
    const old = Date.now() - STREAM_FALLBACK_MS - 60_000;
    for (const at of [old, old - day, old - 30 * day])
      await h.env.DB.prepare(
        `INSERT INTO chat_violations (id, streamer_id, platform, platform_user_id, display_name, category, decision, duration_sec, created_at)
          VALUES (?, ?, 'twitch', '222', 'Viewer', 'harassment', 'timeout', 86400, ?)`,
      )
        .bind(crypto.randomUUID(), page, at)
        .run();
    verdicts.set("you are vile", "unsafe\nS10");
    await h.deliver([message("you are vile")]);
    expect(timeouts()).toEqual([1_800]);
  });

  it("does not count a violation that the owner released", async (): Promise<void> => {
    await checking("twitch", { aiCheck: { enabled: true, mode: "timeout" } });
    verdicts.set("you are vile", "unsafe\nS10");
    const first = message("you are vile");
    await h.deliver([first]);
    const released = await h.call("POST", "chat-bot/release", {
      user: "owner",
      body: { platform: "twitch", messageId: first.messageId },
    });
    expect(released.status).toBe(200);
    await h.deliver([message("you are vile")]);
    expect(timeouts()).toEqual([1_800, 1_800]);
    expect((await violations()).map((row) => row.decision)).toEqual(["released", "timeout"]);
  });

  it("only hides on a platform where moderation is off", async (): Promise<void> => {
    await checking("kick", { aiCheck: { enabled: true, mode: "timeout" } }, false);
    verdicts.set("you are vile", "unsafe\nS10");
    await h.deliver([message("you are vile", "kick")], "kick");
    expect(calls()).toEqual([]);
    expect((await violations()).map((row) => row.decision)).toEqual(["hidden"]);
  });

  it("times out on Kick in minutes", async (): Promise<void> => {
    await checking("kick", { aiCheck: { enabled: true, mode: "timeout" } });
    verdicts.set("you are vile", "unsafe\nS10");
    await h.deliver([message("you are vile", "kick")], "kick");
    const ban = calls().find((item: ProviderCall): boolean => item.url.pathname.endsWith("/moderation/bans"));
    expect(JSON.parse(ban?.body ?? "{}")).toEqual({ broadcaster_user_id: 111, user_id: 222, duration: 30 });
  });
});

describe("a message that may need support (self-harm)", (): void => {
  it("keeps it off the overlay and in Live, and never deletes, times out, records or counts it", async (): Promise<void> => {
    await checking("twitch", { aiCheck: { enabled: true, mode: "timeout" } });
    verdicts.set("i want to hurt myself", "unsafe\nS11");
    // A sign of self-harm wins over a violation category in the same answer: the message is never punished.
    verdicts.set("i will hurt myself and you", "unsafe\nS1,S11");
    const care = message("i want to hurt myself");
    await h.deliver([care, message("i will hurt myself and you")]);
    expect(calls()).toEqual([]);
    expect(await violations()).toEqual([]);
    // The stored message has the care flag: "Show on overlay" releases it.
    const shown = await h.call("POST", "chat-bot/release", {
      user: "owner",
      body: { platform: "twitch", messageId: care.messageId },
    });
    expect(await shown.json()).toEqual({ result: "done" });
    // No step on the ladder: the first violation after it still gets 30 minutes.
    verdicts.set("you are vile", "unsafe\nS10");
    await h.deliver([message("you are vile")]);
    expect(timeouts()).toEqual([1_800]);
    expect(await violations()).toEqual([{ category: "harassment", decision: "timeout", duration_sec: 1_800 }]);
  });
});

describe("the characters game", (): void => {
  it("never reads its commands: no filter, no AI check, also when a viewer repeats them", async (): Promise<void> => {
    await checking("twitch", {
      aiCheck: { enabled: true, mode: "timeout" },
      filters: { repeats: { enabled: true, action: "timeout", durationSec: 600 }, caps: { enabled: true } },
    });
    const commands = [
      "!jump",
      "!jump",
      "!jump",
      "!jump",
      "!RIGHT 3",
      "!right 3",
      "!right 3",
      "!dig left 5",
      "!dig left 5",
    ];
    for (const text of commands) await h.deliver([message(text)]);
    await h.deliver([message("!JETPACK 20"), message("!JETPACK 20"), message("!JETPACK 20")]);
    expect(run).not.toHaveBeenCalled();
    expect(calls()).toEqual([]);
  });

  it("still reads a command with other words, and a repeated message that is not a command", async (): Promise<void> => {
    await checking("twitch", {
      aiCheck: { enabled: true },
      filters: { repeats: { enabled: true } },
    });
    verdicts.set("!dig you are vile", "unsafe\nS10");
    await h.deliver([message("!dig you are vile")]);
    expect(await violations()).toEqual([{ category: "harassment", decision: "hidden", duration_sec: null }]);
    for (let index = 0; index < 3; index += 1) await h.deliver([message("buy cheap followers")]);
    expect(calls().filter((item: ProviderCall): boolean => item.method === "DELETE")).toHaveLength(1);
  });
});

describe("an answer that comes late (review findings)", (): void => {
  const settings = (patch: Record<string, unknown>): Config["settings"] =>
    chatBotSettingsSchema.parse({ moderation: { twitch: true }, aiCheck: { enabled: true, ...patch } });
  const config = (value: Config["settings"]): Config => ({
    streamerId: page,
    settings: value,
    handle: "host_page",
    ownerId: null,
    scopes: { twitch: [...READ_SCOPES.twitch, ...MODERATION_SCOPES.twitch] },
    at: 0,
  });

  /** An AI check with the copies of the settings that each read gives, in order (the last one stays). */
  function aiHost(configs: Config[], moderate: AiHostLink["moderate"] = (): Promise<ModerationResult> => Promise.resolve("done")) {
    let reads = 0;
    const flagged = vi.fn();
    const host = new ChatAiHost({
      deps: { env: h.env, streamerId: () => page, flagged, streamStart: () => null } as unknown as ChatBotDeps,
      load: (): Promise<Config | null> => Promise.resolve(configs[Math.min(reads++, configs.length - 1)]),
      moderate,
      autoActionAllowed: (): boolean => true,
      dropped: (): void => undefined,
      track: (): void => undefined,
    });
    return { host, flagged };
  }

  it("uses the settings of the moment of the answer: a check or a category turned off flags nothing", async (): Promise<void> => {
    verdicts.set("you are vile", "unsafe\nS10");
    const off = aiHost([config(settings({})), config(settings({ enabled: false }))]);
    await off.host.check(message("you are vile"), Date.now());
    const noHate = aiHost([config(settings({})), config(settings({ categories: { harassment: false } }))]);
    await noHate.host.check(message("you are vile"), Date.now());
    expect(off.flagged).not.toHaveBeenCalled();
    expect(noHate.flagged).not.toHaveBeenCalled();
    expect(await violations()).toEqual([]);
  });

  it("stores the record before the flag, so a release during the automatic action wins", async (): Promise<void> => {
    verdicts.set("you are vile", "unsafe\nS10");
    const first = message("you are vile");
    const calls: string[] = [];
    const { host, flagged } = aiHost(
      [config(settings({ mode: "timeout" }))],
      async (moderation): Promise<ModerationResult> => {
        calls.push(moderation.action);
        // The owner clicks "Not a problem" while the delete is still on its way.
        if (moderation.action === "delete") await releaseViolation(h.env.DB, page, "twitch", first.messageId);
        return "done";
      },
    );
    const recorded: Promise<unknown>[] = [];
    flagged.mockImplementation((): void => {
      recorded.push(h.env.DB.prepare("SELECT count(*) AS n FROM chat_violations").first<{ n: number }>());
    });
    await host.check(first, Date.now());
    expect(await Promise.all(recorded)).toEqual([{ n: 1 }]);
    expect(calls).toEqual(["delete", "timeout"]);
    expect(await violations()).toEqual([{ category: "harassment", decision: "released", duration_sec: null }]);
    // The released violation does not count: the next one is the first step again.
    const lengths: number[] = [];
    const next = aiHost([config(settings({ mode: "timeout" }))], (moderation): Promise<ModerationResult> => {
      if (moderation.action === "timeout") lengths.push(moderation.durationSec);
      return Promise.resolve("done");
    });
    await next.host.check(message("you are vile"), Date.now());
    expect(lengths).toEqual([1_800]);
  });

  it("keeps the ladder in the order of the messages when two answers of one viewer come at once", async (): Promise<void> => {
    verdicts.set("you are vile", "unsafe\nS10");
    verdicts.set("you are awful", "unsafe\nS10");
    const lengths = new Map<string, number>();
    const { host } = aiHost([config(settings({ mode: "timeout" }))], (moderation): Promise<ModerationResult> => {
      if (moderation.action === "timeout" && moderation.messageId !== undefined)
        lengths.set(moderation.messageId, moderation.durationSec);
      return Promise.resolve("done");
    });
    const now = Date.now();
    const earlier = message("you are vile", "twitch", { receivedAt: now - 2_000 });
    const later = message("you are awful", "twitch", { receivedAt: now - 1_000 });
    // The answer for the later message comes first.
    await Promise.all([host.check(later, now), host.check(earlier, now)]);
    expect(lengths.get(earlier.messageId)).toBe(1_800);
    expect(lengths.get(later.messageId)).toBe(7_200);
  });

  it("records nothing for a message of a viewer banned while the model read it", async (): Promise<void> => {
    const { host, flagged } = aiHost([config(settings({ mode: "timeout" }))]);
    h.env.AI = {
      run: async (): Promise<unknown> => {
        await host.banned("twitch", "222", Date.now() + 1);
        return { response: "unsafe\nS10" };
      },
    } as unknown as Ai;
    await host.check(message("you are vile"), Date.now());
    expect(flagged).toHaveBeenCalledTimes(1);
    expect(await violations()).toEqual([]);
    const list = await h.call("GET", "chat-bot/naughty-list", { user: "owner" });
    expect((await list.json<{ chatters: unknown[] }>()).chatters).toEqual([]);
  });
});

describe("the never-ban rule", (): void => {
  it("never sends a permanent ban from the AI check, whatever the history of the viewer", async (): Promise<void> => {
    await checking("twitch", { aiCheck: { enabled: true, mode: "timeout" } });
    verdicts.set("you are vile", "unsafe\nS10");
    for (let index = 0; index < 6; index += 1) await h.deliver([message("you are vile")]);
    const bans = calls().filter((item: ProviderCall): boolean => item.method === "POST");
    expect(bans).toHaveLength(6);
    for (const item of bans)
      expect((JSON.parse(item.body) as { data: { duration?: number } }).data.duration).toBeGreaterThan(0);
  });

  it("refuses a ban of an automatic origin before any check or call", async (): Promise<void> => {
    const settings = await (await saveSettings({ moderation: { twitch: true } })).json<Config["settings"]>();
    const config: Config = { streamerId: page, settings, handle: "host_page", ownerId: "owner", scopes: {}, at: 0 };
    const ban = { platform: "twitch" as const, userId: "222", action: "ban" as const };
    expect(moderationReady(config, null, ban, "ai")).toBe("refused");
    expect(moderationReady(config, null, ban, "links")).toBe("refused");
    const host = new ChatBotHost({
      env: { DB: h.env.DB, APP_ORIGIN: "https://x.test" } as AppEnv,
      streamerId: (): string => page,
      connection: () => Promise.resolve(null),
      freshTokens: (): Promise<StoredTokens> => Promise.reject(new Error("unused")),
      setStatus: () => Promise.resolve(),
      liveChatId: () => Promise.resolve(null),
      waitUntil: (): void => undefined,
      storage: {} as DurableObjectStorage,
      schedule: () => Promise.resolve(),
      deleted: (): void => undefined,
      flagged: (): void => undefined,
      streamStart: (): null => null,
    });
    expect(await host.moderate(ban, "ai")).toBe("refused");
  });
});

describe("the naughty list", (): void => {
  it("lists a viewer with violations, drops the viewer after a ban of the owner, and keeps 90 days", async (): Promise<void> => {
    await checking("twitch", { aiCheck: { enabled: true } });
    verdicts.set("you are vile", "unsafe\nS10");
    verdicts.set("buy cheap coins", "unsafe\nS2");
    await h.deliver([message("you are vile"), message("buy cheap coins"), message("you are vile")]);
    const list = await h.call("GET", "chat-bot/naughty-list", { user: "owner" });
    expect(list.status).toBe(200);
    const { chatters } = await list.json<{ chatters: { userId: string; total: number; recommendBan: boolean }[] }>();
    expect(chatters).toEqual([
      expect.objectContaining({ userId: "222", total: 3, recommendBan: true, counts: { harassment: 2, spam: 1 } }),
    ]);
    expect(calls()).toEqual([]);
    const ban = await h.call("POST", "chat-bot/moderate", {
      user: "owner",
      body: { platform: "twitch", action: "ban", userId: "222" },
    });
    expect(ban.status).toBe(200);
    const after = await (await h.call("GET", "chat-bot/naughty-list", { user: "owner" })).json<{
      chatters: unknown[];
    }>();
    expect(after.chatters).toEqual([]);
  });

  it("drops a viewer that the platform banned, and the hourly cleanup deletes records older than 90 days", async (): Promise<void> => {
    await checking("twitch", { aiCheck: { enabled: true } });
    verdicts.set("you are vile", "unsafe\nS10");
    await h.deliver([message("you are vile")]);
    await h.env.DB.prepare(
      `INSERT INTO chat_violations (id, streamer_id, platform, platform_user_id, display_name, category, decision, created_at)
        VALUES (?, ?, 'twitch', '333', 'Old', 'spam', 'hidden', ?)`,
    )
      .bind(crypto.randomUUID(), page, Date.now() - 91 * day)
      .run();
    await cleanExpiredData(h.env, Date.now());
    expect(
      (
        await h.env.DB.prepare("SELECT count(*) AS n FROM chat_violations WHERE platform_user_id='333'").first<{
          n: number;
        }>()
      )?.n,
    ).toBe(0);
    const response = await h.ingest
      .get(h.ingest.idFromName(page))
      .fetch(`https://channel-ingest.internal/event?${new URLSearchParams({ streamerId: page, platform: "twitch" })}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deliveryId: crypto.randomUUID(),
          channelId: "111",
          events: [{ kind: "ban", platform: "twitch", userId: "222", until: null, receivedAt: Date.now() }],
        }),
      });
    expect(response.status).toBeLessThan(300);
    await state().drain();
    const list = await (await h.call("GET", "chat-bot/naughty-list", { user: "owner" })).json<{
      chatters: unknown[];
    }>();
    expect(list.chatters).toEqual([]);
  });
});

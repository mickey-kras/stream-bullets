import { describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../app/env";
import type { ActivityChat } from "../app/lib/activity";
import { ChatBotHost } from "../app/server/chat-bot-host";

vi.mock("cloudflare:workers", () => import("./helpers/room"));

/** A background task of the chatbot that fails (docs/chat-bot.md): it is logged, and the timers run again. */

function viewer(index: number): ActivityChat {
  return {
    kind: "chat",
    id: `kick:m${index}`,
    platform: "kick",
    channelId: "111",
    messageId: `m${index}`,
    user: { id: `viewer-${index}`, displayName: "Viewer" },
    text: "hello",
    fragments: [{ type: "text", text: "hello" }],
    badges: [],
    sentAt: null,
    receivedAt: Date.now(),
    live: true,
  };
}

describe("a failed background task of the chatbot", (): void => {
  it("is logged with a fixed code, rejects nothing, and the next message runs the timers again", async (): Promise<void> => {
    const warn = vi.spyOn(console, "warn").mockImplementation((): void => undefined);
    // Like D1 when the database does not answer: the query rejects.
    const failed = (): Promise<never> => Promise.reject(new Error("D1 is down for viewer-1"));
    const statement = { first: failed, all: failed, run: failed };
    const prepare = vi.fn(
      (): D1PreparedStatement => ({ ...statement, bind: () => statement }) as unknown as D1PreparedStatement,
    );
    const work: Promise<unknown>[] = [];
    const host = new ChatBotHost({
      env: { DB: { prepare } as unknown as D1Database } as AppEnv,
      streamerId: (): string => "60000000-0000-4000-8000-000000000001",
      connection: () => Promise.resolve(null),
      freshTokens: () => Promise.reject(new Error("unused")),
      setStatus: () => Promise.resolve(),
      liveChatId: () => Promise.resolve(null),
      waitUntil: (task: Promise<unknown>): void => {
        work.push(task);
      },
      storage: {
        get: () => Promise.resolve(undefined),
        put: () => Promise.resolve(),
      } as unknown as DurableObjectStorage,
      schedule: () => Promise.resolve(),
      deleted: (): void => undefined,
      flagged: (): void => undefined,
      streamStart: (): null => null,
    });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      host.receive(viewer(1));
      await Promise.all(work);
      host.receive(viewer(2));
      await Promise.all(work);
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      process.off("unhandledRejection", unhandled);
    }
    expect(unhandled).not.toHaveBeenCalled();
    // The failed run planned nothing, so the second message read the settings again.
    expect(prepare.mock.calls.length).toBeGreaterThanOrEqual(2);
    const logged: string = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("chat_bot_timers_failed");
    expect(logged).not.toMatch(/D1 is down|viewer-1/);
  });
});

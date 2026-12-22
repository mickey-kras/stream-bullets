import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const postJson = vi.fn<(url: string, body: unknown) => Promise<unknown>>();
vi.mock("../app/components/api", async (original) => ({
  ...(await original<typeof import("../app/components/api")>()),
  postJson: (url: string, body: unknown): Promise<unknown> => postJson(url, body),
}));

type Queue = typeof import("../app/components/translation-queue");
let queue: Queue;

beforeEach(async (): Promise<void> => {
  vi.useFakeTimers();
  vi.resetModules();
  postJson.mockReset();
  queue = await import("../app/components/translation-queue");
});

afterEach((): void => {
  vi.useRealTimers();
});

async function refused(status: number): Promise<never> {
  // The module cache is new for each test, so the error class must come from the same copy as in the queue.
  const api = await import("../app/components/api");
  throw new api.ApiError("Refused.", status, null);
}

describe("translation requests", (): void => {
  it("continues to ask while another request holds the item for a minute", async (): Promise<void> => {
    const ready: number = Date.now() + 60_000;
    postJson.mockImplementation(() => (Date.now() < ready ? refused(409) : Promise.resolve("Hello")));
    const result = queue.requestTranslation<string>("/api/entries/a/translation", {});
    await vi.advanceTimersByTimeAsync(64_000);
    await expect(result).resolves.toBe("Hello");
    expect(postJson).toHaveBeenCalledTimes(7);
  });

  it("does not hold a lane while an item waits for its next attempt", async (): Promise<void> => {
    postJson.mockImplementation((url) => (url === "/ready" ? Promise.resolve("Hello") : refused(409)));
    let stopped = false;
    const waiting = ["/a", "/b", "/c"].map((url) =>
      queue.requestTranslation(url, {}, () => stopped).catch(() => "stopped"),
    );
    await vi.advanceTimersByTimeAsync(0);
    await expect(queue.requestTranslation("/ready", {})).resolves.toBe("Hello");
    // An item that left the page sends no other attempt.
    stopped = true;
    await vi.advanceTimersByTimeAsync(4000);
    await expect(Promise.all(waiting)).resolves.toEqual(["stopped", "stopped", "stopped"]);
    expect(postJson).toHaveBeenCalledTimes(4);
  });

  it("stops the requests for five minutes after a 503, and asks again after that", async (): Promise<void> => {
    postJson.mockImplementationOnce(() => refused(503)).mockResolvedValue("Hello");
    await expect(queue.requestTranslation("/a", {})).rejects.toThrow("Refused.");
    expect(queue.translationOff()).toBe(true);
    await expect(queue.requestTranslation("/b", {})).rejects.toThrow("Translation is not available.");
    expect(postJson).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(queue.translationOff()).toBe(false);
    await expect(queue.requestTranslation("/b", {})).resolves.toBe("Hello");
  });
});

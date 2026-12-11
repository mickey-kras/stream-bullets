import { afterEach, describe, expect, it, vi } from "vitest";
import { enableBrowserPush } from "../app/components/browser-push";

afterEach((): void => {
  vi.unstubAllGlobals();
});

describe("browser push", (): void => {
  it("offers push again after a dismissed prompt, and reports a refusal", async (): Promise<void> => {
    const register = vi.fn();
    vi.stubGlobal("navigator", { serviceWorker: { register } });
    vi.stubGlobal("PushManager", class {});
    for (const [answer, state] of [
      ["default", "off"],
      ["denied", "denied"],
    ] as const) {
      vi.stubGlobal("Notification", {
        requestPermission: (): Promise<NotificationPermission> => Promise.resolve(answer),
      });
      expect(await enableBrowserPush("key")).toBe(state);
    }
    expect(register).not.toHaveBeenCalled();
  });
});

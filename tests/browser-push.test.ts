import { afterEach, describe, expect, it, vi } from "vitest";
import { browserPushState, enableBrowserPush } from "../app/components/browser-push";

vi.mock("../app/components/api", () => ({ postJson: vi.fn(() => Promise.resolve({})) }));

// Every byte value, so the decoding of the key covers the bytes above 127 too.
const KEY_BYTES: Uint8Array = Uint8Array.from({ length: 256 }, (_: unknown, index: number): number => index);
const KEY: string = btoa(String.fromCodePoint(...KEY_BYTES))
  .replaceAll("+", "-")
  .replaceAll("/", "_")
  .replace(/=+$/, "");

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

  it("subscribes with the bytes of the base64url key, and keeps a subscription of the same key", async (): Promise<void> => {
    const subscription = {
      options: { applicationServerKey: KEY_BYTES.slice().buffer },
      toJSON: () => ({ endpoint: "https://push.example/1", keys: { p256dh: "p", auth: "a" } }),
      unsubscribe: vi.fn(() => Promise.resolve(true)),
    };
    const subscribe = vi.fn(() => Promise.resolve(subscription));
    const registration = { pushManager: { subscribe, getSubscription: () => Promise.resolve(subscription) } };
    vi.stubGlobal("navigator", {
      serviceWorker: {
        register: () => Promise.resolve(registration),
        getRegistration: () => Promise.resolve(registration),
        ready: Promise.resolve(registration),
      },
    });
    vi.stubGlobal("PushManager", class {});
    vi.stubGlobal("Notification", {
      permission: "granted",
      requestPermission: (): Promise<NotificationPermission> => Promise.resolve("granted"),
    });
    expect(await enableBrowserPush(KEY)).toBe("on");
    expect(subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: KEY_BYTES });
    expect(await browserPushState(KEY)).toBe("on");
    expect(subscription.unsubscribe).not.toHaveBeenCalled();
  });
});

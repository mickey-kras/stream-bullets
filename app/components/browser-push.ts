import { postJson } from "./api";

// Browser push in this browser: the service worker (public/sw.js) and its subscription at the push service of the
// browser. The server keeps the subscription for the signed-in account (app/server/push.server.ts).

export type BrowserPushState = "unsupported" | "denied" | "off" | "on";

const WORKER = "/sw.js";

function supported(): boolean {
  return "serviceWorker" in navigator && "PushManager" in globalThis && "Notification" in globalThis;
}

function keyBytes(key: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(
    atob(key.replaceAll("-", "+").replaceAll("_", "/")),
    (char: string): number => char.codePointAt(0) ?? 0,
  );
}

// A browser that does not report the key of a subscription keeps it.
function sameKey(subscription: PushSubscription, key: string): boolean {
  const current: ArrayBuffer | null = subscription.options.applicationServerKey;
  const expected: Uint8Array = keyBytes(key);
  return (
    current === null ||
    (current.byteLength === expected.length &&
      new Uint8Array(current).every((byte: number, index: number): boolean => byte === expected[index]))
  );
}

async function current(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration(WORKER);
  return (await registration?.pushManager.getSubscription()) ?? null;
}

async function save(subscription: PushSubscription): Promise<void> {
  const { endpoint, keys } = subscription.toJSON();
  await postJson("/api/notifications", {
    action: "subscribe",
    subscription: { endpoint, keys: { p256dh: keys?.p256dh, auth: keys?.auth } },
  });
}

/** The state of push in this browser. A subscription is saved again for this account; one of an old key ends. */
export async function browserPushState(key: string): Promise<BrowserPushState> {
  if (!supported()) return "unsupported";
  if (Notification.permission === "denied") return "denied";
  const subscription = await current();
  if (!subscription) return "off";
  if (!sameKey(subscription, key)) {
    await subscription.unsubscribe();
    return "off";
  }
  await save(subscription);
  return "on";
}

export async function enableBrowserPush(key: string): Promise<BrowserPushState> {
  if (!supported()) return "unsupported";
  const permission = await Notification.requestPermission();
  // A dismissed prompt leaves the permission open: the account can ask again.
  if (permission !== "granted") return permission === "denied" ? "denied" : "off";
  const registration = await navigator.serviceWorker.register(WORKER);
  await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: keyBytes(key),
  });
  await save(subscription);
  return "on";
}

/** Ends push in this browser, also before sign-out: the next account of the browser does not get these messages. */
export async function disableBrowserPush(): Promise<void> {
  if (!supported()) return;
  const subscription = await current();
  if (!subscription) return;
  // The browser stops first. A server row that stays gets `410` from the push service at the next message and goes.
  await subscription.unsubscribe();
  await postJson("/api/notifications", { action: "unsubscribe", endpoint: subscription.endpoint });
}

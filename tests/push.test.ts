import * as webPush from "@block65/webcrypto-web-push";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { AppEnv } from "../app/env";
import { mutateEntry } from "../app/server/data.server";
import { listNotifications, saveNotificationPreferences } from "../app/server/discussion-notifications.server";
import { entryGroupStatements } from "../app/server/notification-groups.server";
import {
  isPushEndpoint,
  MAX_PUSH_SUBSCRIPTIONS,
  pushClosedPolls,
  pushComment,
  pushEntry,
  pushSubscriptionSchema,
  removePushSubscription,
  savePushSubscription,
  type PushSubscriptionInput,
} from "../app/server/push.server";
import type { NotificationSwitches } from "../app/types";
import { apiCaller } from "./helpers/api";
import { sendEmailDigests } from "../app/server/email-digest.server";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

// Each push that an action starts runs after it: the tests wait for these.
const pending: Promise<unknown>[] = [];
vi.mock("cloudflare:workers", () => ({ waitUntil: (work: Promise<unknown>): number => pending.push(work) }));
// The real encryption runs; the spy keeps each message.
vi.mock("@block65/webcrypto-web-push", async (original) => {
  const module = await original<typeof import("@block65/webcrypto-web-push")>();
  return { ...module, buildPushPayload: vi.fn(module.buildPushPayload) };
});

let database: TestDatabase;
let env: AppEnv;
let keyless: AppEnv;
let entryId: string;
let fetchSpy: MockInstance<typeof fetch>;
let status = 201;

const origin = "https://streambullets.test";
const secret = "test-only-secret-5a4b3c2d1e0f998877665544332211aa";
const { call } = apiCaller(
  (): AppEnv => ({
    ...env,
    BETTER_AUTH_SECRET: secret,
    REQUEST_LIMITER: { limit: (): Promise<{ success: boolean }> => Promise.resolve({ success: true }) },
  }),
  origin,
  secret,
);

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

async function vapidKeys(): Promise<{ publicKey: string; privateKey: string }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    publicKey: base64url(await crypto.subtle.exportKey("raw", pair.publicKey)),
    privateKey: jwk.d ?? "",
  };
}

// The subscription of a browser: the keys come from the browser, the endpoint from its push service.
async function browser(name: string, host = "fcm.googleapis.com"): Promise<PushSubscriptionInput> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  return {
    endpoint: `https://${host}/fcm/send/${name}`,
    keys: {
      p256dh: base64url(await crypto.subtle.exportKey("raw", pair.publicKey)),
      auth: base64url(crypto.getRandomValues(new Uint8Array(16))),
    },
  };
}

const off: NotificationSwitches = {
  replies: false,
  mentions: false,
  topics: false,
  polls: false,
  comments: false,
  pollClosed: false,
};
const on: NotificationSwitches = {
  replies: true,
  mentions: true,
  topics: true,
  polls: true,
  comments: true,
  pollClosed: true,
};

const noEmail = { email: off, emailDaily: false };

async function settle(): Promise<void> {
  await Promise.all(pending.splice(0));
}

function sentTo(): string[] {
  return fetchSpy.mock.calls.map(([url]): string => (url instanceof Request ? url.url : url.toString()));
}

function messages(): { title: string; body: string; url: string; tag: string }[] {
  return vi.mocked(webPush.buildPushPayload).mock.calls.map(([message]) => message.data as never);
}

async function post(
  author: string,
  text: string,
  parentId: string | null = null,
  mentions: { userId: string; start: number; end: number }[] = [],
): Promise<string> {
  const { id } = await mutateEntry(env, author, "page", { action: "comment", id: entryId, text, parentId, mentions });
  await settle();
  return id;
}

async function topic(author: string, title: string): Promise<string> {
  const { id } = await mutateEntry(env, author, "page", {
    action: "create",
    kind: "topic",
    title,
    body: "Body",
    category: "Gaming",
  });
  await settle();
  return id;
}

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
  keyless = { DB: database.db, APP_ORIGIN: origin } as AppEnv;
  const keys = await vapidKeys();
  env = { ...keyless, VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey };
});
afterAll(async (): Promise<void> => database.dispose());
beforeEach(async (): Promise<void> => {
  status = 201;
  fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((): Promise<Response> => Promise.resolve(new Response(null, { status })));
  vi.mocked(webPush.buildPushPayload).mockClear();
  entryId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare("DELETE FROM app_rate_limits"),
    ...["host", "fan", "other"].map(
      (id: string): D1PreparedStatement =>
        env.DB.prepare(
          "INSERT INTO user (id,name,email,email_verified,created_at,updated_at,locale) VALUES (?,?,?,1,1,1,?)",
        ).bind(id, id, `${id}@example.test`, id === "fan" ? "de" : null),
    ),
    env.DB.prepare(`INSERT INTO session (id,token,user_id,expires_at,created_at,updated_at)
      SELECT 's-'||value,value||'-session-token',value,?1,?2,?2 FROM json_each('["host","fan"]')`).bind(
      Date.now() + 86_400_000,
      Date.now(),
    ),
    env.DB.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host','Host')"),
    env.DB.prepare(
      "INSERT INTO entries (id,streamer_id,author_id,kind,title,created_at) VALUES (?,'page','host','topic','Topic',1)",
    ).bind(entryId),
  ]);
});
afterEach((): void => {
  fetchSpy.mockRestore();
});

describe("push subscriptions", (): void => {
  it("accepts only the https push services of current browsers", (): void => {
    for (const url of [
      "https://fcm.googleapis.com/fcm/send/a",
      "https://updates.push.services.mozilla.com/wpush/v2/a",
      "https://web.push.apple.com/a",
      "https://wns2-par02p.notify.windows.com/w/?token=a",
    ])
      expect(isPushEndpoint(url), url).toBe(true);
    for (const url of [
      "http://fcm.googleapis.com/fcm/send/a",
      "https://fcm.googleapis.com:8443/fcm/send/a",
      "https://user:pass@fcm.googleapis.com/fcm/send/a",
      "https://fcm.googleapis.com.example.test/a",
      "https://evilpush.apple.com/a",
      "https://notify.windows.com.example.test/a",
      "https://127.0.0.1/a",
      "not a url",
    ])
      expect(isPushEndpoint(url), url).toBe(false);
  });

  it("checks the shape of a subscription", async (): Promise<void> => {
    const valid = await browser("shape");
    expect(pushSubscriptionSchema.safeParse(valid).success).toBe(true);
    expect(pushSubscriptionSchema.safeParse({ ...valid, expirationTime: null }).success).toBe(false);
    expect(pushSubscriptionSchema.safeParse({ ...valid, endpoint: "https://example.test/a" }).success).toBe(false);
    expect(pushSubscriptionSchema.safeParse({ ...valid, keys: { ...valid.keys, auth: "short" } }).success).toBe(false);
    expect(
      pushSubscriptionSchema.safeParse({ ...valid, keys: { ...valid.keys, p256dh: "+".repeat(87) } }).success,
    ).toBe(false);
  });

  it("refuses a subscription without push keys or with a key off the curve", async (): Promise<void> => {
    const valid = await browser("refused");
    await expect(savePushSubscription(keyless, "host", valid)).rejects.toMatchObject({ status: 503 });
    await expect(
      savePushSubscription(env, "host", { ...valid, keys: { ...valid.keys, p256dh: `B${"A".repeat(86)}` } }),
    ).rejects.toMatchObject({ status: 400 });
    expect(await env.DB.prepare("SELECT count(*) AS n FROM push_subscriptions").first<number>("n")).toBe(0);
  });

  it("gives a browser to the account that turned push on last, and keeps the newest browsers", async (): Promise<void> => {
    const shared = await browser("shared");
    await savePushSubscription(env, "host", shared);
    await savePushSubscription(env, "fan", shared);
    expect(
      await env.DB.prepare("SELECT user_id FROM push_subscriptions")
        .all()
        .then((value) => value.results),
    ).toEqual([{ user_id: "fan" }]);
    const endpoints: string[] = [];
    for (let index = 0; index < MAX_PUSH_SUBSCRIPTIONS + 1; index++) {
      const next = await browser(`host-${index}`);
      endpoints.push(next.endpoint);
      await savePushSubscription(env, "host", next);
    }
    const { results } = await env.DB.prepare("SELECT endpoint FROM push_subscriptions WHERE user_id='host'").all<{
      endpoint: string;
    }>();
    expect(results.map((row) => row.endpoint).sort()).toEqual(endpoints.slice(1).sort());
    // Another account cannot remove the browser of the host.
    await removePushSubscription(env, "fan", endpoints[1]);
    await removePushSubscription(env, "host", endpoints[2]);
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM push_subscriptions WHERE user_id='host'").first<number>("n"),
    ).toBe(MAX_PUSH_SUBSCRIPTIONS - 1);
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM push_subscriptions WHERE user_id='fan'").first<number>("n"),
    ).toBe(1);
  });

  it("offers the public key only while both keys are set", async (): Promise<void> => {
    expect((await listNotifications(env, "host")).pushKey).toBe(env.VAPID_PUBLIC_KEY);
    expect((await listNotifications(keyless, "host")).pushKey).toBeNull();
    expect((await listNotifications({ ...env, VAPID_PRIVATE_KEY: undefined }, "host")).pushKey).toBeNull();
  });
});

describe("push delivery", (): void => {
  async function subscribe(user: string): Promise<PushSubscriptionInput> {
    const subscription = await browser(user);
    await savePushSubscription(env, user, subscription);
    return subscription;
  }

  it("sends nothing to an account that did not turn push on for the kind", async (): Promise<void> => {
    await subscribe("host");
    await subscribe("other");
    await post("fan", "Comment");
    const root = await post("host", "Root");
    await post("fan", "Reply", root);
    await topic("fan", "New topic");
    expect(fetchSpy).not.toHaveBeenCalled();
    // The push switches stay off until the account turns them on.
    expect((await listNotifications(env, "host")).preferences.push).toEqual(off);
  });

  it("sends a reply and a mention only to their recipient, encrypted, in the language of the recipient", async (): Promise<void> => {
    const host = await subscribe("host");
    const fan = await subscribe("fan");
    await subscribe("other");
    await saveNotificationPreferences(env, "host", { ...on, ...noEmail, push: { ...off, replies: true } });
    await saveNotificationPreferences(env, "fan", { ...on, ...noEmail, push: { ...off, mentions: true } });
    await saveNotificationPreferences(env, "other", { ...on, ...noEmail, push: on });
    const root = await post("host", "Root");
    const reply = await post("fan", "Reply", root);
    expect(sentTo()).toEqual([host.endpoint]);
    expect(messages()).toEqual([
      {
        title: "fan replied to your comment",
        body: "Topic",
        url: `/@host?view=topics&entry=${entryId}&comment=${reply}`,
        tag: expect.stringMatching(/^[a-f0-9]{32}$/u) as string,
      },
    ]);
    const [, init] = fetchSpy.mock.calls[0];
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/u);
    expect(headers.get("content-encoding")).toBe("aes128gcm");
    expect(headers.get("ttl")).toBe("86400");
    expect(headers.get("topic")).toBe(messages()[0].tag);
    expect(init?.redirect).toBe("manual");
    // The ciphertext has a fixed size: it does not show the length of the message.
    expect((init?.body as Uint8Array).byteLength).toBe(4096);
    expect(new TextDecoder().decode(init?.body as Uint8Array)).not.toContain("replied");

    fetchSpy.mockClear();
    vi.mocked(webPush.buildPushPayload).mockClear();
    await post("host", "@fan hi", null, [{ userId: "fan", start: 0, end: 4 }]);
    expect(sentTo()).toEqual([fan.endpoint]);
    expect(messages()[0].title).toBe("host hat dich erwähnt");
  });

  it("sends the first event of a group, and no more until the group closes", async (): Promise<void> => {
    const host = await subscribe("host");
    await saveNotificationPreferences(env, "host", {
      ...on,
      ...noEmail,
      push: { ...off, topics: true, comments: true },
    });
    const first = await topic("fan", "First");
    await topic("other", "Second");
    const comment = await post("fan", "One");
    await post("other", "Two");
    expect(sentTo()).toEqual([host.endpoint, host.endpoint]);
    expect(messages()).toEqual([
      expect.objectContaining({
        title: "1 new topic on your page",
        body: "First",
        url: `/@host?view=topics&entry=${first}`,
      }),
      expect.objectContaining({
        title: "fan commented",
        body: "Topic",
        url: `/@host?view=topics&entry=${entryId}&comment=${comment}`,
      }),
    ]);
    // A poll has its own switch.
    const poll = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at) VALUES (?,'page','fan','binary','Poll','[\"Yes\",\"No\"]',2)",
      ).bind(poll),
      ...entryGroupStatements(env, poll),
    ]);
    await pushEntry(env, poll);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("sends one push for a group, for the event that opened it", async (): Promise<void> => {
    const host = await subscribe("host");
    await saveNotificationPreferences(env, "host", { ...on, ...noEmail, push: { ...off, topics: true } });
    const add = (id: string, author: string, title: string, at: number): D1PreparedStatement[] => [
      env.DB.prepare(
        "INSERT INTO entries (id,streamer_id,author_id,kind,title,created_at) VALUES (?,'page',?,'topic',?,?)",
      ).bind(id, author, title, at),
      ...entryGroupStatements(env, id),
    ];
    // Both events are in the group before either push reads it.
    const [first, second, late] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    await env.DB.batch([...add(first, "fan", "First", 3), ...add(second, "other", "Second", 2)]);
    await Promise.all([pushEntry(env, second), pushEntry(env, first)]);
    expect(sentTo()).toEqual([host.endpoint]);
    expect(messages()).toEqual([expect.objectContaining({ body: "First", url: `/@host?view=topics&entry=${first}` })]);
    // An event that was created earlier but stored later does not open the group again, nor does the next event
    // once the opener is deleted.
    await env.DB.batch(add(late, "fan", "Late", 1));
    await pushEntry(env, late);
    await env.DB.prepare("DELETE FROM entries WHERE id=?").bind(first).run();
    await Promise.all([pushEntry(env, second), pushEntry(env, late)]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("sends nothing for a comment that was removed before its push ran", async (): Promise<void> => {
    await subscribe("host");
    await saveNotificationPreferences(env, "host", { ...on, ...noEmail, push: on });
    const root = await post("host", "Root");
    // Without keys the actions start no push: each push below runs after the removal.
    const comments: string[] = [];
    for (const parentId of [root, null]) {
      const { id } = await mutateEntry(keyless, "fan", "page", {
        action: "comment",
        id: entryId,
        text: "Removed",
        parentId,
        mentions: [],
      });
      comments.push(id);
    }
    await settle();
    // A removed comment with replies stays as a placeholder, in its notification and its group.
    await env.DB.prepare("UPDATE entry_comments SET removed_at=1 WHERE id IN (?,?)")
      .bind(comments[0], comments[1])
      .run();
    for (const id of comments) await pushComment(env, id);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("forgets a browser that left its push service, and keeps one after another failure", async (): Promise<void> => {
    await subscribe("host");
    await saveNotificationPreferences(env, "host", { ...on, ...noEmail, push: on });
    const errors = vi.spyOn(console, "error").mockImplementation((): void => {});
    try {
      status = 500;
      const root = await post("host", "Root");
      await post("fan", "Reply", root);
      expect(errors).toHaveBeenCalledWith("push_failed", { status: 500, host: "fcm.googleapis.com" });
      fetchSpy.mockRejectedValueOnce(new Error("network"));
      await post("fan", "Reply 2", root);
      expect(errors).toHaveBeenCalledWith("push_failed", expect.anything());
      expect(await env.DB.prepare("SELECT count(*) AS n FROM push_subscriptions").first<number>("n")).toBe(1);
      status = 410;
      await post("fan", "Reply 3", root);
      expect(await env.DB.prepare("SELECT count(*) AS n FROM push_subscriptions").first<number>("n")).toBe(0);
      expect(JSON.stringify(errors.mock.calls)).not.toContain("/fcm/send/");
    } finally {
      errors.mockRestore();
    }
  });

  it("sends nothing and reads nothing without push keys", async (): Promise<void> => {
    await subscribe("host");
    await saveNotificationPreferences(env, "host", { ...on, ...noEmail, push: on });
    const root = await post("host", "Root");
    const { id } = await mutateEntry(keyless, "fan", "page", {
      action: "comment",
      id: entryId,
      text: "Reply",
      parentId: root,
      mentions: [],
    });
    await settle();
    await pushComment(keyless, id);
    await pushEntry(keyless, entryId);
    await pushClosedPolls(keyless, Date.now());
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("sends each closed poll once to an account with push of closed polls", async (): Promise<void> => {
    const host = await subscribe("host");
    await saveNotificationPreferences(env, "host", { ...on, ...noEmail, push: { ...off, pollClosed: true } });
    await saveNotificationPreferences(env, "fan", { ...on, ...noEmail, push: on });
    // The first read of the inbox records the time: polls that ended before it send nothing.
    await listNotifications(env, "host");
    await listNotifications(env, "fan");
    const now = Date.now() + 1000;
    const poll = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at,ends_at) VALUES (?,'page','host','binary','Best map','[\"Yes\",\"No\"]',1,?)",
    )
      .bind(poll, now - 10)
      .run();
    // The fan has no browser, so the run does not read the polls of the fan.
    await pushClosedPolls(env, now);
    await pushClosedPolls(env, now + 60_000);
    expect(sentTo()).toEqual([host.endpoint]);
    expect(messages()).toEqual([
      expect.objectContaining({
        title: "Your poll “Best map” closed",
        body: "@host",
        url: `/@host?view=polls&entry=${poll}`,
      }),
    ]);
    expect((await listNotifications(env, "host")).notifications.map((item) => item.kind)).toEqual(["poll_closed"]);
  });
  it("holds the email digest until the push of a closed poll is sent", async (): Promise<void> => {
    const host = await subscribe("host");
    await saveNotificationPreferences(env, "host", {
      ...on,
      push: { ...off, pollClosed: true },
      email: { ...off, pollClosed: true },
      emailDaily: true,
    });
    await listNotifications(env, "host");
    const now = Date.now() + 2 * 86_400_000;
    // The poll ends after the push job of the run looked for closed polls.
    await env.DB.prepare(
      "INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at,ends_at) VALUES (?,'page','host','binary','Best map','[\"Yes\",\"No\"]',1,?)",
    )
      .bind(crypto.randomUUID(), now + 5)
      .run();
    const send = vi.fn((): Promise<EmailSendResult> => Promise.resolve({ messageId: "test" }));
    const mail = { NOTIFY_FROM: "support@streambullets.com", NOTIFY_EMAIL: { send } as unknown as SendEmail };
    await pushClosedPolls(env, now);
    await sendEmailDigests({ ...env, ...mail }, now + 10);
    expect(send).not.toHaveBeenCalled();
    expect(sentTo()).toEqual([]);
    await pushClosedPolls(env, now + 3_600_000);
    await sendEmailDigests({ ...env, ...mail }, now + 3_600_000);
    expect(sentTo()).toEqual([host.endpoint]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not hold the email digest when the server sends no push", async (): Promise<void> => {
    await subscribe("host");
    await saveNotificationPreferences(env, "host", { ...on, push: on, email: on, emailDaily: true });
    await listNotifications(env, "host");
    const now = Date.now() + 2 * 86_400_000;
    await env.DB.prepare(
      "INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at,ends_at) VALUES (?,'page','host','binary','Poll','[\"Yes\",\"No\"]',1,?)",
    )
      .bind(crypto.randomUUID(), now - 5)
      .run();
    const send = vi.fn((): Promise<EmailSendResult> => Promise.resolve({ messageId: "test" }));
    const mail = { NOTIFY_FROM: "support@streambullets.com", NOTIFY_EMAIL: { send } as unknown as SendEmail };
    await sendEmailDigests({ ...keyless, ...mail }, now);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("sends no closed poll that the inbox added while the hourly run went through other accounts", async (): Promise<void> => {
    await subscribe("host");
    await saveNotificationPreferences(env, "host", { ...on, ...noEmail, push: { ...off, pollClosed: true } });
    await listNotifications(env, "host");
    const ended = Date.now() - 500;
    await env.DB.batch([
      env.DB.prepare("UPDATE notification_preferences SET polls_checked_at=? WHERE user_id='host'").bind(ended - 500),
      env.DB.prepare(
        "INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at,ends_at) VALUES (?,'page','host','binary','Poll','[\"Yes\",\"No\"]',1,?)",
      ).bind(crypto.randomUUID(), ended),
    ]);
    // The account opens its inbox after the run chose it and before the run adds its groups.
    const racing = {
      ...env,
      DB: {
        prepare: (query: string): D1PreparedStatement => env.DB.prepare(query),
        batch: async <T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> => {
          await listNotifications(env, "host");
          return env.DB.batch<T>(statements);
        },
      },
    } as AppEnv;
    await pushClosedPolls(racing, Date.now() + 1000);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await listNotifications(env, "host")).notifications.map((item) => item.kind)).toEqual(["poll_closed"]);
  });

  it("sends a closed poll on a suspended page only to the page owner", async (): Promise<void> => {
    const host = await subscribe("host");
    await subscribe("fan");
    for (const user of ["host", "fan"]) {
      await saveNotificationPreferences(env, user, { ...on, ...noEmail, push: { ...off, pollClosed: true } });
      await listNotifications(env, user);
    }
    const now = Date.now() + 1000;
    await env.DB.batch([
      ...["host", "fan"].map(
        (author: string): D1PreparedStatement =>
          env.DB.prepare(
            "INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at,ends_at) VALUES (?,'page',?,'binary','Poll','[\"Yes\",\"No\"]',1,?)",
          ).bind(crypto.randomUUID(), author, now - 10),
      ),
      env.DB.prepare("UPDATE streamers SET status='suspended' WHERE id='page'"),
    ]);
    await pushClosedPolls(env, now);
    expect(sentTo()).toEqual([host.endpoint]);
  });
});

describe("notification API", (): void => {
  it("saves the push switches and the browser of the signed-in account only", async (): Promise<void> => {
    const subscription = await browser("api");
    const post = (user: string | undefined, body: unknown): Promise<Response> =>
      call("POST", "notifications", { user, body });
    expect((await post(undefined, { action: "subscribe", subscription })).status).toBe(401);
    expect(
      (
        await post("host", {
          action: "subscribe",
          subscription: { ...subscription, endpoint: "https://example.test/a" },
        })
      ).status,
    ).toBe(400);
    expect((await post("host", { action: "subscribe", subscription })).status).toBe(200);
    expect((await post("fan", { action: "unsubscribe", endpoint: subscription.endpoint })).status).toBe(200);
    expect(await env.DB.prepare("SELECT user_id FROM push_subscriptions").first<string>("user_id")).toBe("host");
    expect((await post("host", { action: "unsubscribe", endpoint: subscription.endpoint })).status).toBe(200);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM push_subscriptions").first<number>("n")).toBe(0);
    // The preferences carry both sets of switches.
    expect((await post("host", { action: "preferences", ...on })).status).toBe(400);
    expect(
      (await post("host", { action: "preferences", ...on, ...noEmail, push: { ...off, polls: true } })).status,
    ).toBe(200);
    const snapshot = await call("GET", "notifications", { user: "host" }).then((response) =>
      response.json<{ preferences: unknown; pushKey: string }>(),
    );
    expect(snapshot).toMatchObject({
      preferences: { ...on, ...noEmail, push: { ...off, polls: true } },
      pushKey: env.VAPID_PUBLIC_KEY,
    });
    expect((await listNotifications(env, "fan")).preferences.push).toEqual(off);
  });
});

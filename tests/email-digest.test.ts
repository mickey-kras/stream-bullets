import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub, type ActionFunctionArgs, type LoaderFunctionArgs } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { AppEnv } from "../app/env";
import * as unsubscribe from "../app/routes/unsubscribe";
import {
  listNotifications,
  markAllNotifications,
  saveNotificationPreferences,
} from "../app/server/discussion-notifications.server";
import { mutateEntry } from "../app/server/data.server";
import { digestMessage } from "../app/server/digest-message.server";
import { DIGEST_ACCOUNTS, DIGESTS_PER_DAY, sendEmailDigests } from "../app/server/email-digest.server";
import type { NotificationItem, NotificationPreferences, NotificationSwitches } from "../app/types";
import { apiCaller } from "./helpers/api";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

vi.mock("cloudflare:workers", () => ({ waitUntil: (): void => {} }));

const DAY = 86_400_000;
const origin = "https://streambullets.test";
const secret = "test-only-secret-5a4b3c2d1e0f998877665544332211aa";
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

const address = { origin, to: "a@example.test", token: "t", daily: false };
const reply = {
  id: "n",
  kind: "reply",
  count: 1,
  title: "Map",
  actor: "fan",
  handle: "host",
  href: "/@host",
} as NotificationItem;

let database: TestDatabase;
let silent: AppEnv;
let env: AppEnv;
let entryId: string;
let sent: EmailMessageBuilder[] = [];
// The error code of the next sends, by address. `*`: each address.
let refuse: Record<string, string> = {};
let logged: MockInstance<typeof console.error>;
const { call, context } = apiCaller(() => env, origin, secret);

const prefs = (email: NotificationSwitches, emailDaily = false): NotificationPreferences => ({
  ...on,
  push: off,
  email,
  emailDaily,
});

async function comment(author: string, text: string, parentId: string | null = null): Promise<string> {
  return (await mutateEntry(env, author, "page", { action: "comment", id: entryId, text, parentId, mentions: [] })).id;
}

async function topic(author: string, title: string): Promise<string> {
  return (
    await mutateEntry(env, author, "page", { action: "create", kind: "topic", title, body: "Body", category: "Gaming" })
  ).id;
}

function stored(user = "host"): Promise<Record<string, unknown> | null> {
  return env.DB.prepare("SELECT * FROM notification_emails WHERE user_id=?").bind(user).first();
}

function recipients(): unknown[] {
  return sent.map((message) => message.to);
}

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
  silent = {
    DB: database.db,
    APP_ORIGIN: origin,
    BETTER_AUTH_SECRET: secret,
    REQUEST_LIMITER: { limit: (): Promise<{ success: boolean }> => Promise.resolve({ success: true }) },
  } as unknown as AppEnv;
  env = {
    ...silent,
    NOTIFY_FROM: "support@streambullets.com",
    NOTIFY_EMAIL: {
      send: (message: EmailMessageBuilder): Promise<EmailSendResult> => {
        const code = refuse["*"] ?? refuse[message.to as string];
        if (code) return Promise.reject(Object.assign(new Error(`No mail to ${message.to as string}`), { code }));
        sent.push(message);
        return Promise.resolve({ messageId: "test" });
      },
    } as unknown as SendEmail,
  };
});
afterAll(async (): Promise<void> => database.dispose());
beforeEach(async (): Promise<void> => {
  sent = [];
  refuse = {};
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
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
      VALUES ('s-host','host-session-token','host',?1,?2,?2)`).bind(Date.now() + DAY, Date.now()),
    env.DB.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host','Host')"),
    env.DB.prepare(
      "INSERT INTO entries (id,streamer_id,author_id,kind,title,created_at) VALUES (?,'page','host','topic','Best <map>',1)",
    ).bind(entryId),
  ]);
});
afterEach((): void => {
  logged.mockRestore();
});

describe("email preferences", (): void => {
  it("keeps email off and stores nothing until the account turns a kind on", async (): Promise<void> => {
    const snapshot = await listNotifications(env, "host");
    expect(snapshot.preferences).toMatchObject({ email: off, emailDaily: false });
    expect(snapshot.emailTo).toBe("host@example.test");
    await saveNotificationPreferences(env, "host", prefs(off));
    expect(await stored()).toBeNull();
    await saveNotificationPreferences(env, "host", prefs({ ...off, polls: true }, true));
    expect((await listNotifications(env, "host")).preferences).toEqual(prefs({ ...off, polls: true }, true));
    expect((await listNotifications(env, "fan")).preferences.email).toEqual(off);
  });

  it("offers email only with the binding and a verified, real address", async (): Promise<void> => {
    expect((await listNotifications(silent, "host")).emailTo).toBeNull();
    await env.DB.batch([
      env.DB.prepare("UPDATE user SET email_verified=0 WHERE id='host'"),
      env.DB.prepare("UPDATE user SET email='123@tiktok.invalid' WHERE id='fan'"),
    ]);
    expect((await listNotifications(env, "host")).emailTo).toBeNull();
    expect((await listNotifications(env, "fan")).emailTo).toBeNull();
  });

  it("saves the switches through the API and refuses a body without them", async (): Promise<void> => {
    const body = { action: "preferences", ...prefs({ ...off, replies: true }, true) };
    expect((await call("POST", "notifications", { user: "host", body })).status).toBe(200);
    expect(await stored()).toMatchObject({ replies: 1, mentions: 0, daily: 1 });
    expect((await call("POST", "notifications", { user: "host", body: { ...body, email: undefined } })).status).toBe(
      400,
    );
  });

  it("keeps the token and the covered time while email stays on, and starts again after it was off", async (): Promise<void> => {
    await saveNotificationPreferences(env, "host", prefs({ ...off, topics: true }));
    const first = await stored();
    await env.DB.prepare("UPDATE notification_emails SET covered_at=5").run();
    await saveNotificationPreferences(env, "host", prefs(on, true));
    expect(await stored()).toMatchObject({ token: first?.token, covered_at: 5, daily: 1 });
    await saveNotificationPreferences(env, "host", prefs(off));
    expect(await stored()).toMatchObject({ token: first?.token, covered_at: 5, topics: 0 });
    await saveNotificationPreferences(env, "host", prefs(on));
    expect((await stored())?.covered_at).toBeGreaterThan(5);
  });
});

describe("the digest", (): void => {
  it("sends one weekly email with the groups and single notifications since the last one", async (): Promise<void> => {
    await topic("fan", "Before email");
    await env.DB.batch([
      env.DB.prepare("UPDATE notification_groups SET first_at=1,last_at=1"),
      env.DB.prepare("UPDATE notification_group_entries SET created_at=1"),
    ]);
    await saveNotificationPreferences(env, "host", prefs(on));
    await env.DB.prepare("UPDATE notification_emails SET covered_at=covered_at-1000").run();
    const root = await comment("host", "Root");
    const reply = await comment("fan", "Reply", root);
    await comment("fan", "One");
    await comment("other", "Two");
    await topic("fan", "New");
    const now = Date.now();
    await sendEmailDigests(env, now + 6 * DAY);
    expect(sent).toEqual([]);
    await sendEmailDigests(env, now + 7 * DAY);
    expect(sent).toHaveLength(1);
    const [message] = sent;
    expect(message).toMatchObject({
      from: { email: "notifications@streambullets.com", name: "StreamBullets" },
      to: "host@example.test",
      replyTo: "support@streambullets.com",
      subject: "4 new notifications on StreamBullets",
    });
    expect(message.text).toContain("fan replied to your comment on “Best <map>”");
    expect(message.text).toContain(`${origin}/@host?view=topics&entry=${entryId}&comment=${reply}`);
    expect(message.text).toContain("2 new comments on “Best <map>”");
    // The open group also holds the topic from before the email.
    expect(message.text).toContain("1 new topic on your page");
    expect(message.html).toContain("“Best &lt;map&gt;”");
    expect(message.html).not.toContain("<map>");
    const stop = `${origin}/unsubscribe/${String((await stored())?.token)}`;
    expect(message.text).toContain(stop);
    expect(message.text).toContain(`${origin}/notifications?view=settings`);
    expect(message.headers).toEqual({
      "List-Unsubscribe": `<${stop}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    // The same events go out once.
    await sendEmailDigests(env, now + 7 * DAY + 3_600_000);
    await sendEmailDigests(env, now + 14 * DAY);
    expect(sent).toHaveLength(1);
  });

  it("comes each day after the account changes it to daily, in the language of the account", async (): Promise<void> => {
    await saveNotificationPreferences(env, "fan", prefs({ ...off, replies: true }));
    await comment("host", "Hi", await comment("fan", "Root"));
    const now = Date.now();
    await sendEmailDigests(env, now + DAY);
    expect(sent).toEqual([]);
    await saveNotificationPreferences(env, "fan", prefs({ ...off, replies: true }, true));
    await sendEmailDigests(env, now + DAY);
    expect(recipients()).toEqual(["fan@example.test"]);
    expect(sent[0].subject).toBe("1 neue Benachrichtigung auf StreamBullets");
    expect(sent[0].html).toContain('<html lang="de">');
  });

  it("sends only the selected kinds, only to the accounts that selected them", async (): Promise<void> => {
    await saveNotificationPreferences(env, "host", prefs({ ...off, comments: true }));
    await saveNotificationPreferences(env, "other", prefs(on));
    await topic("fan", "Secret topic");
    await comment("other", "For the host", await comment("fan", "For the group"));
    await sendEmailDigests(env, Date.now() + 8 * DAY);
    expect(recipients()).toEqual(["host@example.test"]);
    expect(sent[0].subject).toBe("2 new notifications on StreamBullets");
    expect(sent[0].text).not.toContain("new topic");
  });

  it("sends nothing after the account read its notifications, or for removed and hidden content", async (): Promise<void> => {
    await saveNotificationPreferences(env, "host", prefs(on));
    await comment("fan", "Read");
    await markAllNotifications(env, "host");
    const removed = await comment("fan", "Removed", await comment("host", "Root"));
    await env.DB.prepare("UPDATE entry_comments SET removed_at=1 WHERE id=?").bind(removed).run();
    await comment("other", "Blocked", await comment("host", "Root 2"));
    await env.DB.prepare(
      "INSERT INTO page_blocks (streamer_id,user_id,created_at,source,hidden) VALUES ('page','other',1,'page',1)",
    ).run();
    await sendEmailDigests(env, Date.now() + 8 * DAY);
    expect(sent).toEqual([]);
  });

  it("includes a poll that closed since the last digest", async (): Promise<void> => {
    await listNotifications(env, "host");
    await saveNotificationPreferences(env, "host", prefs({ ...off, pollClosed: true }));
    await env.DB.prepare(
      "INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at,ends_at) VALUES (?,'page','host','binary','Map','[\"Yes\",\"No\"]',1,?)",
    )
      .bind(crypto.randomUUID(), Date.now() + DAY)
      .run();
    await sendEmailDigests(env, Date.now() + 8 * DAY);
    expect(sent[0].text).toContain("Your poll “Map” closed");
  });

  it("sends nothing without the binding, to an unverified address, or to a placeholder address", async (): Promise<void> => {
    await saveNotificationPreferences(env, "host", prefs(on));
    await comment("fan", "Hi");
    await sendEmailDigests(silent, Date.now() + 8 * DAY);
    await env.DB.prepare("UPDATE user SET email_verified=0 WHERE id='host'").run();
    await sendEmailDigests(env, Date.now() + 8 * DAY);
    await env.DB.prepare("UPDATE user SET email_verified=1,email='1@instagram.invalid' WHERE id='host'").run();
    await sendEmailDigests(env, Date.now() + 8 * DAY);
    expect(sent).toEqual([]);
  });

  it("sends the same events once when two runs overlap", async (): Promise<void> => {
    await saveNotificationPreferences(env, "host", prefs(on));
    await comment("fan", "Hi");
    const now = Date.now() + 8 * DAY;
    await Promise.all([sendEmailDigests(env, now), sendEmailDigests(env, now)]);
    expect(sent).toHaveLength(1);
  });

  it("leaves events after the covered time to the next digest", async (): Promise<void> => {
    await saveNotificationPreferences(env, "host", prefs(on));
    await comment("fan", "In time");
    await topic("fan", "In time");
    await comment("fan", "In time", await comment("host", "Root"));
    const now = Date.now() + 8 * DAY;
    const late = [await comment("other", "Late"), await comment("other", "Late", await comment("host", "Root 2"))];
    await env.DB.batch([
      env.DB.prepare("UPDATE notification_group_comments SET created_at=? WHERE comment_id=?").bind(now + 5, late[0]),
      env.DB.prepare("UPDATE notification_groups SET last_at=? WHERE kind='comment'").bind(now + 5),
      env.DB.prepare("UPDATE notifications SET created_at=? WHERE comment_id=?").bind(now + 5, late[1]),
    ]);
    await sendEmailDigests(env, now);
    expect(sent[0].subject).toBe("3 new notifications on StreamBullets");
    await sendEmailDigests(env, now + 7 * DAY);
    expect(sent[1].subject).toBe("2 new notifications on StreamBullets");
    expect(sent[1].text).not.toContain("fan");
  });

  it("lists ten rows and counts the rest", (): void => {
    const message = digestMessage(
      address,
      Array.from({ length: 12 }, () => ({ ...reply, title: "A\nB" })),
    );
    expect(message.html?.match(/View reply\u00A0→/gu)).toHaveLength(10);
    expect(message.html).toContain("More notifications: 2");
    expect(message.text).toContain("More notifications: 2");
    expect(message.text).toContain("“A B”");
    expect(message.subject).toBe("12 new notifications on StreamBullets");
  });

  it("groups the rows, leaves out an empty group, and names how often it comes", (): void => {
    const topics = { ...reply, kind: "topic", count: 3, title: null, actor: null } as NotificationItem;
    const both = digestMessage(address, [topics, reply]).html ?? "";
    expect(both.indexOf("Your activity")).toBeLessThan(both.indexOf("Your page"));
    expect(both).toContain("4 new notifications");
    expect(both).toContain("<b>3 new topics on your page</b>");
    expect(both).toContain("We send it once a week");
    expect(both).toContain('href="mailto:support@streambullets.com"');
    expect(both).toContain(`${origin}/email/logo.png`);
    const page = digestMessage({ ...address, daily: true }, [topics, topics]).html ?? "";
    expect(page).not.toContain("Your activity");
    expect(page).toContain("Your daily summary");
    expect(page).toContain("We send it once a day");
  });

  it.each([
    [{ kind: "reply" }, "fan replied to your comment", "View reply"],
    [{ kind: "mention" }, "fan mentioned you", "View comment"],
    [{ kind: "topic", count: 3, title: null, actor: null }, "3 new topics on your page", "View topics"],
    [{ kind: "poll", count: 1, title: null, actor: null }, "1 new poll on your page", "View polls"],
    [{ kind: "comment", count: 12, actor: null }, "12 new comments", "View comments"],
    [{ kind: "poll_closed", actor: null }, "Your poll closed", "See results"],
  ])("makes one notification the headline: %o", (change, title, action): void => {
    const html = digestMessage(address, [{ ...reply, ...change } as NotificationItem]).html ?? "";
    expect(html).toMatch(new RegExp(`<h1[^>]*>${title}</h1>`, "u"));
    expect(html).toContain(`>${action}</a>`);
    expect(html).toContain("@host");
    expect(html).not.toContain("Your activity");
  });

  it("escapes names and titles", (): void => {
    const bad = { ...reply, actor: '<img src=x>\u0002"', title: "<script>&" };
    for (const items of [[bad], [bad, bad]]) {
      const html = digestMessage(address, items).html ?? "";
      expect(html).not.toMatch(/<script|<img src=x/u);
      expect(html).toContain("&lt;script&gt;&amp;");
      expect(html.match(/<b>/gu)?.length).toBe(html.match(/<\/b>/gu)?.length);
    }
  });
});

// All but one digest of the daily limit went out before `now`.
async function fillQuota(now: number): Promise<void> {
  await env.DB.batch(
    Array.from({ length: DIGESTS_PER_DAY - 1 }, (_, index) => [
      env.DB.prepare("INSERT INTO user (id,name,email,created_at,updated_at) VALUES (?1,?1,?1,1,1)").bind(`u${index}`),
      env.DB.prepare("INSERT INTO notification_emails (user_id,token,covered_at,sent_at) VALUES (?,?,?,?)").bind(
        `u${index}`,
        index.toString(16).padStart(64, "0"),
        now,
        now - 1000,
      ),
    ]).flat(),
  );
}

describe("limits and refusals", (): void => {
  it("keeps the events for the next run when Cloudflare refuses each email for now", async (): Promise<void> => {
    await saveNotificationPreferences(env, "host", prefs(on));
    await comment("fan", "Hi");
    const now = Date.now() + 8 * DAY;
    refuse = { "*": "E_DAILY_LIMIT_EXCEEDED" };
    await sendEmailDigests(env, now);
    expect(logged).toHaveBeenCalledWith("email_digest_refused", { code: "E_DAILY_LIMIT_EXCEEDED" });
    refuse = {};
    await sendEmailDigests(env, now + 3_600_000);
    expect(recipients()).toEqual(["host@example.test"]);
  });

  it("fails the job when the account cannot send at all, and keeps the events", async (): Promise<void> => {
    await saveNotificationPreferences(env, "host", prefs(on));
    await comment("fan", "Hi");
    const now = Date.now() + 8 * DAY;
    refuse = { "*": "E_ACCOUNT_SUSPENDED" };
    await expect(sendEmailDigests(env, now)).rejects.toThrow("Email digests failed.");
    refuse = {};
    await sendEmailDigests(env, now);
    expect(sent).toHaveLength(1);
  });

  it("turns email off for a suppressed address, sends the others, and logs no address", async (): Promise<void> => {
    await saveNotificationPreferences(env, "host", prefs(on));
    await saveNotificationPreferences(env, "fan", prefs(on));
    await comment("other", "Hi", await comment("fan", "Root"));
    refuse = { "host@example.test": "E_RECIPIENT_SUPPRESSED" };
    await sendEmailDigests(env, Date.now() + 8 * DAY);
    expect(recipients()).toEqual(["fan@example.test"]);
    expect((await listNotifications(env, "host")).preferences.email).toEqual(off);
    expect(JSON.stringify(logged.mock.calls)).not.toContain("example.test");
  });

  it("leaves a part of the daily quota free, and takes the longest overdue accounts first", async (): Promise<void> => {
    const now = Date.now() + 8 * DAY;
    await fillQuota(now);
    await saveNotificationPreferences(env, "host", prefs(on));
    await saveNotificationPreferences(env, "fan", prefs(on));
    await comment("other", "Hi", await comment("fan", "Root"));
    await env.DB.prepare("UPDATE notification_emails SET covered_at=covered_at-5000 WHERE user_id='fan'").run();
    await sendEmailDigests(env, now);
    expect(recipients()).toEqual(["fan@example.test"]);
    await sendEmailDigests(env, now + 3_600_000);
    expect(sent).toHaveLength(1);
    await sendEmailDigests(env, now + DAY + 1);
    expect(recipients()).toEqual(["fan@example.test", "host@example.test"]);
    expect(DIGEST_ACCOUNTS).toBeLessThan(DIGESTS_PER_DAY);
  });

  it("tries the same events again after a database error", async (): Promise<void> => {
    await saveNotificationPreferences(env, "host", prefs(on));
    await topic("fan", "Kept");
    const now = Date.now() + 8 * DAY;
    const busy = {
      prepare: (sql: string): D1PreparedStatement => env.DB.prepare(sql),
      batch: (): Promise<never> => Promise.reject(new Error("database busy")),
    } as unknown as D1Database;
    await expect(sendEmailDigests({ ...env, DB: busy }, now)).rejects.toThrow("Email digests failed.");
    expect(sent).toHaveLength(0);
    await sendEmailDigests(env, now + DAY / 24);
    expect(sent).toHaveLength(1);
  });

  it("sends a daily digest again only when the last one no longer counts in the limit", async (): Promise<void> => {
    await saveNotificationPreferences(env, "host", prefs(on, true));
    await topic("fan", "First");
    const now = Date.now() + 2 * DAY;
    await sendEmailDigests(env, now);
    expect(sent).toHaveLength(1);
    const second = await topic("fan", "Second");
    await env.DB.batch([
      env.DB.prepare("UPDATE entries SET created_at=? WHERE id=?").bind(now + 5, second),
      env.DB.prepare("UPDATE notification_group_entries SET created_at=? WHERE entry_id=?").bind(now + 5, second),
      env.DB.prepare("UPDATE notification_groups SET last_at=?").bind(now + 5),
    ]);
    // Inside the slack, but the first email still counts.
    await sendEmailDigests(env, now + DAY - 60_000);
    expect(sent).toHaveLength(1);
    await sendEmailDigests(env, now + DAY);
    expect(sent).toHaveLength(2);
  });

  it("shares the daily limit between runs at the same time", async (): Promise<void> => {
    const now = Date.now() + 8 * DAY;
    await fillQuota(now);
    await saveNotificationPreferences(env, "host", prefs(on));
    await saveNotificationPreferences(env, "fan", prefs(on));
    await comment("other", "Hi", await comment("fan", "Root"));
    await Promise.all([sendEmailDigests(env, now), sendEmailDigests(env, now)]);
    expect(sent).toHaveLength(1);
  });
});

describe("the stop link", (): void => {
  const Page = createRoutesStub([
    { path: "/unsubscribe/:token", Component: unsubscribe.default, HydrateFallback: () => null },
  ]);
  const args = (token: string, method = "GET"): LoaderFunctionArgs & ActionFunctionArgs => ({
    request: new Request(`${origin}/unsubscribe/${token}`, { method }),
    params: { token },
    context: context(),
    url: new URL(`${origin}/unsubscribe/${token}`),
    pattern: "/unsubscribe/:token",
  });

  it("changes nothing on GET, and turns each kind off on POST, for this account only", async (): Promise<void> => {
    await saveNotificationPreferences(env, "host", prefs(on));
    await saveNotificationPreferences(env, "fan", prefs(on));
    const token = String((await stored())?.token);
    expect(await unsubscribe.loader(args(token))).toEqual({ valid: true });
    expect((await listNotifications(env, "host")).preferences.email).toEqual(on);
    expect(await unsubscribe.action(args(token, "POST"))).toEqual({ stopped: true });
    expect(await unsubscribe.action(args(token, "POST"))).toEqual({ stopped: true });
    expect((await listNotifications(env, "host")).preferences).toEqual(prefs(off));
    expect((await listNotifications(env, "fan")).preferences.email).toEqual(on);
    await comment("fan", "Hi");
    await sendEmailDigests(env, Date.now() + 8 * DAY);
    expect(sent).toEqual([]);
  });

  it("refuses an unknown or malformed token", async (): Promise<void> => {
    for (const token of ["f".repeat(64), "x", "%", ""]) {
      expect(await unsubscribe.loader({ ...args("x"), params: { token } })).toEqual({ valid: false });
      expect(await unsubscribe.action({ ...args("x", "POST"), params: { token } })).toEqual({ stopped: false });
    }
  });

  it.each([
    [{ valid: true }, null, "Stop emails</button>"],
    [{ valid: false }, null, "This link is not valid."],
    [{ valid: true }, { stopped: true }, "Notification emails are off."],
  ])("shows the page for %j and %j", (loaderData, actionData, expected): void => {
    const markup = renderToStaticMarkup(
      createElement(Page, {
        initialEntries: ["/unsubscribe/t"],
        hydrationData: { loaderData: { "0": loaderData }, actionData: actionData ? { "0": actionData } : null },
      }),
    );
    expect(markup).toContain(expected);
    expect(/<form[^>]*method="post"/u.test(markup)).toBe(expected.startsWith("Stop"));
    expect(unsubscribe.meta()).toContainEqual({ name: "robots", content: "noindex" });
  });
});

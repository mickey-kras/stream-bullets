import { buildPushPayload, type VapidKeys } from "@block65/webcrypto-web-push";
import { z } from "zod";
import type { AppEnv } from "../env";
import { DEFAULT_LOCALE, isLocale, t, tn } from "../i18n";
import { withLocale } from "../i18n/server";
import { contactEmails } from "../legal";
import type { NotificationKind } from "../types";
import { mapLimit } from "./concurrency";
import { EXTERNAL_TIMEOUT_MS, HttpError, logError } from "./http.server";
import { closedPollStatements, endedPoll, view } from "./notification-groups.server";

// Browser push (RFC 8030): a copy of a new in-app notification goes to each browser that the account turned push on
// in. The message is encrypted for the browser (RFC 8291), so its push service cannot read it.

// Each account keeps its newest browsers.
export const MAX_PUSH_SUBSCRIPTIONS = 5;
// A browser that is offline longer than a day does not get the message.
const PUSH_TTL_S = 86_400;
// The closed polls of at most this many accounts in each hourly run. The rest wait for the next run.
const CLOSED_POLL_ACCOUNTS = 100;
// Accounts whose closed polls one run reads at once.
const CLOSED_POLL_CONCURRENCY = 4;

// The push services of current browsers: Chrome and others built on it, Firefox, Safari, and Edge. The server sends
// requests to no other host.
const PUSH_HOSTS: readonly RegExp[] = [
  /^fcm\.googleapis\.com$/u,
  /^updates\.push\.services\.mozilla\.com$/u,
  /^(?:[a-z0-9-]+\.)*push\.apple\.com$/u,
  /^(?:[a-z0-9-]+\.)*notify\.windows\.com$/u,
];

export function isPushEndpoint(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    PUSH_HOSTS.some((host: RegExp): boolean => host.test(url.hostname))
  );
}

const base64url = /^[A-Za-z0-9_-]+$/u;

export const pushSubscriptionSchema = z
  .object({
    endpoint: z.string().max(1024).refine(isPushEndpoint, "Unsupported push service."),
    // An uncompressed P-256 public key (65 bytes) and a 16-byte secret, in unpadded base64url.
    keys: z
      .object({ p256dh: z.string().length(87).regex(base64url), auth: z.string().length(22).regex(base64url) })
      .strict(),
  })
  .strict();

export type PushSubscriptionInput = z.infer<typeof pushSubscriptionSchema>;

/** The public key that browsers subscribe with, or null when the server sends no browser push. */
export function pushKey(env: AppEnv): string | null {
  return env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY ? env.VAPID_PUBLIC_KEY : null;
}

function fromBase64url(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(
    atob(value.replaceAll("-", "+").replaceAll("_", "/")),
    (char: string): number => char.codePointAt(0) ?? 0,
  );
}

export async function savePushSubscription(env: AppEnv, userId: string, input: PushSubscriptionInput): Promise<void> {
  if (!pushKey(env)) throw new HttpError(503, "Browser push is off.");
  // A key that is not a point of the curve would fail each message.
  await crypto.subtle
    .importKey("raw", fromBase64url(input.keys.p256dh), { name: "ECDH", namedCurve: "P-256" }, false, [])
    .catch((): never => {
      throw new HttpError(400, "Invalid push subscription key.");
    });
  // A browser has one account: the account that turns push on last.
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO push_subscriptions (id,user_id,endpoint,p256dh,auth,created_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,p256dh=excluded.p256dh,auth=excluded.auth,
        created_at=excluded.created_at`).bind(
      crypto.randomUUID(),
      userId,
      input.endpoint,
      input.keys.p256dh,
      input.keys.auth,
      Date.now(),
    ),
    env.DB.prepare(`DELETE FROM push_subscriptions WHERE user_id=?1 AND id NOT IN
      (SELECT id FROM push_subscriptions WHERE user_id=?1 ORDER BY created_at DESC,id DESC LIMIT ?2)`).bind(
      userId,
      MAX_PUSH_SUBSCRIPTIONS,
    ),
  ]);
}

export async function removePushSubscription(env: AppEnv, userId: string, endpoint: string): Promise<void> {
  await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint=? AND user_id=?").bind(endpoint, userId).run();
}

// One new notification for one account: a reply, a mention, or the first event of a group.
interface PushTarget {
  user_id: string;
  id: string;
  // Held posts (docs/moderation.md#ai-review) send no browser push: the owner sees them in the panel and in Streamer tools.
  kind: Exclude<NotificationKind, "held">;
  handle: string;
  entry_id: string;
  entry_kind: string;
  comment_id: string | null;
  title: string;
  actor: string;
  locale: string | null;
}

interface SubscriptionRow {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

interface PushMessage {
  title: string;
  body: string;
  // A path of this site.
  url: string;
  tag: string;
}

function pushMessage(target: PushTarget): PushMessage {
  const entry = `/@${target.handle}?view=${view(target.entry_kind)}&entry=${target.entry_id}`;
  const url = target.comment_id ? `${entry}&comment=${target.comment_id}` : entry;
  const name = target.actor;
  const message = (title: string, body: string = target.title): PushMessage => ({ title, body, url, tag: target.id });
  switch (target.kind) {
    case "reply":
      return message(t("notifications.reply", { name }));
    case "mention":
      return message(t("notifications.mention", { name }));
    case "topic":
      return message(tn("notifications.group.topics", 1));
    case "poll":
      return message(tn("notifications.group.polls", 1));
    case "comment":
      return message(t("notifications.item.comment", { name }));
    case "poll_closed":
      return message(t("notifications.pollClosed", { title: target.title }), `@${target.handle}`);
  }
}

async function send(env: AppEnv, vapid: VapidKeys, message: PushMessage, row: SubscriptionRow): Promise<void> {
  const request = await buildPushPayload(
    { data: { ...message }, options: { ttl: PUSH_TTL_S, topic: message.tag, urgency: "normal" } },
    { endpoint: row.endpoint, expirationTime: null, keys: { p256dh: row.p256dh, auth: row.auth } },
    vapid,
  );
  const response = await fetch(row.endpoint, {
    ...request,
    redirect: "manual",
    signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
  });
  // The browser left the push service: it gets no more messages.
  if (response.status === 404 || response.status === 410) {
    await env.DB.prepare("DELETE FROM push_subscriptions WHERE id=?").bind(row.id).run();
    return;
  }
  // The endpoint is a secret address, so the log names only its host.
  if (!response.ok) console.error("push_failed", { status: response.status, host: new URL(row.endpoint).hostname });
}

async function deliver(env: AppEnv, targets: PushTarget[]): Promise<void> {
  if (targets.length === 0) return;
  const vapid: VapidKeys = {
    subject: `mailto:${contactEmails.support}`,
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY,
  };
  const users = [...new Set(targets.map((target: PushTarget): string => target.user_id))];
  const { results } = await env.DB.prepare(
    "SELECT id,user_id,endpoint,p256dh,auth FROM push_subscriptions WHERE user_id IN (SELECT value FROM json_each(?))",
  )
    .bind(JSON.stringify(users))
    .all<SubscriptionRow>();
  // Each message renders in its own locale scope, so they render in parallel; the sends keep the target order.
  const messages = await Promise.all(
    targets.map((target: PushTarget): Promise<PushMessage> => {
      const locale = isLocale(target.locale) ? target.locale : DEFAULT_LOCALE;
      return withLocale(locale, (): Promise<PushMessage> => Promise.resolve(pushMessage(target)));
    }),
  );
  const sends: Promise<void>[] = [];
  targets.forEach((target: PushTarget, index: number): void => {
    for (const row of results) if (row.user_id === target.user_id) sends.push(send(env, vapid, messages[index], row));
  });
  for (const result of await Promise.allSettled(sends))
    if (result.status === "rejected") logError("push_failed", result.reason);
}

// Runs after the response: a failure is logged and never reaches the action that caused it.
async function run(env: AppEnv, targets: () => Promise<PushTarget[]>): Promise<void> {
  if (!pushKey(env)) return;
  try {
    await deliver(env, await targets());
  } catch (error: unknown) {
    logError("push_failed", error);
  }
}

// The columns of a `PushTarget`: the notification or group `g`, its entry `e` and page `s`, the author `a`.
const targetColumns = (comment: string): string =>
  `SELECT g.user_id,g.id,g.kind,s.handle,e.id AS entry_id,e.kind AS entry_kind,${comment} AS comment_id,e.title,
    a.name AS actor,u.locale`;
// The recipient of `g`, while page `s` is visible to it: a suspended page only to its owner, as in the inbox.
const recipient = `JOIN user u ON u.id=g.user_id AND (s.status<>'suspended' OR s.owner_id=g.user_id)
  JOIN notification_preferences p ON p.user_id=g.user_id`;

/** The push of a new comment: its reply and mention notifications, and a comment group that it opened. */
export async function pushComment(env: AppEnv, commentId: string): Promise<void> {
  await run(env, async (): Promise<PushTarget[]> => {
    const { results } = await env.DB.prepare(`
      ${targetColumns("c.id")}
      FROM notifications g JOIN entry_comments c ON c.id=g.comment_id JOIN entries e ON e.id=c.entry_id
        JOIN streamers s ON s.id=e.streamer_id JOIN user a ON a.id=g.actor_id ${recipient}
      WHERE g.comment_id=?1 AND c.removed_at IS NULL AND CASE g.kind WHEN 'reply' THEN p.push_replies ELSE p.push_mentions END=1
      UNION ALL
      ${targetColumns("c.id")}
      FROM notification_group_comments gm JOIN notification_groups g ON g.id=gm.group_id
        JOIN entry_comments c ON c.id=gm.comment_id JOIN entries e ON e.id=c.entry_id
        JOIN streamers s ON s.id=e.streamer_id JOIN user a ON a.id=c.author_id ${recipient}
      WHERE gm.comment_id=?1 AND c.removed_at IS NULL AND p.push_comments=1 AND g.opener_id=?1`)
      .bind(commentId)
      .all<PushTarget>();
    return results;
  });
}

/** The push of a new topic or poll that opened a group of the page owner. */
export async function pushEntry(env: AppEnv, entryId: string): Promise<void> {
  await run(env, async (): Promise<PushTarget[]> => {
    const { results } = await env.DB.prepare(`
      ${targetColumns("NULL")}
      FROM notification_group_entries gm JOIN notification_groups g ON g.id=gm.group_id JOIN entries e ON e.id=gm.entry_id
        JOIN streamers s ON s.id=e.streamer_id JOIN user a ON a.id=e.author_id ${recipient}
      WHERE gm.entry_id=?1 AND CASE g.kind WHEN 'topic' THEN p.push_topics ELSE p.push_polls END=1 AND g.opener_id=?1`)
      .bind(entryId)
      .all<PushTarget>();
    return results;
  });
}

// An account of preferences `p` with a closed poll that still needs a push. Binds the time now.
const needsClosedPollPush = `p.poll_closed=1 AND p.push_poll_closed=1 AND p.polls_checked_at IS NOT NULL
  AND EXISTS(SELECT 1 FROM push_subscriptions ps WHERE ps.user_id=p.user_id)
  AND EXISTS(SELECT 1 FROM entries e WHERE ${endedPoll})`;

/**
 * The IDs of the accounts whose closed polls still need a push. Binds the time now. Other jobs must not add the closed
 * poll groups of these accounts: a group that exists sends no push. Without push, no account needs one.
 */
export function awaitingClosedPollPush(env: AppEnv): string {
  return `SELECT p.user_id FROM notification_preferences p WHERE ${pushKey(env) ? "1" : "0"}=1 AND ${needsClosedPollPush}`;
}

/**
 * Hourly: adds the closed poll groups of the accounts with push of closed polls, and pushes them. An account that
 * reads its inbox first sees the group there and gets no push for it.
 */
export async function pushClosedPolls(env: AppEnv, now: number): Promise<void> {
  await run(env, async (): Promise<PushTarget[]> => {
    const { results: accounts } = await env.DB.prepare(`SELECT p.user_id FROM notification_preferences p
      WHERE ${needsClosedPollPush} LIMIT ${CLOSED_POLL_ACCOUNTS}`)
      .bind(now)
      .all<{ user_id: string }>();
    // Each account has its own groups and check time, so the accounts run in parallel, a few at once.
    const perAccount = await mapLimit(
      accounts,
      CLOSED_POLL_CONCURRENCY,
      async ({ user_id: userId }: { user_id: string }): Promise<PushTarget[]> => {
        // The check time is read in the batch that adds the groups: a group that the inbox added since is older.
        const [checked] = await env.DB.batch<{ polls_checked_at: number }>([
          env.DB.prepare("SELECT polls_checked_at FROM notification_preferences WHERE user_id=?").bind(userId),
          ...closedPollStatements(env, userId, now),
        ]);
        const since = checked.results[0]?.polls_checked_at;
        if (since === undefined) return [];
        const { results } = await env.DB.prepare(`
          ${targetColumns("NULL")}
          FROM notification_groups g JOIN entries e ON e.id=g.entry_id JOIN streamers s ON s.id=g.streamer_id
            JOIN user a ON a.id=e.author_id ${recipient}
          WHERE g.user_id=? AND g.kind='poll_closed' AND g.first_at>? AND g.first_at<=?`)
          .bind(userId, since, now)
          .all<PushTarget>();
        return results;
      },
    );
    return perAccount.flat();
  });
}

export interface PushSubscriptionExport {
  // The push service, not the secret address of the browser.
  host: string;
  createdAt: string;
}

export async function exportPushSubscriptions(env: AppEnv, userId: string): Promise<PushSubscriptionExport[]> {
  const { results } = await env.DB.prepare(
    "SELECT endpoint,created_at FROM push_subscriptions WHERE user_id=? ORDER BY created_at,id",
  )
    .bind(userId)
    .all<{ endpoint: string; created_at: number }>();
  return results.map(
    (row): PushSubscriptionExport => ({
      host: new URL(row.endpoint).hostname,
      createdAt: new Date(row.created_at).toISOString(),
    }),
  );
}

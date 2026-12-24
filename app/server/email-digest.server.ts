import type { AppEnv } from "../env";
import { DEFAULT_LOCALE, intlLocale, isLocale, t, tn } from "../i18n";
import { withLocale } from "../i18n/server";
import { contactEmails } from "../legal";
import { notificationLabel } from "../lib/notification-kinds";
import type { NotificationItem, NotificationKind } from "../types";
import { unreadSince } from "./discussion-notifications.server";
import { logError } from "./http.server";
import { anyEmail, sendsEmail, stopEmailTo } from "./notification-emails.server";
import { closedPollStatements } from "./notification-groups.server";
import { awaitingClosedPollPush } from "./push.server";
import { SWITCH_COLUMNS, type SwitchRow } from "./notification-switches";
import { isPlaceholderEmail } from "./validation";

const DAY_MS = 86_400_000;
// The job runs each hour, a few seconds early or late. The slack keeps a digest at its hour of the day.
const SLACK_MS = 1_800_000;
// Accounts of one hourly run. The other accounts wait for the next run, the longest overdue first.
export const DIGEST_ACCOUNTS = 50;
// The Cloudflare account can send 200 emails a day. The rest stays free for the notices of administrators.
export const DIGESTS_PER_DAY = 150;
const DIGEST_ROWS = 10;

const KINDS: Readonly<Record<(typeof SWITCH_COLUMNS)[number], NotificationKind>> = {
  replies: "reply",
  mentions: "mention",
  topics: "topic",
  polls: "poll",
  comments: "comment",
  poll_closed: "poll_closed",
};

// Cloudflare refuses each email for now, not only this one. The account keeps its events for the next run.
const REFUSES_ALL: ReadonlySet<string> = new Set([
  "E_DAILY_LIMIT_EXCEEDED",
  "E_RATE_LIMIT_EXCEEDED",
  "E_INTERNAL_SERVER_ERROR",
  "E_ACCOUNT_SUSPENDED",
  "E_SENDER_NOT_VERIFIED",
  "E_SENDER_DOMAIN_NOT_AVAILABLE",
  "E_RECIPIENT_PLAN_RESTRICTED",
]);
// These refusals end without help, so they need no cron alert.
const TEMPORARY: ReadonlySet<string> = new Set([
  "E_DAILY_LIMIT_EXCEEDED",
  "E_RATE_LIMIT_EXCEEDED",
  "E_INTERNAL_SERVER_ERROR",
]);

interface DigestAccount extends SwitchRow {
  user_id: string;
  token: string;
  covered_at: number;
  sent_at: number | null;
  email: string;
  locale: string | null;
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function link(href: string, text: string): string {
  return `<a href="${escapeHtml(href)}">${escapeHtml(text)}</a>`;
}

/** The email in the current language. It names the content of others only as the inbox does: a title and a name. */
export function digestMessage(
  origin: string,
  to: string,
  token: string,
  items: readonly NotificationItem[],
): EmailMessageBuilder {
  const rows = items.slice(0, DIGEST_ROWS).map((item: NotificationItem): { text: string; href: string } => ({
    text: notificationLabel(item).replaceAll(/\s+/gu, " "),
    href: `${origin}${item.href}`,
  }));
  const more = items.length > rows.length ? t("digest.more", { count: items.length - rows.length }) : null;
  const inbox = `${origin}/notifications`;
  const settings = `${inbox}?view=settings`;
  const stop = `${origin}/unsubscribe/${token}`;
  const total = items.reduce((sum: number, item: NotificationItem): number => sum + item.count, 0);
  const text: string[] = [
    t("digest.intro"),
    ...rows.map((row): string => `- ${row.text}\n  ${row.href}`),
    ...(more ? [more] : []),
    `${t("digest.open")}: ${inbox}`,
    t("digest.reason"),
    `${t("digest.settings")}: ${settings}\n${t("digest.stop")}: ${stop}`,
  ];
  const html = `<!doctype html><html lang="${intlLocale()}"><head><meta charset="utf-8"></head>
<body style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;max-width:560px;margin:0 auto;padding:16px">
<p>${escapeHtml(t("digest.intro"))}</p>
<ul>${rows.map((row): string => `<li>${link(row.href, row.text)}</li>`).join("")}</ul>
${more ? `<p>${escapeHtml(more)}</p>` : ""}
<p>${link(inbox, t("digest.open"))}</p>
<hr>
<p style="font-size:14px">${escapeHtml(t("digest.reason"))}<br>
${link(settings, t("digest.settings"))}<br>${link(stop, t("digest.stop"))}</p>
</body></html>`;
  return {
    from: { email: contactEmails.notifications, name: "StreamBullets" },
    to,
    replyTo: contactEmails.support,
    subject: tn("digest.subject", total),
    text: text.join("\n\n"),
    html,
    // One-click unsubscribe of the mail provider (RFC 8058): it sends a POST to the link.
    headers: { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}

function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";
}

function coverStatement(env: AppEnv, userId: string, from: number, to: number): D1PreparedStatement {
  return env.DB.prepare(`UPDATE notification_emails SET covered_at=? WHERE user_id=? AND covered_at=?
    AND ${anyEmail("notification_emails")}`).bind(to, userId, from);
}

/**
 * Counts the email in the limit of 24 hours before the send. One statement checks and counts, so runs at the same time
 * share the limit. `sent_at` is the scheduled time of the run: a daily digest is then due exactly when its last email
 * leaves the limit, and never replaces an email that still counts. False when the limit is reached.
 */
async function reserveEmail(env: AppEnv, userId: string, scheduled: number): Promise<boolean> {
  const { meta } = await env.DB.prepare(`UPDATE notification_emails SET sent_at=?1 WHERE user_id=?2
    AND coalesce(sent_at,0)<=?3 AND (SELECT count(*) FROM notification_emails o WHERE o.sent_at>?3)<${DIGESTS_PER_DAY}`)
    .bind(scheduled, userId, scheduled - DAY_MS)
    .run();
  return meta.changes > 0;
}

/** Null when the account has no new unread notifications. */
async function prepareDigest(env: AppEnv, account: DigestAccount, now: number): Promise<EmailMessageBuilder | null> {
  const { user_id: userId, covered_at: since } = account;
  if (account.poll_closed === 1) await env.DB.batch(closedPollStatements(env, userId, now));
  const kinds = SWITCH_COLUMNS.filter((column) => account[column] === 1).map((column) => KINDS[column]);
  const items = await unreadSince(env, userId, { from: since + 1, until: now }, kinds);
  if (items.length === 0) return null;
  const locale = isLocale(account.locale) ? account.locale : DEFAULT_LOCALE;
  return withLocale(locale, () => Promise.resolve(digestMessage(env.APP_ORIGIN, account.email, account.token, items)));
}

type Outcome = "done" | "refused";

async function sendDigest(
  env: AppEnv & { NOTIFY_EMAIL: SendEmail },
  account: DigestAccount,
  { now, scheduled }: { now: number; scheduled: number },
): Promise<Outcome> {
  const { user_id: userId, covered_at: since } = account;
  // The claim comes first: a run at the same time, or a stop after the send, never sends the same events twice.
  if (!(await coverStatement(env, userId, since, now).run()).meta.changes) return "done";
  if (isPlaceholderEmail(account.email)) return "done";
  let message: EmailMessageBuilder | null;
  let reserved: boolean;
  try {
    message = await prepareDigest(env, account, now);
    if (!message) return "done";
    reserved = await reserveEmail(env, userId, scheduled);
  } catch (error: unknown) {
    // No email went out: the next run tries the same events again.
    await coverStatement(env, userId, now, since).run();
    throw error;
  }
  if (!reserved) {
    await coverStatement(env, userId, now, since).run();
    return "refused";
  }
  try {
    await env.NOTIFY_EMAIL.send(message);
  } catch (error: unknown) {
    const code = errorCode(error);
    // The code only: a message can name the address.
    console.error("email_digest_refused", { code });
    await env.DB.prepare("UPDATE notification_emails SET sent_at=? WHERE user_id=?")
      .bind(account.sent_at, userId)
      .run();
    if (REFUSES_ALL.has(code)) {
      await coverStatement(env, userId, now, since).run();
      if (!TEMPORARY.has(code)) throw error;
      return "refused";
    }
    // The address bounced or its owner reported the email: more emails would harm the delivery to others.
    if (code === "E_RECIPIENT_SUPPRESSED") await stopEmailTo(env, userId);
    return "done";
  }
  return "done";
}

/**
 * Hourly: sends each account with an email switch its unread notifications since the last digest, once a week or once
 * a day. No new notifications: no email. An account that turns email on gets its first digest one period later, so the
 * digests spread over the week.
 */
export async function sendEmailDigests(env: AppEnv, scheduled: number): Promise<void> {
  if (!sendsEmail(env)) return;
  // Events between the scheduled time and this run belong to this digest.
  const now = Math.max(scheduled, Date.now());
  // A digest adds the groups of closed polls. An account that waits for the push of one gets its digest in a later run.
  const { results: accounts } = await env.DB.prepare(`SELECT d.*,u.email,u.locale,
      d.covered_at+CASE d.daily WHEN 1 THEN ${DAY_MS} ELSE ${7 * DAY_MS} END AS due
    FROM notification_emails d JOIN user u ON u.id=d.user_id
    WHERE ${anyEmail("d")} AND u.email_verified=1 AND due<=? AND coalesce(d.sent_at,0)<=?
      AND (d.poll_closed=0 OR d.user_id NOT IN (${awaitingClosedPollPush(env)})) ORDER BY due,d.user_id LIMIT ${DIGEST_ACCOUNTS}`)
    .bind(now + SLACK_MS, scheduled - DAY_MS, now)
    .all<DigestAccount>();
  let failure: unknown = null;
  for (const account of accounts) {
    try {
      if ((await sendDigest(env, account, { now, scheduled })) === "refused") break;
    } catch (error: unknown) {
      logError("email_digest_failed", error);
      failure = error;
      if (REFUSES_ALL.has(errorCode(error))) break;
    }
  }
  // The cron alert shows a failure. The accounts after a failed one still got their digest.
  if (failure !== null) throw new Error("Email digests failed.");
}

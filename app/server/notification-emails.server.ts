import type { AppEnv } from "../env";
import type { NotificationPreferences } from "../types";
import { SWITCH_COLUMNS, switches, switchValues, type SwitchRow } from "./notification-switches";
import { isPlaceholderEmail } from "./validation";

export type EmailPreferenceRow = SwitchRow & { daily: number };

export const EMAIL_COLUMNS = [...SWITCH_COLUMNS, "daily"].join(",");
/** True while a kind of the row `notification_emails` is on. */
export function anyEmail(table: string): string {
  const columns = SWITCH_COLUMNS.map((column): string => `${table}.${column}`).join(",");
  return `1 IN (${columns})`;
}

const UPDATES = [...SWITCH_COLUMNS, "daily"].map((column): string => `${column}=excluded.${column}`).join(",");

const TOKEN = /^[a-f0-9]{64}$/u;

/** The server sends email only with the binding and the setting that turns email on. The test deployment has neither. */
export function sendsEmail(env: AppEnv): env is AppEnv & { NOTIFY_EMAIL: SendEmail } {
  return Boolean(env.NOTIFY_EMAIL && env.NOTIFY_FROM?.trim());
}

/** The verified address of the account, or null. TikTok and Instagram accounts have no real address. */
export async function emailTo(env: AppEnv, userId: string): Promise<string | null> {
  if (!sendsEmail(env)) return null;
  const email = await env.DB.prepare("SELECT email FROM user WHERE id=? AND email_verified=1")
    .bind(userId)
    .first<string>("email");
  return email && !isPlaceholderEmail(email) ? email : null;
}

// Without a stored row each kind is off and the digest is weekly.
export function emailPreferences(
  row: EmailPreferenceRow | null | undefined,
): Pick<NotificationPreferences, "email" | "emailDaily"> {
  return { email: switches(SWITCH_COLUMNS.map((column): number => row?.[column] ?? 0)), emailDaily: row?.daily === 1 };
}

/**
 * Saves the email switches. The first kind that goes on starts the digest now: it has no events from before. An account
 * that never turned email on gets no row.
 */
export function emailPreferencesStatement(
  env: AppEnv,
  userId: string,
  { email, emailDaily }: NotificationPreferences,
  now: number,
): D1PreparedStatement {
  return env.DB.prepare(`INSERT INTO notification_emails (user_id,${EMAIL_COLUMNS},token,covered_at)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,lower(hex(randomblob(32))),?9
      WHERE 1 IN (?2,?3,?4,?5,?6,?7) OR EXISTS(SELECT 1 FROM notification_emails WHERE user_id=?1)
    ON CONFLICT(user_id) DO UPDATE SET ${UPDATES},
      covered_at=CASE WHEN ${anyEmail("notification_emails")} THEN notification_emails.covered_at
        ELSE excluded.covered_at END`).bind(userId, ...switchValues(email), emailDaily ? 1 : 0, now);
}

const OFF = SWITCH_COLUMNS.map((column): string => `${column}=0`).join(",");
const allOff = `UPDATE notification_emails SET ${OFF}`;

export async function stopEmailTo(env: AppEnv, userId: string): Promise<void> {
  await env.DB.prepare(`${allOff} WHERE user_id=?`).bind(userId).run();
}

/** True for the token of the unsubscribe link of an account. */
export async function isEmailToken(env: AppEnv, token: string): Promise<boolean> {
  if (!TOKEN.test(token)) return false;
  return (
    (await env.DB.prepare("SELECT 1 AS found FROM notification_emails WHERE token=?").bind(token).first()) !== null
  );
}

/** Turns each email kind off for the account of the token. False for an unknown token. A repeat is fine. */
export async function stopEmail(env: AppEnv, token: string): Promise<boolean> {
  if (!TOKEN.test(token)) return false;
  return (await env.DB.prepare(`${allOff} WHERE token=?`).bind(token).run()).meta.changes > 0;
}

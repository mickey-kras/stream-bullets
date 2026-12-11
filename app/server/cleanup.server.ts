import type { AppEnv } from "../env";
import { pruneAiInterest } from "./ai.server";
import { VIOLATION_WINDOW_MS } from "../lib/chat-ai-check";
import { REVISION_RETENTION_MS } from "./comments.server";
import { NOTIFICATION_RETENTION_MS } from "./discussion-notifications.server";
import { pruneTipMessages } from "./tip-ledger.server";
import { pruneReportTranslations } from "./report-translation.server";
import { pruneHeldPosts } from "./held-posts.server";
import { pruneTranslationAttempts } from "./translation.server";

// Resolved reports are deleted after 365 days.
export const REPORT_RETENTION_MS = 365 * 86_400_000;
// The feature of a topic stays for 3 days, for the report of the session that it was part of.
export const FEATURE_RETENTION_MS = 3 * 86_400_000;
// The time of a poll vote stays for 7 days. After that the vote stays without its time.
export const VOTE_TIME_RETENTION_MS = 7 * 86_400_000;

export async function cleanExpiredData(env: AppEnv, now: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM session WHERE id IN (SELECT id FROM session WHERE expires_at <= ? LIMIT 5000)").bind(
      now,
    ),
    env.DB.prepare(
      "DELETE FROM verification WHERE id IN (SELECT id FROM verification WHERE expires_at <= ? LIMIT 5000)",
    ).bind(now),
    env.DB.prepare(
      "DELETE FROM rate_limit WHERE id IN (SELECT id FROM rate_limit WHERE last_request < ? LIMIT 5000)",
    ).bind(now - 86_400_000),
    env.DB.prepare(
      "DELETE FROM app_rate_limits WHERE key IN (SELECT key FROM app_rate_limits WHERE window_start < ? LIMIT 5000)",
    ).bind(now - 86_400_000),
    // Retain resolved reports for one year.
    env.DB.prepare(
      "DELETE FROM content_reports WHERE id IN (SELECT id FROM content_reports WHERE status <> 'open' AND resolved_at < ? LIMIT 5000)",
    ).bind(now - REPORT_RETENTION_MS),
    // Click receipts prevent retries from counting twice. Aggregate totals contain no visitor identifiers.
    env.DB.prepare(
      "DELETE FROM conversion_clicks WHERE id IN (SELECT id FROM conversion_clicks WHERE created_at < ? LIMIT 5000)",
    ).bind(now - 86_400_000),
    env.DB.prepare("DELETE FROM conversion_daily WHERE day < date(?, 'unixepoch', '-90 days')").bind(
      Math.floor(now / 1000),
    ),
    // Notices stay for 90 days. A new comment also prunes them, but a quiet site has none.
    env.DB.prepare(
      "DELETE FROM notifications WHERE id IN (SELECT id FROM notifications WHERE created_at < ? LIMIT 5000)",
    ).bind(now - NOTIFICATION_RETENTION_MS),
    env.DB.prepare(
      "DELETE FROM notification_groups WHERE id IN (SELECT id FROM notification_groups WHERE last_at < ? LIMIT 5000)",
    ).bind(now - NOTIFICATION_RETENTION_MS),
    // An open group can outlive its old events.
    env.DB.prepare(
      "DELETE FROM notification_group_entries WHERE rowid IN (SELECT rowid FROM notification_group_entries WHERE created_at < ? LIMIT 5000)",
    ).bind(now - NOTIFICATION_RETENTION_MS),
    env.DB.prepare(
      "DELETE FROM notification_group_comments WHERE rowid IN (SELECT rowid FROM notification_group_comments WHERE created_at < ? LIMIT 5000)",
    ).bind(now - NOTIFICATION_RETENTION_MS),
    // The records of the AI check of live chat stay for 90 days (docs/chat-bot.md#ai-check).
    env.DB.prepare(
      "DELETE FROM chat_violations WHERE id IN (SELECT id FROM chat_violations WHERE created_at < ? LIMIT 5000)",
    ).bind(now - VIOLATION_WINDOW_MS),
    // Earlier texts of edited comments stay for 90 days.
    env.DB.prepare(
      "DELETE FROM comment_revisions WHERE id IN (SELECT id FROM comment_revisions WHERE edited_at < ? LIMIT 5000)",
    ).bind(now - REVISION_RETENTION_MS),
    // The facts of stream reports: features of topics, and the times of poll votes.
    env.DB.prepare(
      "DELETE FROM stream_features WHERE rowid IN (SELECT rowid FROM stream_features WHERE featured_at < ? LIMIT 5000)",
    ).bind(now - FEATURE_RETENTION_MS),
    // entry_votes_voted_at_idx finds these rows, without a scan of each vote.
    env.DB.prepare(
      "UPDATE entry_votes SET voted_at=NULL WHERE rowid IN (SELECT rowid FROM entry_votes WHERE voted_at < ? LIMIT 5000)",
    ).bind(now - VOTE_TIME_RETENTION_MS),
    // Expired assistant tokens (docs/assistant-integration.md). An expired refresh token takes its access tokens.
    env.DB.prepare(
      "DELETE FROM oauth_refresh_token WHERE id IN (SELECT id FROM oauth_refresh_token WHERE expires_at < ? LIMIT 5000)",
    ).bind(now),
    env.DB.prepare(
      "DELETE FROM oauth_access_token WHERE id IN (SELECT id FROM oauth_access_token WHERE expires_at < ? LIMIT 5000)",
    ).bind(now),
    env.DB.prepare(
      "DELETE FROM oauth_client_assertion WHERE id IN (SELECT id FROM oauth_client_assertion WHERE expires_at < ? LIMIT 5000)",
    ).bind(now),
    // AI interest votes count for 30 days.
    ...pruneAiInterest(env, now),
    pruneTranslationAttempts(env, now),
    // Translations of report snapshots stay for 30 days.
    pruneReportTranslations(env, now),
    // Held posts that the page owner did not review leave after 90 days (docs/moderation.md#ai-review).
    pruneHeldPosts(env, now),
    // The message of a tip stays for 90 days. The amount stays in the ledger.
    pruneTipMessages(env, now),
  ]);
}

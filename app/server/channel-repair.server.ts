import type { AppEnv } from "../env";
import type { ActivityPlatform } from "../lib/activity";
import { WATCHDOG_MIN_REFUSALS, WATCHDOG_QUIET_MS } from "./channel-ingest-limits";
import {
  ProviderError,
  ReauthRequired,
  listSubscriptions,
  subscribe,
  unsubscribe,
  type ProviderSubscription,
} from "./channel-providers.server";
import { SUPPORT_SUBSCRIPTIONS } from "./channel-support";
import { wantedSubscriptions } from "./channel-subscription-types";
import { getOrigin, logError } from "./http.server";

/** Repair of provider subscriptions without the owner, and the webhook health that the watchdog reads. */

/** What a subscription check found and did. It never throws: a failed provider call is a `failure`. */
export interface Reconciled {
  /** The subscription ids the provider holds now, or null when its list could not be read. */
  ids: string[] | null;
  /** A subscription was deleted or created. */
  changed: boolean;
  /** `reauth`: the provider refused the authorization. `provider`: another provider call failed. */
  failure: "reauth" | "provider" | null;
  /** The provider refused a type that only support events need. The types of chat are not part of it. */
  supportRefused: boolean;
}

function delivering(item: ProviderSubscription): boolean {
  return item.health !== "unhealthy";
}

/**
 * Creates the missing types. Returns the ids a Twitch 409 pointed to: the list must show them as delivering.
 * `refused` is true when the provider refused a type that only support events need.
 */
async function createMissing(
  env: AppEnv,
  platform: ActivityPlatform,
  channel: { externalId: string; accessToken: string | null; support: boolean },
  missing: readonly string[],
  created: string[],
): Promise<{ adopted: string[]; refused: boolean }> {
  const origin = getOrigin(env);
  const { externalId, accessToken } = channel;
  const scope = { only: missing, support: channel.support };
  const { conflicts, refused } = await subscribe(env, platform, externalId, accessToken, origin, created, scope);
  if (conflicts.length === 0) return { adopted: [], refused };
  const listed = (await listSubscriptions(env, platform, externalId, accessToken, origin)) ?? [];
  const adopted = listed.filter((item) => conflicts.includes(item.type) && delivering(item));
  if (conflicts.some((type) => !adopted.some((item) => item.type === type))) throw new ProviderError(409);
  return { adopted: adopted.map((item) => item.id), refused };
}

/**
 * Deletes the subscriptions the provider reports as ended and creates the missing types. Healthy ones stay. With
 * `support`, the types of support events are required too. Without it, their subscriptions are deleted: the
 * authorization has no scopes for them, or the provider refused them. A missing live type is asked for again, but a
 * refusal of it is no failure.
 */
export async function reconcileSubscriptions(
  env: AppEnv,
  platform: ActivityPlatform,
  externalId: string,
  accessToken: string | null,
  support: boolean,
): Promise<Reconciled> {
  const listed = await listSubscriptions(env, platform, externalId, accessToken, getOrigin(env));
  if (listed === null) return { ids: null, changed: false, failure: "provider", supportRefused: false };
  const wanted = (item: ProviderSubscription): boolean =>
    delivering(item) && (support || !SUPPORT_SUBSCRIPTIONS[platform].includes(item.type));
  const ended = listed.filter((item) => !wanted(item)).map((item) => item.id);
  const left = await unsubscribe(env, platform, ended, accessToken);
  const kept = listed.filter(wanted);
  const missing = wantedSubscriptions(platform, support).filter((type) => !kept.some((item) => item.type === type));
  const created: string[] = [];
  let adopted: string[] = [];
  let failure: Reconciled["failure"] = null;
  let supportRefused = false;
  try {
    if (missing.length > 0) {
      const channel = { externalId, accessToken, support };
      ({ adopted, refused: supportRefused } = await createMissing(env, platform, channel, missing, created));
    }
  } catch (error: unknown) {
    failure = error instanceof ReauthRequired ? "reauth" : "provider";
  }
  return {
    ids: [...new Set([...kept.map((item) => item.id), ...left, ...created, ...adopted])],
    changed: left.length < ended.length || created.length > 0,
    failure,
    supportRefused,
  };
}

const HEALTH_SAMPLE_MS = 60_000;
const MAX_SAMPLED_KEYS = 1_000;
const sampledAt = new Map<string, number>();

/** For tests: forget when each health row was last written. */
export function resetWebhookHealth(): void {
  sampledAt.clear();
}

function rejectedKey(platform: ActivityPlatform, channelId: string): string {
  return `webhook-rejected:${platform}:${channelId}`;
}

/** Writes a health row at most once a minute for each key and isolate. The count restarts after a quiet gap. */
async function mark(env: AppEnv, key: string, now: number): Promise<void> {
  if (now - (sampledAt.get(key) ?? -Infinity) < HEALTH_SAMPLE_MS) return;
  if (sampledAt.size >= MAX_SAMPLED_KEYS) sampledAt.clear();
  sampledAt.set(key, now);
  try {
    await env.DB.prepare(
      `INSERT INTO app_rate_limits (key, count, window_start) VALUES (?1, 1, ?2)
        ON CONFLICT(key) DO UPDATE SET
          count = CASE WHEN ?2 - app_rate_limits.window_start > ?3 THEN 1 ELSE app_rate_limits.count + 1 END,
          window_start = ?2`,
    )
      .bind(key, now, WATCHDOG_QUIET_MS)
      .run();
  } catch (error: unknown) {
    logError("channel_webhook_health_failed", error);
  }
}

/**
 * Counts a refused signed delivery for the channel that its valid signature named. A refusal without a valid
 * signature counts for nothing: anyone can send one, so it must not mark a quiet channel as failing. The cost is that
 * a wrong webhook secret shows only as a channel that gets no messages.
 */
export function markWebhookRejected(
  env: AppEnv,
  platform: ActivityPlatform,
  channelId: string,
  now: number,
): Promise<void> {
  return mark(env, rejectedKey(platform, channelId), now);
}

/** True when signed deliveries for the channel were refused in the watchdog window. */
export async function webhooksOnlyRefused(
  env: AppEnv,
  platform: ActivityPlatform,
  externalId: string,
  now: number,
): Promise<boolean> {
  const row = await env.DB.prepare("SELECT count FROM app_rate_limits WHERE key=? AND window_start >= ?")
    .bind(rejectedKey(platform, externalId), now - WATCHDOG_QUIET_MS)
    .first<{ count: number }>();
  return (row?.count ?? 0) >= WATCHDOG_MIN_REFUSALS;
}

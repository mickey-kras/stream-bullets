import type { AppEnv } from "../env";
import { HttpError } from "./http.server";

export async function consumeMutationQuota(env: AppEnv, userId: string, content = false): Promise<void> {
  await consumeQuota(env, `${content ? "content" : "write"}:${userId}`, content ? 6 : 60);
}

// One-minute window per key in `app_rate_limits`; 429 above `limit`.
export async function consumeQuota(env: AppEnv, key: string, limit: number): Promise<void> {
  const result = await env.DB.prepare(`
    INSERT INTO app_rate_limits (key, count, window_start) VALUES (?, 1, CAST(strftime('%s','now') AS INTEGER)/60*60000)
    ON CONFLICT(key) DO UPDATE SET
      count = CASE WHEN app_rate_limits.window_start < excluded.window_start THEN 1 ELSE app_rate_limits.count + 1 END,
      window_start = excluded.window_start
    WHERE app_rate_limits.window_start < excluded.window_start OR app_rate_limits.count < ?
    RETURNING count
  `)
    .bind(key, limit)
    .first<{ count: number }>();
  if (!result) throw new HttpError(429, "Too many requests. Wait one minute and try again.");
}

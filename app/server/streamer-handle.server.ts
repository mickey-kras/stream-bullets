import { and, eq, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { AppEnv } from "../env";
import { streamers } from "../../db/schema";
import { HttpError } from "./http.server";

const HANDLE_CHANGE_INTERVAL = 30 * 86_400_000;

// Handle changes require 30 days and break old/overlay links without redirects. Return the current timestamp
// if unchanged.
function handleChange(current: typeof streamers.$inferSelect, handle: string | undefined, now: number): number | null {
  if (handle === undefined || handle === current.handle) return current.handleChangedAt;
  if (current.handleChangedAt !== null && now - current.handleChangedAt < HANDLE_CHANGE_INTERVAL) {
    const retryAt = new Date(current.handleChangedAt + HANDLE_CHANGE_INTERVAL).toISOString();
    throw new HttpError(
      409,
      `You can change your handle once every 30 days. Try again on ${retryAt.slice(0, 10)}.`,
      "handle_cooldown",
      { retryAt },
    );
  }
  return now;
}

// A handle change writes its time only over the time it read, so a parallel change cannot skip the cooldown.
// Other edits leave the column alone and never write back a stale value.
export function handleUpdate(
  current: typeof streamers.$inferSelect,
  handle: string | undefined,
  now: number,
): { set: { handleChangedAt?: number | null }; guard: SQL | undefined } {
  const changedAt = handleChange(current, handle, now);
  if (changedAt === current.handleChangedAt) return { set: {}, guard: undefined };
  const guard =
    current.handleChangedAt === null
      ? sql`${streamers.handleChangedAt} IS NULL`
      : eq(streamers.handleChangedAt, current.handleChangedAt);
  return { set: { handleChangedAt: changedAt }, guard };
}

export const HANDLE_RACE = "Your page changed while saving. Refresh and try again.";

export function handleConflict(error: unknown): never {
  let message = "";
  if (error instanceof Error) {
    const causeMessage = error.cause instanceof Error ? error.cause.message : "";
    message = `${error.message} ${causeMessage}`;
  }
  if (message.includes("UNIQUE constraint failed: streamers.handle"))
    throw new HttpError(409, "This handle is already in use.", "handle_taken");
  throw error;
}

// Writes an edit of the page. A lost handle race is a 409. `logoMode: "logo"` alone keeps the stored logo: nothing
// to write.
export async function writeStreamerEdit(
  env: AppEnv,
  current: typeof streamers.$inferSelect,
  set: Partial<typeof streamers.$inferInsert>,
  guard: SQL | undefined,
): Promise<typeof streamers.$inferSelect> {
  if (Object.keys(set).length === 0) return current;
  let row: typeof streamers.$inferSelect | undefined;
  try {
    [row] = await drizzle(env.DB)
      .update(streamers)
      .set(set)
      .where(and(eq(streamers.id, current.id), guard))
      .returning();
  } catch (error: unknown) {
    handleConflict(error);
  }
  if (!row) throw guard ? new HttpError(409, HANDLE_RACE) : new HttpError(404, "Create your streamer page first.");
  return row;
}

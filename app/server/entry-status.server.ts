import type { AppEnv } from "../env";
import { IDEA_CATEGORIES, isUntouchedTemplate, NEW_IDEA_STATUS } from "../lib/ideas";
import type { EntryStatus } from "../types";
import { HttpError } from "./http.server";
import type { EntryAction } from "./validation";

// The status of a new poll. A viewer poll follows the topic rule: the official page holds it under review. Other
// pages do not review topics or polls. Polls of the page owner have no status.
export async function newPollStatus(env: AppEnv, userId: string, streamerId: string): Promise<EntryStatus | null> {
  const page = await env.DB.prepare("SELECT is_official, owner_id FROM streamers WHERE id=?")
    .bind(streamerId)
    .first<{ is_official: number; owner_id: string }>();
  return page?.is_official === 1 && page.owner_id !== userId ? NEW_IDEA_STATUS : null;
}

export async function newEntryStatus(
  env: AppEnv,
  userId: string,
  streamerId: string,
  action: Extract<EntryAction, { action: "create" }>,
): Promise<EntryStatus | null> {
  if (action.kind !== "topic") return newPollStatus(env, userId, streamerId);
  const page = await env.DB.prepare("SELECT is_official FROM streamers WHERE id=?")
    .bind(streamerId)
    .first<{ is_official: number }>();
  const official = page?.is_official === 1;
  const category = action.category ?? "";
  // Official pages use Ideas categories and start each new idea under review.
  if (official !== (IDEA_CATEGORIES as readonly string[]).includes(category))
    throw new HttpError(400, official ? "Pick a category for your idea." : "Pick a topic category.");
  if (official && category === "bug" && isUntouchedTemplate(action.body ?? ""))
    throw new HttpError(400, "Describe the bug: fill in what happened and how to reproduce it.", "bug_template_empty");
  return official ? NEW_IDEA_STATUS : null;
}

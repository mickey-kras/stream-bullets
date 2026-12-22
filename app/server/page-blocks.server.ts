import { z } from "zod";
import type { AppEnv } from "../env";
import { MODERATION_REASONS, type PageBlock, type Participation } from "../types";
import { heldText, type HeldKind, type HeldText } from "../lib/post-review";
import { isAdmin } from "./access.server";
import { auditStatement } from "./audit.server";
import { HttpError } from "./http.server";
import type { AdminSession } from "./stepup.server";

// Page blocks and account restrictions (docs/moderation.md). A blocked or restricted account keeps read access. It
// cannot post, comment, vote, react, or report spam. Each change writes one `moderation_actions` row.

export const BLOCK_PAGE_SIZE = 100;
// A page of the list continues after `createdAt.userId` of the last row.
const BLOCK_CURSOR = /^(\d{1,15})\.([\w-]{1,64})$/;
// Better Auth account IDs: letters, digits, `_` and `-`.
export const USER_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const userId = z.string().regex(USER_ID, "Choose an account.");

export const blockActionSchema = z
  .object({
    action: z.enum(["block", "unblock"]),
    userId,
    reason: z.string().trim().max(500, "Keep the reason to 500 characters or fewer.").default(""),
    // For `block`: hide the posts of the account on the page, or show them again. Without it, a present block stays
    // as it is.
    hide: z.boolean().optional(),
  })
  .strict();
export type BlockActionInput = z.input<typeof blockActionSchema>;

export const restrictionSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("restrict"),
      reason: z.enum(MODERATION_REASONS),
      note: z.string().trim().max(1000, "Keep the note to 1000 characters or fewer.").default(""),
    })
    .strict(),
  z
    .object({
      action: z.literal("lift"),
      note: z.string().trim().max(1000, "Keep the note to 1000 characters or fewer.").default(""),
    })
    .strict(),
]);
export type RestrictionInput = z.input<typeof restrictionSchema>;

// Same rules as `adminPicture` and `validPreset` in moderation.server.ts, without its import of data.server.ts.
function picture(id: string, image: string | null): string | null {
  return image === `/images/avatar/${encodeURIComponent(id)}` ? image : null;
}

function preset(value: number | null): number | null {
  return typeof value === "number" && value >= 0 && value <= 17 ? value : null;
}

function parsed<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, result.error.issues[0]?.message ?? "Invalid input.");
  return result.data;
}

/**
 * What a signed-in account can do on a page. `restricted` (site-wide) wins over `blocked` (this page only). The page
 * owner is never blocked on the own page, but a restriction applies there too.
 */
export async function participation(env: AppEnv, streamerId: string, viewerId: string): Promise<Participation> {
  const row = await env.DB.prepare(
    `SELECT EXISTS(SELECT 1 FROM account_restrictions WHERE user_id=?1) AS restricted,
      EXISTS(SELECT 1 FROM page_blocks WHERE streamer_id=?2 AND user_id=?1) AS blocked`,
  )
    .bind(viewerId, streamerId)
    .first<{ restricted: number; blocked: number }>();
  if (row?.restricted) return "restricted";
  return row?.blocked ? "blocked" : "ok";
}

/**
 * Gate the participation writes of a viewer on a page: topics, polls, comments, votes, reactions, likes and reports.
 * Call it after `assertStreamerWritable`. Removal of the own content stays allowed.
 */
export async function assertCanParticipate(env: AppEnv, streamerId: string, viewerId: string): Promise<void> {
  const state = await participation(env, streamerId, viewerId);
  if (state === "restricted")
    throw new HttpError(
      403,
      "Your account is restricted. You can read pages, but you can't post, comment, or vote.",
      "account_restricted",
    );
  if (state === "blocked")
    throw new HttpError(403, "You can read this page, but you can't post, comment, or vote on it.", "blocked_on_page");
}

/** The ids of the accounts in `ids` that are blocked on the page, and of those that are restricted. */
export async function moderationStates(
  env: AppEnv,
  streamerId: string,
  ids: readonly string[],
): Promise<{ blocked: Set<string>; restricted: Set<string> }> {
  if (ids.length === 0) return { blocked: new Set(), restricted: new Set() };
  const list = JSON.stringify([...new Set(ids)]);
  const [blocked, restricted] = await env.DB.batch<{ user_id: string }>([
    env.DB.prepare(
      "SELECT user_id FROM page_blocks WHERE streamer_id=? AND user_id IN (SELECT value FROM json_each(?))",
    ).bind(streamerId, list),
    env.DB.prepare("SELECT user_id FROM account_restrictions WHERE user_id IN (SELECT value FROM json_each(?))").bind(
      list,
    ),
  ]);
  return {
    blocked: new Set(blocked.results.map((row) => row.user_id)),
    restricted: new Set(restricted.results.map((row) => row.user_id)),
  };
}

interface Actor {
  id: string;
  admin: boolean;
  stepUp?: AdminSession["stepUp"];
}

// The account must exist. It cannot be the actor, the owner of the page, or an admin.
async function checkTarget(env: AppEnv, actorId: string, targetId: string, ownerId: string | null): Promise<void> {
  if (targetId === actorId)
    throw new HttpError(400, "You can't block or restrict your own account.", "cannot_block_self");
  if (targetId === ownerId)
    throw new HttpError(400, "The page owner can't be blocked on the own page.", "cannot_block_owner");
  const exists = await env.DB.prepare("SELECT 1 AS found FROM user WHERE id=?")
    .bind(targetId)
    .first<{ found: number }>();
  if (!exists) throw new HttpError(404, "Account not found.");
  if (await isAdmin(env, targetId))
    throw new HttpError(403, "Administrators can't be blocked or restricted.", "cannot_block_admin");
}

async function changeBlock(
  env: AppEnv,
  actor: Actor,
  streamerId: string,
  input: BlockActionInput,
  source: "page" | "report",
  now: number,
): Promise<{ blocked: boolean; changed: boolean }> {
  const value = parsed(blockActionSchema, input);
  const page = await env.DB.prepare("SELECT owner_id FROM streamers WHERE id=?")
    .bind(streamerId)
    .first<{ owner_id: string }>();
  if (!page) throw new HttpError(404, "Streamer not found.");
  if (!actor.admin && page.owner_id !== actor.id)
    throw new HttpError(403, "Only the page owner or an administrator can block accounts on this page.");
  const block = value.action === "block";
  if (block) await checkTarget(env, actor.id, value.userId, page.owner_id);
  const metadata: Record<string, unknown> = {
    source,
    by: actor.admin && page.owner_id !== actor.id ? "admin" : "owner",
  };
  if (actor.stepUp) metadata.stepUp = actor.stepUp;
  const hide: number | null = value.hide === undefined ? null : Number(value.hide);
  if (block && value.hide !== undefined) metadata.hidden = value.hide;
  const [result] = await env.DB.batch([
    block
      ? env.DB.prepare(
          `INSERT INTO page_blocks (streamer_id,user_id,created_at,created_by,reason,source,hidden)
            VALUES (?1,?2,?3,?4,?5,?6,coalesce(?7,0))
            ON CONFLICT(streamer_id,user_id) DO UPDATE SET hidden=excluded.hidden
              WHERE ?7 IS NOT NULL AND hidden<>excluded.hidden`,
        ).bind(streamerId, value.userId, now, actor.id, value.reason, source, hide)
      : env.DB.prepare("DELETE FROM page_blocks WHERE streamer_id=? AND user_id=?").bind(streamerId, value.userId),
    auditStatement(
      env,
      {
        targetKind: "user",
        targetId: value.userId,
        streamerId,
        action: block ? "page_block" : "page_unblock",
        reason: block ? value.reason : "",
        actorId: actor.id,
        metadata,
        createdAt: now,
      },
      { afterChange: true },
    ),
    // Hidden posts leave the page or come back, so readers load it again.
    env.DB.prepare("UPDATE streamers SET revision=revision+1 WHERE id=?").bind(streamerId),
  ]);
  return { blocked: block, changed: result.meta.changes > 0 };
}

/** The page owner blocks or unblocks an account on the own page. */
export async function ownerBlock(
  env: AppEnv,
  ownerId: string,
  input: BlockActionInput,
  now = Date.now(),
): Promise<{ streamerId: string; blocked: boolean; changed: boolean }> {
  const page = await env.DB.prepare("SELECT id FROM streamers WHERE owner_id=?").bind(ownerId).first<{ id: string }>();
  if (!page) throw new HttpError(404, "You don't have a streamer page.");
  return {
    streamerId: page.id,
    ...(await changeBlock(env, { id: ownerId, admin: false }, page.id, input, "page", now)),
  };
}

/** An admin blocks or unblocks an account on any page, from the report queue. */
export async function adminBlock(
  env: AppEnv,
  admin: AdminSession,
  streamerId: string,
  input: BlockActionInput,
  now = Date.now(),
): Promise<{ blocked: boolean; changed: boolean }> {
  if (!(await isAdmin(env, admin.viewer.id))) throw new HttpError(403, "Only administrators can do this.");
  return changeBlock(env, { id: admin.viewer.id, admin: true, stepUp: admin.stepUp }, streamerId, input, "report", now);
}

/** One page of the blocked accounts of the own page, newest first, and the cursor of the next page. */
export async function listPageBlocks(
  env: AppEnv,
  ownerId: string,
  cursor: string | null = null,
): Promise<{ blocks: PageBlock[]; next: string | null }> {
  const after = cursor === null ? null : BLOCK_CURSOR.exec(cursor);
  if (cursor !== null && after === null) throw new HttpError(400, "Invalid cursor.");
  const { results } = await env.DB.prepare(
    `SELECT b.user_id, b.created_at, b.reason, b.source, b.hidden, u.name, u.image, u.avatar_preset
      FROM page_blocks b JOIN streamers s ON s.id=b.streamer_id JOIN user u ON u.id=b.user_id
      WHERE s.owner_id=?1 AND (?2 IS NULL OR b.created_at < ?2 OR (b.created_at = ?2 AND b.user_id > ?3))
      ORDER BY b.created_at DESC, b.user_id LIMIT ?4`,
  )
    .bind(ownerId, after ? Number(after[1]) : null, after ? after[2] : null, BLOCK_PAGE_SIZE + 1)
    .all<{
      user_id: string;
      created_at: number;
      reason: string;
      source: PageBlock["source"];
      hidden: number;
      name: string;
      image: string | null;
      avatar_preset: number | null;
    }>();
  const blocks = results.slice(0, BLOCK_PAGE_SIZE).map(
    (row): PageBlock => ({
      userId: row.user_id,
      name: row.name,
      avatar: picture(row.user_id, row.image),
      avatarPreset: preset(row.avatar_preset),
      reason: row.reason,
      source: row.source,
      createdAt: row.created_at,
      hidden: row.hidden === 1,
    }),
  );
  const last = blocks.at(-1);
  return { blocks, next: results.length > BLOCK_PAGE_SIZE && last ? `${last.createdAt}.${last.userId}` : null };
}

/**
 * An admin restricts an account site-wide, or lifts the restriction. The pages of the account do not change. A
 * repeated action returns 409.
 */
export async function changeRestriction(
  env: AppEnv,
  admin: AdminSession,
  targetId: string,
  input: RestrictionInput,
  now = Date.now(),
): Promise<{ restricted: boolean }> {
  const value = parsed(restrictionSchema, input);
  parsed(userId, targetId);
  if (!(await isAdmin(env, admin.viewer.id))) throw new HttpError(403, "Only administrators can do this.");
  const restrict = value.action === "restrict";
  if (restrict) await checkTarget(env, admin.viewer.id, targetId, null);
  const [result] = await env.DB.batch([
    restrict
      ? env.DB.prepare(
          `INSERT INTO account_restrictions (user_id,reason,created_at,created_by) VALUES (?,?,?,?)
            ON CONFLICT(user_id) DO NOTHING`,
        ).bind(targetId, value.reason, now, admin.viewer.id)
      : env.DB.prepare("DELETE FROM account_restrictions WHERE user_id=?").bind(targetId),
    auditStatement(
      env,
      {
        targetKind: "user",
        targetId,
        action: restrict ? "account_restricted" : "account_unrestricted",
        reason: restrict ? value.reason : "",
        note: value.note,
        actorId: admin.viewer.id,
        metadata: { stepUp: admin.stepUp },
        createdAt: now,
      },
      { afterChange: true },
    ),
  ]);
  if (result.meta.changes === 0)
    throw new HttpError(
      409,
      restrict ? "This account is already restricted." : "This account is not restricted.",
      "status_changed",
    );
  return { restricted: restrict };
}

/**
 * Page blocks of an account (without the private reason of the owner), its restriction, and its own posts that wait
 * for review by a page owner (docs/moderation.md#ai-review), for the data export. The held text is the account's own;
 * the reason of the hold is not.
 */
export interface ModerationExport {
  restriction: { reason: string; createdAt: string } | null;
  pageBlocks: { streamerHandle: string; createdAt: string }[];
  heldPosts: { id: string; kind: HeldKind; streamerHandle: string; text: HeldText; createdAt: string }[];
}

export async function exportModeration(env: AppEnv, userId: string): Promise<ModerationExport> {
  const [restriction, blocks, held] = await env.DB.batch([
    env.DB.prepare("SELECT reason, created_at FROM account_restrictions WHERE user_id=?").bind(userId),
    env.DB.prepare(
      "SELECT s.handle, b.created_at FROM page_blocks b JOIN streamers s ON s.id=b.streamer_id WHERE b.user_id=? ORDER BY b.created_at",
    ).bind(userId),
    env.DB.prepare(
      "SELECT h.id, h.kind, s.handle, h.payload, h.created_at FROM held_posts h JOIN streamers s ON s.id=h.streamer_id WHERE h.author_id=? ORDER BY h.created_at, h.id",
    ).bind(userId),
  ]);
  const row = restriction.results[0] as { reason: string; created_at: number } | undefined;
  return {
    restriction: row ? { reason: row.reason, createdAt: new Date(row.created_at).toISOString() } : null,
    pageBlocks: (blocks.results as { handle: string; created_at: number }[]).map((block) => ({
      streamerHandle: block.handle,
      createdAt: new Date(block.created_at).toISOString(),
    })),
    heldPosts: (
      held.results as { id: string; kind: HeldKind; handle: string; payload: string; created_at: number }[]
    ).map((row) => ({
      id: row.id,
      kind: row.kind,
      streamerHandle: row.handle,
      text: heldText(row.kind, row.payload),
      createdAt: new Date(row.created_at).toISOString(),
    })),
  };
}

import { z } from "zod";
import { MASH_PHASES } from "../../db/enums";
import type { MashPhase, MashState } from "../types";
import { HttpError } from "./http.server";

// Exclude finished Mash Battles from Auto: entries retain NULL `ends_at` and `revealed=0`, so inspect
// `entry_mash`. Setup/countdown/live count as open; `now` is SQL milliseconds. `entry` is the entries alias.
export function notFinishedBattle(now: string, entry = "entries"): string {
  return `NOT EXISTS (SELECT 1 FROM entry_mash m WHERE m.entry_id=${entry}.id
    AND (m.phase='finished' OR (m.ends_at IS NOT NULL AND m.ends_at <= ${now})))`;
}

// JSON `mash` column for entry alias `e`, or NULL. Battles keep entry kind `choice`; totals come from
// `mash_taps`, with unflushed live totals overlaid.
export const MASH_COLUMN = `(SELECT json_object('durationS',m.duration_s,'phase',m.phase,'startsAt',m.starts_at,
    'endsAt',m.ends_at,'winner',m.winner,
    'totals',json((SELECT json_group_array(json_object('side',t.side,'taps',t.taps)) FROM
      (SELECT side,sum(taps) AS taps FROM mash_taps x WHERE x.entry_id=e.id GROUP BY side) t)),
    'players',(SELECT count(*) FROM mash_taps x WHERE x.entry_id=e.id AND x.taps>0),
    'assisted',(SELECT count(*) FROM mash_taps x WHERE x.entry_id=e.id AND x.assisted_taps>0))
  FROM entry_mash m WHERE m.entry_id=e.id) AS mash`;

const count = z.number().int().nonnegative();
const time = z.number().int().nullable();
const mashSchema = z.object({
  durationS: z.number().int().min(10).max(120),
  phase: z.enum(MASH_PHASES),
  startsAt: time,
  endsAt: time,
  winner: z.number().int().min(-1).max(3).nullable(),
  totals: z.array(z.object({ side: z.number().int().min(0).max(3), taps: count })).max(4),
  players: count,
  assisted: count,
});

// Reject malformed stored Mash data before sending it to clients.
export function mashValue(raw: string | null | undefined, sides: number): MashState | null {
  if (raw === null || raw === undefined) return null;
  const parsed = mashSchema.parse(JSON.parse(raw));
  const totals: number[] = Array.from(
    { length: sides },
    (_: unknown, side: number): number => parsed.totals.find((row) => row.side === side)?.taps ?? 0,
  );
  return { ...parsed, totals };
}

// Rows that the live room reads for a battle, its stored taps and its tap journal.
export type BattleRow = {
  duration_s: number;
  phase: MashPhase;
  starts_at: number | null;
  ends_at: number | null;
  options: string;
  status: string;
};

export type TapRow = { user_id: string; side: number; taps: number; assisted_taps: number };
export type JournalRow = { user_id: string; side: number; taps: number; assisted: number };

/**
 * The vote of the page owner. The owner runs the polls of the page and sees each count as it runs, so the owner does
 * not vote in them. A Mash Battle is a game: there the owner picks a side as each player does.
 */
export async function assertBattle(db: D1Database, entryId: string): Promise<void> {
  const battle = await db.prepare("SELECT 1 FROM entry_mash WHERE entry_id=?").bind(entryId).first();
  if (!battle) throw new HttpError(403, "The streamer does not vote in the polls of the page.");
}

// The side of a player in a Mash Battle: the vote. A blocked or restricted account has no side, so its taps do not
// count (docs/moderation.md).
export const SIDE_SQL = `SELECT choice FROM entry_votes v WHERE v.entry_id=?1 AND v.user_id=?2
  AND NOT EXISTS(SELECT 1 FROM account_restrictions r WHERE r.user_id=?2)
  AND NOT EXISTS(SELECT 1 FROM page_blocks b JOIN entries e ON e.streamer_id=b.streamer_id WHERE e.id=?1 AND b.user_id=?2)`;
// Read the side of a player again after this interval: a page block or a restriction can start during a battle.
export const SIDE_RECHECK_MS = 5_000;

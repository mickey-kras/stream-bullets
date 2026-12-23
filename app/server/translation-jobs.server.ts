import { waitUntil } from "cloudflare:workers";
import { LOCALES } from "../../db/enums";
import type { AppEnv } from "../env";
import type { Locale } from "../i18n";
import { translateEntry } from "./entry-translation.server";
import { translatePendingPages } from "./page-translation.server";
import { inTurn } from "./sequence";
import { DAY_STARTS_KEY, startsToday, translateComment } from "./translation.server";

// The cron trigger of the translation run. See cloudflare.config.ts.
export const TRANSLATION_CRON = "*/10 * * * *";
// The items of each kind that one run translates to English. One item starts the model at most one time, and each
// start has 5 or 6 database statements. D1 permits 1000 statements in one run of the Worker.
export const TRANSLATION_BATCH = 4;
/** Each post and page text gets this language at once. A reader gets the other languages on request. */
export const POST_LOCALE: Locale = "en";
/**
 * The end-of-day fill brings the model starts of a UTC day up to this count, so the free Workers AI allowance of
 * the day (10,000 neurons, at about 13 neurons for each start) is not left unused. Starts that readers asked for
 * count first.
 */
export const DAILY_FILL_STARTS = 700;
/** The fill runs from this UTC hour to the end of the UTC day, when Workers AI starts a new free allowance. */
export const FILL_FROM_HOUR = 20;
/** The starts of one fill run, inside the 1000 database statements of one run of the Worker. */
export const FILL_RUN_STARTS = 100;

type Kind = "comment" | "entry";

const MISSING: Readonly<Record<Kind, string>> = {
  comment: `SELECT c.id FROM entry_comments c WHERE c.removed_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM comment_translations t WHERE t.comment_id=c.id AND t.locale=?1)
    ORDER BY COALESCE(c.edited_at, c.created_at) DESC LIMIT ?2`,
  entry: `SELECT e.id FROM entries e
    WHERE NOT EXISTS (SELECT 1 FROM entry_translations t WHERE t.entry_id=e.id AND t.locale=?1)
    ORDER BY e.created_at DESC LIMIT ?2`,
};

/** The newest items of `kind` without a stored result for `locale`. */
async function missing(env: AppEnv, kind: Kind, locale: Locale, limit: number): Promise<string[]> {
  if (limit <= 0) return [];
  const { results } = await env.DB.prepare(MISSING[kind]).bind(locale, limit).all<{ id: string }>();
  return results.map((row: { id: string }): string => row.id);
}

/** `payer` is the account whose daily limit counts the start, or null for the cron trigger. */
function translate(
  env: AppEnv,
  kind: Kind,
  id: string,
  locale: Locale,
  now: number,
  payer: string | null = null,
): Promise<unknown> {
  return kind === "comment"
    ? translateComment(env, id, null, locale, now, undefined, payer)
    : translateEntry(env, id, null, locale, now, undefined, payer);
}

/** The items that a run sent to the model (one start each at most), and the starts that failed. */
interface Run {
  starts: number;
  failed: number;
}

/**
 * Translates comments, entries and page texts without a result for `locale`, newest first. One item starts at most
 * one model. With `each`, each kind takes up to `limit` items; without it, all kinds together take `limit` at most.
 */
async function runLocale(env: AppEnv, locale: Locale, limit: number, now: number, each: boolean): Promise<Run> {
  const comments: string[] = await missing(env, "comment", locale, limit);
  const entries: string[] = await missing(env, "entry", locale, each ? limit : limit - comments.length);
  const left: number = each ? limit : limit - comments.length - entries.length;
  const work: Promise<unknown>[] = [
    ...comments.map((id: string): Promise<unknown> => translate(env, "comment", id, locale, now)),
    ...entries.map((id: string): Promise<unknown> => translate(env, "entry", id, locale, now)),
  ];
  const results = await Promise.allSettled(work);
  const failed: number = results.filter((result): boolean => result.status === "rejected").length;
  const pages = left > 0 ? await translatePendingPages(env, now, [locale], left) : { starts: 0, failed: 0 };
  return { starts: work.length + pages.starts, failed: failed + pages.failed };
}

/**
 * The site languages other than POST_LOCALE, the language that most accounts chose first. A language that no
 * account chose comes after them, in the order of LOCALES.
 */
export async function localesByReaders(env: AppEnv): Promise<Locale[]> {
  const { results } = await env.DB.prepare(
    "SELECT locale, COUNT(*) AS n FROM user WHERE locale IS NOT NULL GROUP BY locale",
  ).all<{ locale: string; n: number }>();
  const readers = new Map<string, number>(results.map((row): [string, number] => [row.locale, row.n]));
  return LOCALES.filter((locale: Locale): boolean => locale !== POST_LOCALE).sort(
    (a: Locale, b: Locale): number =>
      (readers.get(b) ?? 0) - (readers.get(a) ?? 0) || LOCALES.indexOf(a) - LOCALES.indexOf(b),
  );
}

/** The starts that this run of the end-of-day fill may use. Zero before FILL_FROM_HOUR. */
export async function fillBudget(env: AppEnv, now: number): Promise<number> {
  if (new Date(now).getUTCHours() < FILL_FROM_HOUR) return 0;
  const used: number = await startsToday(env, DAY_STARTS_KEY, now);
  return Math.max(0, Math.min(FILL_RUN_STARTS, DAILY_FILL_STARTS - used));
}

/**
 * The run of the cron trigger. It first translates to POST_LOCALE the newest items and page texts that have no
 * result for it: content from before this rule, and a start that failed after a post. At the end of the UTC day it
 * then spends the rest of the day's budget on the other languages, the language of the most readers first, the
 * newest items first. Gives the number of items that it translated. Throws when most starts failed.
 */
export async function translatePending(env: AppEnv, now: number, limit: number = TRANSLATION_BATCH): Promise<number> {
  if (!env.AI) return 0;
  const runs: Run[] = [await runLocale(env, POST_LOCALE, limit, now, true)];
  let budget: number = await fillBudget(env, now);
  // One language after the other: the starts of a language reduce the budget of the next one.
  const fills = inTurn(
    budget > 0 ? await localesByReaders(env) : [],
    (locale: Locale): Promise<Run> => runLocale(env, locale, budget, now, false),
  );
  for await (const run of fills) {
    budget -= run.starts;
    runs.push(run);
    if (budget <= 0) break;
  }
  const starts: number = runs.reduce((sum: number, run: Run): number => sum + run.starts, 0);
  const failed: number = runs.reduce((sum: number, run: Run): number => sum + run.failed, 0);
  // A text in a site language needs no model for that language, so a run with a failed model has some results.
  if (failed * 2 > starts) throw new Error(`${failed} of ${starts} translation starts failed.`);
  return starts;
}

/**
 * Translates one comment or entry that `author` posted or edited to POST_LOCALE. The start counts against the
 * author's daily limit, so repeated edits cannot spend the model starts of the whole site. A failure, also at that
 * limit, leaves a new item for the next run of the cron trigger.
 */
export async function translateItem(env: AppEnv, kind: Kind, id: string, now: number, author: string): Promise<void> {
  if (!env.AI) return;
  await Promise.allSettled([translate(env, kind, id, POST_LOCALE, now, author)]);
}

/** Starts the translation of the content that `author` posted or edited to POST_LOCALE, after the response. */
export function translateAfterPost(env: AppEnv, kind: Kind, id: string, author: string): void {
  if (env.AI) waitUntil(translateItem(env, kind, id, Date.now(), author));
}

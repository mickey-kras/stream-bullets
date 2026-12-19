import { z } from "zod";
import { LOCALES } from "../../db/enums";
import type { AppEnv } from "../env";
import type { Locale } from "../i18n";
import { loadLanguageDetector, readsOriginal, sourceLanguage } from "../lib/text-language";
import type { Comment, Entry, EntryText, ReportItem, ReportTargetKind, ReportTranslation } from "../types";
import { requireAdmin } from "./access.server";
import { mapLimit } from "./concurrency";
import { getEntry } from "./data.server";
import { attachEntryTranslations, translateEntry } from "./entry-translation.server";
import { HttpError } from "./http.server";
import { clip } from "./reports.server";
import {
  attachTranslations,
  needsTranslation,
  reserveStart,
  sha256,
  translateComment,
  translateText,
} from "./translation.server";

// Report snapshots in the language of the admin (docs/moderation.md#report-translations). When the reported topic,
// poll or comment still has the text of the snapshot, the stored translation of that content is used. Otherwise
// the snapshot is translated and kept in `report_translations` for 30 days.

export const REPORT_TRANSLATION_RETENTION_MS = 30 * 86_400_000;
// The reported items that read their stored translations at once.
const TRANSLATION_READS = 4;

export const reportTranslationSchema = z
  .object({
    targetKind: z.enum(["entry", "comment"]),
    targetId: z.uuid(),
    // The report whose snapshot the card shows. Without it, the newest report of the item.
    reportId: z.string().min(1).max(64).optional(),
    locale: z.enum(LOCALES),
  })
  .strict();
export type ReportTranslationInput = z.input<typeof reportTranslationSchema>;

// Cron removes old cached translations of report snapshots.
export function pruneReportTranslations(env: AppEnv, now: number): D1PreparedStatement {
  return env.DB.prepare(
    "DELETE FROM report_translations WHERE rowid IN (SELECT rowid FROM report_translations WHERE created_at < ? LIMIT 5000)",
  ).bind(now - REPORT_TRANSLATION_RETENTION_MS);
}

/** The snapshot text of a topic or poll, as `submitReport` copies it. */
export function entrySnapshot(entry: Pick<Entry, "kind"> & EntryText): string {
  let text: string = entry.title;
  if (entry.body !== "") text += `\n\n${entry.body}`;
  if (entry.kind !== "topic") text += `\n\nOptions: ${entry.options.join(" · ")}`;
  return clip(text);
}

interface Snapshot {
  kind: ReportTargetKind;
  id: string;
  text: string;
  authorId: string | null;
}

// The reported content when it still has the text of the snapshot. Null when it changed or is gone.
type Live =
  | { kind: "entry"; entry: Entry }
  | { kind: "comment"; comment: Pick<Comment, "id" | "text" | "mentions" | "translation"> };

async function liveContent(env: AppEnv, snapshot: Snapshot): Promise<Live | null> {
  if (snapshot.kind === "entry") {
    const entry: Entry | null = await getEntry(env, snapshot.id, null);
    return entry && entrySnapshot(entry) === snapshot.text ? { kind: "entry", entry } : null;
  }
  const row = await env.DB.prepare("SELECT text FROM entry_comments WHERE id=? AND removed_at IS NULL")
    .bind(snapshot.id)
    .first<{ text: string }>();
  if (row === null || clip(row.text) !== snapshot.text) return null;
  const { results: mentions } = await env.DB.prepare(
    'SELECT user_id AS userId, start, "end" FROM comment_mentions WHERE comment_id=?',
  )
    .bind(snapshot.id)
    .all<{ userId: string; start: number; end: number }>();
  return { kind: "comment", comment: { id: snapshot.id, text: row.text, mentions } };
}

/**
 * The translation of live content that had the text of the snapshot. The translation checks that text again, so an
 * edit in between gives undefined (409), and the caller translates the snapshot itself.
 */
async function translateLive(
  env: AppEnv,
  live: Live,
  adminId: string,
  locale: Locale,
  now: number,
): Promise<ReportTranslation | null | undefined> {
  try {
    if (live.kind === "comment")
      return fromComment(await translateComment(env, live.comment.id, adminId, locale, now, live.comment.text));
    const { title, body, options } = live.entry;
    return fromEntry(
      live.entry,
      await translateEntry(env, live.entry.id, adminId, locale, now, { title, body, options }),
    );
  } catch (error: unknown) {
    if (error instanceof HttpError && error.status === 409) return undefined;
    throw error;
  }
}

function fromEntry(entry: Entry, text: EntryText | null): ReportTranslation | null {
  if (!text) return null;
  const value: ReportTranslation = { text: entrySnapshot({ ...text, kind: entry.kind }) };
  return text.from ? { ...value, from: text.from } : value;
}

function fromComment(text: { text: string; from?: Locale } | null | undefined): ReportTranslation | null {
  if (!text) return null;
  return text.from ? { text: clip(text.text), from: text.from } : { text: clip(text.text) };
}

// A stored translation of the snapshot. Undefined when none is stored.
async function storedSnapshot(
  env: AppEnv,
  snapshot: Snapshot,
  locale: Locale,
): Promise<ReportTranslation | null | undefined> {
  const row = await env.DB.prepare("SELECT text FROM report_translations WHERE source_hash=? AND locale=?")
    .bind(await sha256(snapshot.text), locale)
    .first<{ text: string | null }>();
  if (!row) return undefined;
  if (row.text === null) return null;
  const from: Locale | undefined = sourceLanguage(snapshot.text);
  return from ? { text: row.text, from } : { text: row.text };
}

/**
 * The stored translation of one snapshot, without a model start. Null: no translation is necessary. Undefined: none
 * is stored; `translateReport` can make one.
 */
async function storedTranslation(
  env: AppEnv,
  snapshot: Snapshot,
  locale: Locale,
  keep: readonly Locale[],
): Promise<ReportTranslation | null | undefined> {
  // Without an author, the snapshot is the placeholder of a deleted account.
  if (snapshot.authorId === null || readsOriginal(keep, snapshot.text)) return null;
  if (!needsTranslation(snapshot.text, locale)) return null;
  const live: Live | null = await liveContent(env, snapshot);
  if (live?.kind === "entry") {
    await attachEntryTranslations(env, [live.entry], locale);
    if (live.entry.translation !== undefined) return fromEntry(live.entry, live.entry.translation);
  } else if (live?.kind === "comment") {
    await attachTranslations(env, [live.comment], locale);
    if (live.comment.translation !== undefined) return fromComment(live.comment.translation);
  }
  return storedSnapshot(env, snapshot, locale);
}

/** Puts the stored translation for `locale` on each reported item. Items without one stay as they are. */
export async function attachReportTranslations(
  env: AppEnv,
  items: ReportItem[],
  locale: Locale,
  keep: readonly Locale[],
): Promise<void> {
  if (items.length === 0) return;
  await loadLanguageDetector();
  // Each item reads its own rows, a few at once.
  await mapLimit(items, TRANSLATION_READS, async (item: ReportItem): Promise<void> => {
    const translation = await storedTranslation(
      env,
      { kind: item.targetKind, id: item.targetId, text: item.snapshot, authorId: item.author?.id ?? null },
      locale,
      keep,
    );
    if (translation !== undefined) item.translation = translation;
  });
}

/**
 * The translation of the snapshot that the card shows (the report `reportId`, or else the newest report). A stored result starts no model. A new
 * one counts toward the daily limits of the admin and of the site.
 */
export async function translateReport(
  env: AppEnv,
  adminId: string,
  input: ReportTranslationInput,
  keep: readonly Locale[],
  now = Date.now(),
): Promise<ReportTranslation | null> {
  const value = reportTranslationSchema.safeParse(input);
  if (!value.success) throw new HttpError(400, "Invalid translation request.");
  await requireAdmin(env, adminId);
  const { targetKind, targetId, reportId, locale } = value.data;
  const row = await env.DB.prepare(
    `SELECT snapshot, target_author_id FROM content_reports WHERE target_kind=?1 AND target_id=?2
      AND (?3 IS NULL OR id=?3) ORDER BY created_at DESC, id DESC LIMIT 1`,
  )
    .bind(targetKind, targetId, reportId ?? null)
    .first<{ snapshot: string; target_author_id: string | null }>();
  if (!row) throw new HttpError(404, "Report not found.");
  await loadLanguageDetector();
  const snapshot: Snapshot = { kind: targetKind, id: targetId, text: row.snapshot, authorId: row.target_author_id };
  const stored = await storedTranslation(env, snapshot, locale, keep);
  if (stored !== undefined) return stored;
  if (!env.AI) throw new HttpError(503, "Translation is not available.");
  // The content still has the text of the snapshot: its own stored translation serves the readers of the page too.
  const live: Live | null = await liveContent(env, snapshot);
  if (live) {
    const translated = await translateLive(env, live, adminId, locale, now);
    if (translated !== undefined) return translated;
  }
  const hash: string = await sha256(snapshot.text);
  await reserveStart(env, adminId, `report:${hash}`, locale, hash, now);
  // If the model fails, the reservation stays in the daily count and opens again after one minute.
  const text: string | null = await translateText(env.AI, locale, snapshot.text);
  await env.DB.prepare(
    `INSERT INTO report_translations (source_hash, locale, author_id, text, created_at) VALUES (?,?,?,?,?)
      ON CONFLICT(source_hash, locale) DO UPDATE SET text=excluded.text, created_at=excluded.created_at`,
  )
    .bind(hash, locale, snapshot.authorId, text, now)
    .run();
  if (text === null) return null;
  const from: Locale | undefined = sourceLanguage(snapshot.text);
  return from ? { text, from } : { text };
}

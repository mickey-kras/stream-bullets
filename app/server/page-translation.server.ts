import { waitUntil } from "cloudflare:workers";
import { z } from "zod";
import { LOCALES } from "../../db/enums";
import { loadLanguageDetector, readsOriginal } from "../lib/text-language";
import type { AppEnv } from "../env";
import type { Locale } from "../i18n";
import type { CommunityCard, EntryText, EventTopic, StreamEvent, Streamer } from "../types";
import { entryNeedsTranslation, translatedTitles, translateParts } from "./entry-translation.server";
import { inTurn } from "./sequence";
import { needsTranslation, reserveStart, sha256, translateText } from "./translation.server";

// The texts of one page that one cron run translates. One text starts the model for each site language. The
// batch is small: the work for comments, entries and pages in one day must stay below the daily limit of starts.
export const PAGE_TEXT_BATCH = 1;
// The pages that one cron run examines.
export const PAGE_BATCH = 2;
// The texts that the server translates after one save. A save of the cards can change 8 texts.
const SAVE_BATCH = 8;

type Kind = "about" | "card" | "event";

const storedText = z.object({ title: z.string(), body: z.string(), options: z.array(z.string()) });

function cardText(card: { title: string; body: string; buttonLabel: string | null }): EntryText {
  return { title: card.title, body: card.body, options: card.buttonLabel ? [card.buttonLabel] : [] };
}

function eventText(event: { title: string; notes: string }): EntryText {
  return { title: event.title, body: event.notes, options: [] };
}

function aboutText(about: string): EntryText {
  return { title: "", body: about, options: [] };
}

function textHash(kind: Kind, text: EntryText): Promise<string> {
  return sha256(JSON.stringify([kind, text.title, text.body, text.options]));
}

// A scheduled stream from an unlisted YouTube broadcast: its title does not go to AI translation, and its stored
// results go at the next translation of the page.
const LISTED_EVENT =
  "NOT EXISTS (SELECT 1 FROM stream_event_sources x WHERE x.event_id=stream_events.id AND x.unlisted=1)";

// The texts that the page has now, by their hash. Equal cards are one text. Streams of one series are one text.
async function pageTexts(env: AppEnv, streamerId: string): Promise<Map<string, { kind: Kind; text: EntryText }>> {
  const [page, cards, events] = await env.DB.batch<Record<string, string | null>>([
    env.DB.prepare("SELECT about FROM streamers WHERE id=?").bind(streamerId),
    env.DB.prepare(
      'SELECT DISTINCT title, body, button_label AS "buttonLabel" FROM community_cards WHERE streamer_id=?',
    ).bind(streamerId),
    env.DB.prepare(`SELECT DISTINCT title, notes FROM stream_events WHERE streamer_id=? AND ${LISTED_EVENT}`).bind(
      streamerId,
    ),
  ]);
  const about: string = page.results[0]?.about ?? "";
  const all: { kind: Kind; text: EntryText }[] = [
    ...(about ? [{ kind: "about" as const, text: aboutText(about) }] : []),
    ...cards.results.map((row) => ({
      kind: "card" as const,
      text: cardText({ title: row.title ?? "", body: row.body ?? "", buttonLabel: row.buttonLabel }),
    })),
    ...events.results.map((row) => ({
      kind: "event" as const,
      text: eventText({ title: row.title ?? "", notes: row.notes ?? "" }),
    })),
  ];
  const hashes: string[] = await Promise.all(all.map((item): Promise<string> => textHash(item.kind, item.text)));
  return new Map<string, { kind: Kind; text: EntryText }>(
    all.map((item, index: number): [string, { kind: Kind; text: EntryText }] => [hashes[index], item]),
  );
}

// Starts the model one time for a text and a locale, and stores the result, also "no translation".
async function translateOne(
  env: AppEnv,
  ai: Ai,
  streamerId: string,
  item: { hash: string; kind: Kind; text: EntryText },
  locale: Locale,
  now: number,
): Promise<void> {
  const { hash, kind, text } = item;
  let value: EntryText | null = null;
  // Text without letters, and text in the language of the reader, has no translation and starts no model.
  if (kind === "about" ? needsTranslation(text.body, locale) : entryNeedsTranslation(text, locale)) {
    await reserveStart(env, null, streamerId, locale, hash, now);
    if (kind === "about") {
      const about: string | null = await translateText(ai, locale, text.body);
      value = about === null ? null : aboutText(about);
    } else value = await translateParts(ai, locale, text);
  }
  await env.DB.prepare(
    `INSERT INTO page_translations (streamer_id, source_hash, locale, value, created_at)
      VALUES (?,?,?,?,?) ON CONFLICT(streamer_id, source_hash, locale) DO NOTHING`,
  )
    .bind(streamerId, hash, locale, value && JSON.stringify(value), now)
    .run();
}

/**
 * Translates the About text, the Community cards and the scheduled streams of one page to `locales`.
 * It first deletes the stored results of text that the page no longer has. It then translates `limit` texts at
 * most. A stored result starts no model. Gives the number of starts and the number of failed starts.
 */
export async function translatePage(
  env: AppEnv,
  streamerId: string,
  now: number,
  limit: number,
  locales: readonly Locale[] = LOCALES,
): Promise<{ starts: number; failed: number }> {
  const texts = await pageTexts(env, streamerId);
  await env.DB.prepare(
    "DELETE FROM page_translations WHERE streamer_id=? AND source_hash NOT IN (SELECT value FROM json_each(?))",
  )
    .bind(streamerId, JSON.stringify([...texts.keys()]))
    .run();
  const ai: Ai | undefined = env.AI;
  if (!ai) return { starts: 0, failed: 0 };
  await loadLanguageDetector();
  const { results } = await env.DB.prepare("SELECT source_hash, locale FROM page_translations WHERE streamer_id=?")
    .bind(streamerId)
    .all<{ source_hash: string; locale: string }>();
  const done = new Set<string>(results.map((row): string => `${row.source_hash}:${row.locale}`));
  const work: Promise<void>[] = [...texts]
    .map(([hash, item]) => ({
      hash,
      ...item,
      locales: locales.filter((locale: Locale): boolean => !done.has(`${hash}:${locale}`)),
    }))
    .filter((item): boolean => item.locales.length > 0)
    .slice(0, limit)
    .flatMap((item) => item.locales.map((locale: Locale) => translateOne(env, ai, streamerId, item, locale, now)));
  const settled = await Promise.allSettled(work);
  return { starts: work.length, failed: settled.filter((result): boolean => result.status === "rejected").length };
}

/**
 * Translates pages that do not have a stored result for each text and each of `locales`. The pages are in random
 * order, so a text that fails each time does not stop the other pages. Each run also examines one more page
 * that has stored results. The hourly job deletes old streams, and their results can make the count of a page
 * complete while a text has no result. The examination deletes these results.
 */
export async function translatePendingPages(
  env: AppEnv,
  now: number,
  locales: readonly Locale[] = LOCALES,
  maxStarts: number = Infinity,
): Promise<{ starts: number; failed: number }> {
  const { results } = await env.DB.prepare(
    `SELECT id FROM (SELECT s.id FROM streamers s
      WHERE (SELECT COUNT(*) FROM page_translations t
        WHERE t.streamer_id=s.id AND t.locale IN (SELECT value FROM json_each(?3))) < ?1 * (
        (s.about != '')
        + (SELECT COUNT(*) FROM (SELECT DISTINCT title, body, button_label FROM community_cards WHERE streamer_id=s.id))
        + (SELECT COUNT(*) FROM (SELECT DISTINCT title, notes FROM stream_events
          WHERE streamer_id=s.id AND ${LISTED_EVENT})))
      ORDER BY random() LIMIT ?2)
      UNION
      SELECT id FROM (SELECT DISTINCT streamer_id AS id FROM page_translations ORDER BY random() LIMIT 1)`,
  )
    .bind(locales.length, PAGE_BATCH, JSON.stringify(locales))
    .all<{ id: string }>();
  const total = { starts: 0, failed: 0 };
  // One text starts the model at most one time for each locale.
  const texts = (): number => Math.min(PAGE_TEXT_BATCH, Math.floor((maxStarts - total.starts) / locales.length));
  if (texts() <= 0) return total;
  // One page after the other: the starts of a page reduce the texts that the next page may translate.
  const runs = inTurn(results, (page: { id: string }) => translatePage(env, page.id, now, texts(), locales));
  for await (const result of runs) {
    total.starts += result.starts;
    total.failed += result.failed;
    if (texts() <= 0) break;
  }
  return total;
}

/**
 * Starts the English translation of the text of a page after its owner saved it, after the response. The other
 * languages come from the end-of-day run (app/server/translation-jobs.server.ts).
 */
export function translatePageAfterSave(env: AppEnv, streamerId: string): void {
  waitUntil(translatePage(env, streamerId, Date.now(), SAVE_BATCH, ["en"]));
}

async function storedFor(
  env: AppEnv,
  streamerIds: readonly string[],
  locale: Locale,
): Promise<Map<string, EntryText | null>> {
  const { results } = await env.DB.prepare(
    `SELECT streamer_id, source_hash, value FROM page_translations
      WHERE locale=? AND streamer_id IN (SELECT value FROM json_each(?))`,
  )
    .bind(locale, JSON.stringify(streamerIds))
    .all<{ streamer_id: string; source_hash: string; value: string | null }>();
  return new Map<string, EntryText | null>(
    results.map((row): [string, EntryText | null] => [
      `${row.streamer_id}:${row.source_hash}`,
      row.value === null ? null : storedText.parse(JSON.parse(row.value)),
    ]),
  );
}

/**
 * Puts the stored translation of the About text for `locale` on each page. A text in the languages `keep`, which
 * the reader reads, shows in its original text.
 */
export async function attachAboutTranslations(
  env: AppEnv,
  streamers: readonly Streamer[],
  locale: Locale,
  keep: readonly Locale[] = [],
  stored?: Map<string, EntryText | null>,
): Promise<void> {
  const pages: Streamer[] = streamers.filter((streamer: Streamer): boolean => streamer.about !== "");
  if (pages.length === 0) return;
  if (keep.length > 0) await loadLanguageDetector();
  const rows =
    stored ??
    (await storedFor(
      env,
      pages.map((page: Streamer): string => page.id),
      locale,
    ));
  const hashes: string[] = await Promise.all(
    pages.map((page: Streamer): Promise<string> => textHash("about", aboutText(page.about))),
  );
  for (const [index, page] of pages.entries()) {
    const text = rows.get(`${page.id}:${hashes[index]}`);
    if (readsOriginal(keep, page.about)) page.aboutTranslation = null;
    else if (text !== undefined) page.aboutTranslation = text?.body ?? null;
  }
}

// Linked topics and the owner's picker use entry translations, independent of page translations.
async function attachTopicTitles(
  env: AppEnv,
  topics: readonly EventTopic[],
  locale: Locale,
  keep: readonly Locale[],
): Promise<void> {
  const ids = new Set(topics.map((topic: EventTopic) => topic.id));
  const titles = await translatedTitles(env, [...ids], locale, keep);
  for (const topic of topics) topic.title = titles[topic.id] ?? topic.title;
}

/**
 * Puts the stored translations for `locale` on the About text, the cards and the streams of one page. An item
 * without a stored result, or in the languages `keep` that the reader reads, stays as it is.
 */
export async function attachPageTranslations(
  env: AppEnv,
  streamer: Streamer,
  locale: Locale,
  cards: readonly CommunityCard[] | null,
  events: readonly (StreamEvent | null)[],
  keep: readonly Locale[] = [],
  topicChoices: readonly EventTopic[] = [],
): Promise<void> {
  const topics = [...topicChoices, ...events.flatMap((event) => event?.topics ?? [])];
  const [stored] = await Promise.all([
    storedFor(env, [streamer.id], locale),
    attachTopicTitles(env, topics, locale, keep),
  ]);
  if (stored.size === 0) return;
  // The cards and the streams need the detector also when the About text is empty.
  if (keep.length > 0) await loadLanguageDetector();
  await attachAboutTranslations(env, [streamer], locale, keep, stored);
  const pageCards: readonly CommunityCard[] = cards ?? [];
  // Streams of one series have the same text, so the page computes each hash one time.
  const eventHashes = new Map<string, Promise<string>>();
  const eventHash = (event: StreamEvent): Promise<string> => {
    const key: string = JSON.stringify([event.title, event.notes]);
    const hash: Promise<string> = eventHashes.get(key) ?? textHash("event", eventText(event));
    eventHashes.set(key, hash);
    return hash;
  };
  const [cardHashes, streamHashes] = await Promise.all([
    Promise.all(pageCards.map((card: CommunityCard): Promise<string> => textHash("card", cardText(card)))),
    Promise.all(
      events.map(
        (event: StreamEvent | null): Promise<string | null> => (event ? eventHash(event) : Promise.resolve(null)),
      ),
    ),
  ]);
  for (const [index, card] of pageCards.entries()) {
    const text = stored.get(`${streamer.id}:${cardHashes[index]}`);
    if (text !== undefined && !readsOriginal(keep, card.title, card.body, card.buttonLabel ?? ""))
      card.translation = text && { title: text.title, body: text.body, buttonLabel: text.options[0] ?? null };
  }
  for (const [index, event] of events.entries()) {
    if (!event) continue;
    const text = stored.get(`${streamer.id}:${streamHashes[index]}`);
    if (text !== undefined && !readsOriginal(keep, event.title, event.notes))
      event.translation = text && { title: text.title, notes: text.body };
  }
}

/**
 * Gives `apply` the stored translation for `locale` of the title of each scheduled stream: the title, or null when
 * it needs none. A stream without a stored result, or in the languages `keep`, gets no call.
 */
export async function attachEventTitleTranslations(
  env: AppEnv,
  items: readonly { eventId: string; apply: (title: string | null) => void }[],
  locale: Locale,
  keep: readonly Locale[],
): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT id, streamer_id, title, notes FROM stream_events WHERE id IN (SELECT value FROM json_each(?))",
  )
    .bind(JSON.stringify(items.map((item) => item.eventId)))
    .all<{ id: string; streamer_id: string; title: string; notes: string }>();
  if (results.length === 0) return;
  if (keep.length > 0) await loadLanguageDetector();
  const stored = await storedFor(
    env,
    results.map((row) => row.streamer_id),
    locale,
  );
  const hashes: string[] = await Promise.all(results.map((row): Promise<string> => textHash("event", eventText(row))));
  for (const [index, row] of results.entries()) {
    const text = stored.get(`${row.streamer_id}:${hashes[index]}`);
    if (text === undefined || readsOriginal(keep, row.title, row.notes)) continue;
    for (const item of items) if (item.eventId === row.id) item.apply(text?.title ?? null);
  }
}

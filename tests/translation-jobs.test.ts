import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { LOCALES } from "../db/enums";
import type { AppEnv } from "../app/env";
import {
  DAILY_FILL_STARTS,
  fillBudget,
  FILL_FROM_HOUR,
  FILL_RUN_STARTS,
  localesByReaders,
  translateItem,
  translatePending,
} from "../app/server/translation-jobs.server";
import { ACCOUNT_DAILY_STARTS } from "../app/server/translation.server";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

vi.mock("cloudflare:workers", () => ({ waitUntil: vi.fn() }));
// These tests are about the job. Without the detector, text in Latin letters has no known language.
vi.mock("../app/lib/text-language", async (original) => ({
  ...(await original<typeof import("../app/lib/text-language")>()),
  loadLanguageDetector: vi.fn().mockResolvedValue(undefined),
}));

const NOW = 1_800_000_000_000;

interface Input {
  messages: { role: string; content: string }[];
}

let database: TestDatabase;
let env: AppEnv;
let run: Mock<(model: string, input: Input) => Promise<{ response: unknown }>>;
let entryId: string;

// A translation that has the name of the target language, so each language has a different text.
function answer(_model: string, input: Input): Promise<{ response: unknown }> {
  const [language] = input.messages[1].content.split("\n");
  const entry: boolean = input.messages[0].content.includes("topics and polls");
  const title: string = `Title in ${input.messages[0].content.split(" into ")[1]?.split(".")[0]}`;
  return Promise.resolve({
    response: entry ? { title, options: [], body: "" } : `ORIGINAL=de\n---\nText in ${language}`,
  });
}

async function count(table: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
  return row?.n ?? -1;
}

async function addComment(text: string): Promise<string> {
  const id: string = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES (?,?,'fan',?,1)")
    .bind(id, entryId, text)
    .run();
  return id;
}

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
});
afterAll(async (): Promise<void> => database.dispose());
beforeEach(async (): Promise<void> => {
  run = vi.fn(answer);
  entryId = crypto.randomUUID();
  env = {
    DB: database.db,
    AI: { run } as unknown as Ai,
    REQUEST_LIMITER: { limit: (): Promise<{ success: boolean }> => Promise.resolve({ success: false }) },
  } as unknown as AppEnv;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare("DELETE FROM translation_attempts"),
    env.DB.prepare("DELETE FROM app_rate_limits WHERE key LIKE 'translation%'"),
    ...["host", "fan"].map(
      (id: string): D1PreparedStatement =>
        env.DB.prepare("INSERT INTO user (id,name,email,created_at,updated_at) VALUES (?,?,?,1,1)").bind(
          id,
          id,
          `${id}@example.test`,
        ),
    ),
    env.DB.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host','Host')"),
    env.DB.prepare(
      "INSERT INTO entries (id,streamer_id,author_id,kind,title,created_at) VALUES (?,'page','host','topic','Ein Thema',1)",
    ).bind(entryId),
  ]);
});

describe("translation of new and old content", (): void => {
  it("translates new and old content to English only, with no account limit, and starts no model again", async (): Promise<void> => {
    await addComment("Hallo Welt");
    await addComment("Noch ein Kommentar");
    expect(await translatePending(env, NOW)).toBe(3);
    expect(await count("comment_translations")).toBe(2);
    expect(await count("entry_translations")).toBe(1);
    expect(run).toHaveBeenCalledTimes(3);
    const english = await env.DB.prepare("SELECT locale, title FROM entry_translations WHERE entry_id=?")
      .bind(entryId)
      .first();
    expect(english).toEqual({ locale: "en", title: "Title in English" });
    expect(await translatePending(env, NOW + 1)).toBe(0);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("translates an edited comment again", async (): Promise<void> => {
    const id: string = await addComment("Hallo Welt");
    await translatePending(env, NOW);
    run.mockClear();
    await env.DB.batch([
      env.DB.prepare("UPDATE entry_comments SET text='Neuer Text', edited_at=5 WHERE id=?").bind(id),
      env.DB.prepare("DELETE FROM comment_translations WHERE comment_id=?").bind(id),
    ]);
    expect(await translatePending(env, NOW + 120_000)).toBe(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("takes the newest items first, up to the limit", async (): Promise<void> => {
    await addComment("Alt");
    const newest: string = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES (?,?,'fan','Neu',9)",
    )
      .bind(newest, entryId)
      .run();
    await translatePending(env, NOW, 1);
    const rows = await env.DB.prepare("SELECT DISTINCT comment_id FROM comment_translations").all();
    expect(rows.results).toEqual([{ comment_id: newest }]);
  });

  it("leaves an item for the next run when the model fails", async (): Promise<void> => {
    await addComment("Hallo Welt");
    run.mockImplementation((model: string, input: Input) =>
      input.messages[0].content.includes("topics and polls")
        ? Promise.reject(new Error("model down"))
        : answer(model, input),
    );
    expect(await translatePending(env, NOW)).toBe(2);
    expect(await count("entry_translations")).toBe(0);
    run.mockImplementation(answer);
    expect(await translatePending(env, NOW + 120_000)).toBe(1);
    expect(await count("entry_translations")).toBe(1);
  });

  it("translates one posted item to English", async (): Promise<void> => {
    const posted: string = await addComment("Hallo Welt");
    await addComment("Ein anderer Kommentar");
    await translateItem(env, "comment", posted, NOW, "fan");
    const rows = await env.DB.prepare("SELECT comment_id, locale FROM comment_translations").all();
    expect(rows.results).toEqual([{ comment_id: posted, locale: "en" }]);
    await translateItem(env, "entry", entryId, NOW, "fan");
    expect(await count("entry_translations")).toBe(1);
    // Each start counts against the author's daily limit.
    const author = await env.DB.prepare("SELECT count FROM app_rate_limits WHERE key='translation-day:fan'").first();
    expect(author).toEqual({ count: 2 });
  });

  it("does not translate a post or edit after the author's daily limit", async (): Promise<void> => {
    const posted: string = await addComment("Hallo Welt");
    await env.DB.prepare("INSERT INTO app_rate_limits (key, count, window_start) VALUES ('translation-day:fan', ?, ?)")
      .bind(ACCOUNT_DAILY_STARTS, NOW - (NOW % 86_400_000))
      .run();
    await translateItem(env, "comment", posted, NOW, "fan");
    expect(run).not.toHaveBeenCalled();
    expect(await count("comment_translations")).toBe(0);
  });

  it("fails the run when each start fails", async (): Promise<void> => {
    run.mockRejectedValue(new Error("model down"));
    await expect(translatePending(env, NOW)).rejects.toThrow("translation starts failed");
  });

  it("does nothing without the Workers AI binding", async (): Promise<void> => {
    await addComment("Hallo Welt");
    expect(await translatePending({ ...env, AI: undefined }, NOW)).toBe(0);
    expect(await count("comment_translations")).toBe(0);
  });
});

describe("the end-of-day fill", (): void => {
  const DAY = 86_400_000;
  const dayStart: number = NOW - (NOW % DAY);
  const evening: number = dayStart + FILL_FROM_HOUR * 3_600_000 + 60_000;

  async function readers(locale: string, n: number): Promise<void> {
    for (let index = 0; index < n; index += 1)
      await env.DB.prepare("INSERT INTO user (id,name,email,locale,created_at,updated_at) VALUES (?,?,?,?,1,1)")
        .bind(`${locale}${index}`, `${locale}${index}`, `${locale}${index}@example.test`, locale)
        .run();
  }

  async function startsToday(n: number): Promise<void> {
    await env.DB.prepare("INSERT INTO app_rate_limits (key, count, window_start) VALUES ('translation-starts', ?, ?)")
      .bind(n, dayStart)
      .run();
  }

  async function locales(table: string): Promise<string[]> {
    const { results } = await env.DB.prepare(`SELECT locale FROM ${table} ORDER BY locale`).all<{ locale: string }>();
    return results.map((row): string => row.locale);
  }

  it("orders the other languages by the accounts that chose them", async (): Promise<void> => {
    await readers("ja", 1);
    await readers("fr", 3);
    await readers("de", 2);
    const order = await localesByReaders(env);
    expect(order.slice(0, 3)).toEqual(["fr", "de", "ja"]);
    expect(order).not.toContain("en");
    expect(order).toHaveLength(LOCALES.length - 1);
  });

  it("does not run before FILL_FROM_HOUR UTC", async (): Promise<void> => {
    await addComment("Hallo Welt");
    expect(await fillBudget(env, evening - 3_600_000)).toBe(0);
    await translatePending(env, evening - 3_600_000);
    expect(await locales("comment_translations")).toEqual(["en"]);
  });

  it("spends the rest of the day's starts on the languages of the most readers first", async (): Promise<void> => {
    await readers("fr", 3);
    await readers("de", 1);
    await addComment("Hallo Welt");
    // The English starts of the run count too: 2 for the comment and the entry, then 3 are left.
    await startsToday(DAILY_FILL_STARTS - 5);
    await translatePending(env, evening);
    expect(await locales("comment_translations")).toEqual(["de", "en", "fr"]);
    expect(await locales("entry_translations")).toEqual(["en", "fr"]);
    expect(await fillBudget(env, evening + 1)).toBe(0);
  });

  it("counts only the starts of today: a retry of a start from yesterday does not shrink the fill", async (): Promise<void> => {
    await env.DB.prepare(
      "INSERT INTO translation_attempts (comment_id, locale, source_hash, created_at, starts) VALUES ('other','de','h',?,?)",
    )
      .bind(dayStart + 1, 650)
      .run();
    expect(await fillBudget(env, evening)).toBe(FILL_RUN_STARTS);
  });

  it("keeps the page texts inside the budget that the items left", async (): Promise<void> => {
    await readers("fr", 1);
    await env.DB.prepare("UPDATE streamers SET about='Wir spielen jeden Abend.' WHERE id='page'").run();
    await env.DB.prepare(
      "INSERT INTO community_cards (id,streamer_id,position,title,body,button_label,button_target) VALUES ('card','page',0,'Regeln','Seid nett.','Mehr','tab:about')",
    ).run();
    await addComment("Hallo Welt");
    // English for the comment, the entry and one page text leaves 1 start: it goes to the newest item in French.
    await startsToday(DAILY_FILL_STARTS - 4);
    await translatePending(env, evening);
    const french = await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM comment_translations WHERE locale='fr')
        + (SELECT COUNT(*) FROM entry_translations WHERE locale='fr')
        + (SELECT COUNT(*) FROM page_translations WHERE locale='fr') AS n`,
    ).first<{ n: number }>();
    expect(french?.n).toBe(1);
  });

  it("caps one run at FILL_RUN_STARTS", async (): Promise<void> => {
    for (let index = 0; index < FILL_RUN_STARTS; index += 1) await addComment(`Kommentar ${index}`);
    await translatePending(env, evening, FILL_RUN_STARTS);
    // English: FILL_RUN_STARTS comments and the entry. The fill then has FILL_RUN_STARTS starts at most.
    const other = await env.DB.prepare("SELECT COUNT(*) AS n FROM comment_translations WHERE locale <> 'en'").first<{
      n: number;
    }>();
    const entries = await env.DB.prepare("SELECT COUNT(*) AS n FROM entry_translations WHERE locale <> 'en'").first<{
      n: number;
    }>();
    expect((other?.n ?? 0) + (entries?.n ?? 0)).toBeLessThanOrEqual(FILL_RUN_STARTS);
    expect(other?.n ?? 0).toBeGreaterThan(0);
  });
});

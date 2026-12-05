import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { AppEnv } from "../app/env";
import type { Locale } from "../app/i18n";
import { deleteComment, listComments, mutateComment } from "../app/server/comments.server";
import {
  ACCOUNT_DAILY_STARTS,
  attachTranslations,
  startsToday,
  pruneTranslationAttempts,
  TRANSLATION_ATTEMPT_RETENTION_MS,
  TRANSLATION_DAILY_LIMIT,
  translateComment,
  translationSchema,
} from "../app/server/translation.server";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

const NOW = 1_800_000_000_000;
const SOURCE = "**Hi** @Bob Lee, see `x`";

let database: TestDatabase;
let env: AppEnv;
let run: Mock<
  (model: string, input: { messages: { role: string; content: string }[] }) => Promise<{ response: string }>
>;
let allowed: boolean;
let entryId: string;

function answer(text: string): { response: string } {
  return { response: `ORIGINAL=en\n---\n${text}` };
}

// A comment without a mention.
async function plainComment(text: string): Promise<string> {
  const id: string = crypto.randomUUID();
  await env.DB.prepare("INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES (?,?,'fan',?,1)")
    .bind(id, entryId, text)
    .run();
  return id;
}

async function seedComment(text: string = SOURCE): Promise<string> {
  const id: string = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES (?,?,'fan',?,1)").bind(
      id,
      entryId,
      text,
    ),
    env.DB.prepare('INSERT INTO comment_mentions (comment_id,user_id,start,"end") VALUES (?,?,7,15)').bind(id, "bob"),
  ]);
  return id;
}

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
});
afterAll(async (): Promise<void> => database.dispose());
beforeEach(async (): Promise<void> => {
  run = vi.fn();
  allowed = true;
  entryId = crypto.randomUUID();
  env = {
    DB: database.db,
    AI: { run } as unknown as Ai,
    REQUEST_LIMITER: { limit: (): Promise<{ success: boolean }> => Promise.resolve({ success: allowed }) },
  } as unknown as AppEnv;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare("DELETE FROM translation_attempts"),
    env.DB.prepare("DELETE FROM app_rate_limits WHERE key LIKE 'translation%'"),
    ...["host", "fan", "bob"].map(
      (id: string): D1PreparedStatement =>
        env.DB.prepare("INSERT INTO user (id,name,email,created_at,updated_at) VALUES (?,?,?,1,1)").bind(
          id,
          id,
          `${id}@example.test`,
        ),
    ),
    env.DB.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host','Host')"),
    env.DB.prepare(
      "INSERT INTO entries (id,streamer_id,author_id,kind,title,created_at) VALUES (?,'page','host','topic','Topic',1)",
    ).bind(entryId),
  ]);
});

describe("comment translation", (): void => {
  it("accepts only a locale of the site", (): void => {
    expect(translationSchema.safeParse({ locale: "de", text: "Hi" }).success).toBe(true);
    expect(translationSchema.safeParse({ locale: "de" }).success).toBe(false);
    expect(translationSchema.safeParse({ locale: "xx", text: "Hi" }).success).toBe(false);
    expect(translationSchema.safeParse({ locale: "de", text: "Hi", model: "other" }).success).toBe(false);
  });

  it("gives the translation with the mention at its new position", async (): Promise<void> => {
    run.mockResolvedValue(answer("**Hallo** @Bob Lee, siehe `x`"));
    const id: string = await seedComment();
    expect(await translateComment(env, id, "fan", "de", NOW)).toEqual({
      text: "**Hallo** @Bob Lee, siehe `x`",
      mentions: [{ userId: "bob", start: 10, end: 18 }],
    });
    const [, input] = run.mock.calls[0];
    expect(input.messages[1].content).toBe(`German\n@Bob Lee\n${SOURCE}`);
  });

  it("runs the model one time for each comment text and locale", async (): Promise<void> => {
    run.mockResolvedValue(answer("**Hallo** @Bob Lee, siehe `x`"));
    const id: string = await seedComment();
    const first = await translateComment(env, id, "fan", "de", NOW);
    expect(await translateComment(env, id, "host", "de", NOW + 1)).toEqual(first);
    expect(run).toHaveBeenCalledTimes(1);
    await translateComment(env, id, "fan", "fr", NOW + 2);
    expect(run).toHaveBeenCalledTimes(2);
    await env.DB.prepare("UPDATE entry_comments SET text=? WHERE id=?").bind("**Yo** @Bob Lee, see `x`", id).run();
    await translateComment(env, id, "fan", "de", NOW + 3);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["changed code", "**Hallo** @Bob Lee, siehe `y`"],
    ["lost Markdown", "Hallo @Bob Lee, siehe `x`"],
    ["lost mention", "**Hallo** @Robert, siehe `x`"],
    ["the same text", SOURCE],
  ])("gives no translation for %s, and does not ask again", async (_name: string, text: string): Promise<void> => {
    run.mockResolvedValue(answer(text));
    const id: string = await seedComment();
    expect(await translateComment(env, id, "fan", "de", NOW)).toBeNull();
    expect(await translateComment(env, id, "fan", "de", NOW + 1)).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("gives no translation for an answer in the wrong form", async (): Promise<void> => {
    run.mockResolvedValue({ response: "Here is the translation: Hallo" });
    expect(await translateComment(env, await seedComment(), "fan", "de", NOW)).toBeNull();
  });

  it("refuses a removed or unknown comment and does not run the model", async (): Promise<void> => {
    const id: string = await seedComment();
    await env.DB.prepare("UPDATE entry_comments SET removed_at=1 WHERE id=?").bind(id).run();
    await expect(translateComment(env, id, "fan", "de", NOW)).rejects.toMatchObject({ status: 404 });
    await expect(translateComment(env, crypto.randomUUID(), "fan", "de", NOW)).rejects.toMatchObject({ status: 404 });
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses a reader who has an old text of the comment", async (): Promise<void> => {
    const id: string = await seedComment();
    await expect(translateComment(env, id, "host", "de", NOW, "Old text")).rejects.toMatchObject({ status: 409 });
    expect(run).not.toHaveBeenCalled();
    run.mockResolvedValue(answer("**Hallo** @Bob Lee, siehe `x`"));
    expect(await translateComment(env, id, "host", "de", NOW, SOURCE)).not.toBeNull();
  });

  it("is off without the Workers AI binding", async (): Promise<void> => {
    const id: string = await seedComment();
    await expect(translateComment({ ...env, AI: undefined }, id, "fan", "de", NOW)).rejects.toMatchObject({
      status: 503,
    });
  });

  it("stops at the request limit of the account, but still gives a stored translation", async (): Promise<void> => {
    run.mockResolvedValue(answer("**Hallo** @Bob Lee, siehe `x`"));
    const stored: string = await seedComment();
    await translateComment(env, stored, "fan", "de", NOW);
    allowed = false;
    await expect(translateComment(env, await seedComment(), "fan", "de", NOW)).rejects.toMatchObject({ status: 429 });
    expect(await translateComment(env, stored, "fan", "de", NOW)).not.toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("stops an account at ACCOUNT_DAILY_STARTS model starts in a UTC day, and opens again the next day", async (): Promise<void> => {
    const day: number = NOW - (NOW % 86_400_000);
    await env.DB.prepare(
      "INSERT OR REPLACE INTO app_rate_limits (key, count, window_start) VALUES ('translation-day:fan', ?, ?)",
    )
      .bind(ACCOUNT_DAILY_STARTS, day)
      .run();
    try {
      const id: string = await seedComment();
      await expect(translateComment(env, id, "fan", "de", NOW)).rejects.toMatchObject({ status: 429 });
      expect(run).not.toHaveBeenCalled();
      run.mockResolvedValue(answer("**Hallo** @Bob Lee, siehe `x`"));
      expect(await translateComment(env, id, "fan", "de", day + 86_400_000)).not.toBeNull();
      const row = await env.DB.prepare("SELECT count FROM app_rate_limits WHERE key='translation-day:fan'").first();
      expect(row).toEqual({ count: 1 });
    } finally {
      await env.DB.prepare("DELETE FROM app_rate_limits WHERE key LIKE 'translation%'").run();
    }
  });

  it("keeps an account at ACCOUNT_DAILY_STARTS when requests for different comments come at the same time", async (): Promise<void> => {
    const day: number = NOW - (NOW % 86_400_000);
    await env.DB.prepare(
      "INSERT OR REPLACE INTO app_rate_limits (key, count, window_start) VALUES ('translation-day:fan', ?, ?)",
    )
      .bind(ACCOUNT_DAILY_STARTS - 1, day)
      .run();
    try {
      run.mockResolvedValue(answer("**Hallo** @Bob Lee, siehe `x`"));
      const ids: string[] = [await seedComment(), await seedComment(), await seedComment()];
      const results = await Promise.allSettled(ids.map((id: string) => translateComment(env, id, "fan", "de", NOW)));
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const refused: PromiseRejectedResult[] = results.filter(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      expect(refused.map((result: PromiseRejectedResult): unknown => result.reason)).toEqual([
        expect.objectContaining({ status: 429 }),
        expect.objectContaining({ status: 429 }),
      ]);
      expect(run).toHaveBeenCalledTimes(1);
      expect(await startsToday(env, "translation-day:fan", NOW)).toBe(ACCOUNT_DAILY_STARTS);
    } finally {
      await env.DB.prepare("DELETE FROM app_rate_limits WHERE key LIKE 'translation%'").run();
    }
  });

  it("stops at the daily limit of model starts, also after edits and removals", async (): Promise<void> => {
    const id: string = await seedComment();
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?)
        INSERT INTO translation_attempts (comment_id, locale, source_hash, created_at) SELECT 'gone', 'de', 'h'||i, ? FROM n`,
    )
      .bind(TRANSLATION_DAILY_LIMIT, NOW - 1000)
      .run();
    await expect(translateComment(env, id, "fan", "de", NOW)).rejects.toMatchObject({ status: 503 });
    expect(run).not.toHaveBeenCalled();
    run.mockResolvedValue(answer("**Hallo** @Bob Lee, siehe `x`"));
    expect(await translateComment(env, id, "fan", "de", NOW + 86_400_000)).not.toBeNull();
  });

  it("starts the model one time for two requests at the same time", async (): Promise<void> => {
    let finish: (value: { response: string }) => void = (): void => undefined;
    run.mockReturnValue(
      new Promise<{ response: string }>((resolve) => {
        finish = resolve;
      }),
    );
    const id: string = await seedComment();
    const first = translateComment(env, id, "fan", "de", NOW);
    await vi.waitFor((): void => expect(run).toHaveBeenCalledTimes(1));
    await expect(translateComment(env, id, "host", "de", NOW + 1)).rejects.toMatchObject({ status: 409 });
    finish(answer("**Hallo** @Bob Lee, siehe `x`"));
    expect(await first).not.toBeNull();
    expect(await translateComment(env, id, "host", "de", NOW + 2)).not.toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
    // Only the reserved start counts: the request that got 409, and the stored result, cost the host nothing.
    expect(await startsToday(env, "translation-day:host", NOW)).toBe(0);
    expect(await startsToday(env, "translation-day:fan", NOW)).toBe(1);
  });

  it("lets a later request try again after the model failed", async (): Promise<void> => {
    run.mockRejectedValueOnce(new Error("model down"));
    const id: string = await seedComment();
    await expect(translateComment(env, id, "fan", "de", NOW)).rejects.toThrow("model down");
    await expect(translateComment(env, id, "fan", "de", NOW + 1)).rejects.toMatchObject({ status: 409 });
    run.mockResolvedValue(answer("**Hallo** @Bob Lee, siehe `x`"));
    expect(await translateComment(env, id, "fan", "de", NOW + 60_001)).not.toBeNull();
    // The failed start stays in the daily count.
    const row = await env.DB.prepare("SELECT starts FROM translation_attempts WHERE comment_id=?").bind(id).first();
    expect(row).toEqual({ starts: 2 });
  });

  it("does not count again the starts that are older than one day", async (): Promise<void> => {
    run.mockRejectedValue(new Error("model down"));
    const id: string = await seedComment();
    await expect(translateComment(env, id, "fan", "de", NOW)).rejects.toThrow("model down");
    await expect(translateComment(env, id, "fan", "de", NOW + 60_001)).rejects.toThrow("model down");
    await expect(translateComment(env, id, "fan", "de", NOW + 2 * 86_400_000)).rejects.toThrow("model down");
    const row = await env.DB.prepare("SELECT starts FROM translation_attempts WHERE comment_id=?").bind(id).first();
    expect(row).toEqual({ starts: 1 });
  });

  it("deletes the stored translations when the comment is removed or edited", async (): Promise<void> => {
    run.mockResolvedValue(answer("**Hallo** @Bob Lee, siehe `x`"));
    const stored = async (id: string): Promise<number> => {
      const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM comment_translations WHERE comment_id=?")
        .bind(id)
        .first<{ n: number }>();
      return row?.n ?? -1;
    };
    // A removed comment with a reply stays as a placeholder row.
    const parent: string = await seedComment();
    await env.DB.prepare(
      "INSERT INTO entry_comments (id,entry_id,author_id,text,created_at,parent_id) VALUES (?,?,'host','Reply',2,?)",
    )
      .bind(crypto.randomUUID(), entryId, parent)
      .run();
    await translateComment(env, parent, "host", "de", NOW);
    expect(await stored(parent)).toBe(1);
    await deleteComment(env, "fan", parent);
    expect(await stored(parent)).toBe(0);

    const edited: string = await seedComment();
    await translateComment(env, edited, "host", "de", NOW);
    await mutateComment(env, "fan", { action: "edit", id: edited, text: "New text", mentions: [] });
    expect(await stored(edited)).toBe(0);
  });

  it("does not store the translation of a text that changed while the model ran", async (): Promise<void> => {
    const id: string = await seedComment();
    run.mockImplementation(async (): Promise<{ response: string }> => {
      await env.DB.prepare("UPDATE entry_comments SET text='Other text' WHERE id=?").bind(id).run();
      return answer("**Hallo** @Bob Lee, siehe `x`");
    });
    await translateComment(env, id, "host", "de", NOW);
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM comment_translations WHERE comment_id=?")
      .bind(id)
      .first();
    expect(row).toEqual({ n: 0 });
  });

  it("starts no model for text without letters", async (): Promise<void> => {
    const id: string = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES (?,?,'fan','🎉 100% https://example.test/a',1)",
    )
      .bind(id, entryId)
      .run();
    expect(await translateComment(env, id, "host", "de", NOW)).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it("gives the original text to a reader of the language of the comment, and starts no model", async (): Promise<void> => {
    const id: string = await seedComment("Миша, сообщения  невозможно читать :((");
    expect(await translateComment(env, id, "fan", "ru", NOW)).toBeNull();
    expect(run).not.toHaveBeenCalled();
    const ukrainian: string = await seedComment("Привіт усім, як справи?");
    expect(await translateComment(env, ukrainian, "fan", "uk", NOW)).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it("does not show an answer in English to a reader of a different language", async (): Promise<void> => {
    const id: string = await seedComment("Миша, сообщения  невозможно читать :((");
    await env.DB.prepare("DELETE FROM comment_mentions WHERE comment_id=?").bind(id).run();
    run.mockResolvedValue(answer("Misha, it is impossible to read the messages :(("));
    expect(await translateComment(env, id, "fan", "uk", NOW)).toBeNull();
    expect(run.mock.calls[0][1].messages[0].content).toContain("into Ukrainian");
    run.mockResolvedValue(answer("Mischa, die Nachrichten sind unleserlich :(("));
    expect((await translateComment(env, id, "fan", "de", NOW))?.text).toContain("Mischa");
  });

  it("gives English text to an English reader as it is, and does not show an answer in Spanish", async (): Promise<void> => {
    const text =
      "What are your thoughts about the massive Microsoft outage yesterday?! Some rumors about rogue AI bots.";
    const id: string = await plainComment(text);
    expect(await translateComment(env, id, "fan", "en", NOW)).toBeNull();
    expect(run).not.toHaveBeenCalled();
    const russian: string = await plainComment("Как вы думаете, нужен ли на стримах модератор?");
    run.mockResolvedValue(answer("¿Qué opinan, hace falta un moderador en las transmisiones en vivo?"));
    expect(await translateComment(env, russian, "fan", "en", NOW)).toBeNull();
  });

  it("keeps a line with only a link, and accepts lines that the model joined", async (): Promise<void> => {
    const linked: string = await plainComment(
      "https://example.com/stats  \nКарина зарабатывает много денег каждый месяц.",
    );
    // The model gets only the text. It removed the line with the link before.
    run.mockResolvedValue(answer("Karina makes a lot of money each month."));
    expect((await translateComment(env, linked, "fan", "en", NOW))?.text).toBe(
      "https://example.com/stats  \nKarina makes a lot of money each month.",
    );
    expect(run.mock.calls[0][1].messages[1].content).toBe("English\n\nКарина зарабатывает много денег каждый месяц.");
    // The fence of a code block at the start goes to the model with its code.
    const code: string = await plainComment("```\nprint(1)\n```\nЭто пример кода для стрима.");
    run.mockResolvedValue(answer("```\nprint(1)\n```\nThis is a code example for the stream."));
    await translateComment(env, code, "fan", "en", NOW);
    expect(run.mock.lastCall?.[1].messages[1].content).toContain("```\nprint(1)\n```");
    const wrapped: string = await plainComment(
      "Во-первых, откуда вы взяли, что жена не должна\nработать ни одного дня?",
    );
    run.mockResolvedValue(answer("First, where did you get the idea that the wife must not work a single day?"));
    expect((await translateComment(env, wrapped, "fan", "en", NOW))?.text).toContain("First, where did you get");
  });

  it("does not use the name in a mention to find the language", async (): Promise<void> => {
    const id: string = crypto.randomUUID();
    const text = "@Александр Петрович hi!";
    await env.DB.batch([
      env.DB.prepare("INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES (?,?,'fan',?,1)").bind(
        id,
        entryId,
        text,
      ),
      env.DB.prepare('INSERT INTO comment_mentions (comment_id,user_id,start,"end") VALUES (?,?,0,19)').bind(id, "bob"),
    ]);
    // The comment is not Russian text, so a Russian reader gets a translation. The name stays in Cyrillic letters.
    run.mockResolvedValue(answer("@Александр Петрович привет!"));
    expect((await translateComment(env, id, "fan", "ru", NOW))?.text).toBe("@Александр Петрович привет!");
    run.mockResolvedValue(answer("@Александр Петрович hallo!"));
    expect((await translateComment(env, id, "fan", "de", NOW))?.text).toBe("@Александр Петрович hallo!");
  });

  it("keeps a handle of a different site in its letters", async (): Promise<void> => {
    const id: string = await plainComment(
      "Забаньте, пожалуйста, пользователя @Татьяна-з1о1э в ютубе, там угрозы насилием и оскорбления.",
    );
    run.mockResolvedValue(
      answer("Please ban the user @Татьяна-з1о1э on YouTube, there are threats of violence and insults."),
    );
    expect((await translateComment(env, id, "fan", "en", NOW))?.text).toContain("@Татьяна-з1о1э");
    // Cyrillic letters outside the handle of the source still fail the check.
    const other: string = await plainComment("Забаньте, пожалуйста, пользователя @Татьяна-з1о1э в ютубе, там угрозы.");
    run.mockResolvedValue(answer("Please ban the user @Татьяна-з1о1э on ютубе, there are threats."));
    expect(await translateComment(env, other, "fan", "en", NOW)).toBeNull();
  });

  it("does not show a stored result from before the checks of the language", async (): Promise<void> => {
    const text = "Миша, сообщения  невозможно читать :((";
    const id: string = await seedComment(text);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    const hash: string = Array.from(new Uint8Array(digest), (byte: number) => byte.toString(16).padStart(2, "0")).join(
      "",
    );
    // The model changed the Russian text for a Russian reader, and answered in English for a Ukrainian reader.
    await env.DB.prepare(
      `INSERT INTO comment_translations (comment_id,locale,source_hash,text,created_at)
        VALUES (?1,'ru',?2,'Миша, сообщения невозможно читать :((',1), (?1,'uk',?2,'Misha, the messages :((',1)`,
    )
      .bind(id, hash)
      .run();
    for (const locale of ["ru", "uk"] as const) {
      const page = await listComments(env, entryId, "host", { sort: "newest", view: "flat" });
      await attachTranslations(env, page.comments, locale);
      expect(page.comments.find((comment) => comment.id === id)?.translation).toBeNull();
      expect(await translateComment(env, id, "fan", locale, NOW)).toBeNull();
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("names the language of the comment with its translation", async (): Promise<void> => {
    const id: string = await plainComment("Ich streame heute Abend ein neues Spiel mit euch allen zusammen.");
    run.mockResolvedValueOnce(answer("Tonight I stream a new game together with all of you."));
    expect(await translateComment(env, id, "fan", "en", NOW)).toEqual({
      text: "Tonight I stream a new game together with all of you.",
      mentions: [],
      from: "de",
    });
  });

  it("puts the stored translation on the comments of a page", async (): Promise<void> => {
    run.mockResolvedValueOnce(answer("**Hallo** @Bob Lee, siehe `x`")).mockResolvedValueOnce(answer(SOURCE));
    const translated: string = await seedComment();
    const same: string = await seedComment();
    const unknown: string = await seedComment();
    await translateComment(env, translated, "host", "de", NOW);
    await translateComment(env, same, "host", "de", NOW);
    const page = await listComments(env, entryId, "host", { sort: "newest", view: "flat" });
    await attachTranslations(env, page.comments, "de");
    const byId = new Map(page.comments.map((comment) => [comment.id, comment.translation]));
    expect(byId.get(translated)).toEqual({
      text: "**Hallo** @Bob Lee, siehe `x`",
      mentions: [{ userId: "bob", start: 10, end: 18 }],
    });
    expect(byId.get(same)).toBeNull();
    expect(byId.get(unknown)).toBeUndefined();
    // A stored result for a different text of the comment is not used.
    await env.DB.prepare("UPDATE comment_translations SET source_hash='other' WHERE comment_id=?")
      .bind(translated)
      .run();
    const stale = await listComments(env, entryId, "host", { sort: "newest", view: "flat" });
    await attachTranslations(env, stale.comments, "de");
    expect(stale.comments.find((comment) => comment.id === translated)?.translation).toBeUndefined();
    // A different language has its own results.
    const french = await listComments(env, entryId, "host", { sort: "newest", view: "flat" });
    await attachTranslations(env, french.comments, "fr");
    expect(french.comments.every((comment) => comment.translation === undefined)).toBe(true);
  });

  it("shows a comment in a language that the reader reads in its original text", async (): Promise<void> => {
    const id: string = await seedComment("Дякую за стрім, було дуже цікаво!");
    const read = async (keep: readonly Locale[]) => {
      const page = await listComments(env, entryId, "host", { sort: "newest", view: "flat" });
      await attachTranslations(env, page.comments, "de", keep);
      return page.comments.find((comment) => comment.id === id)?.translation;
    };
    // Null: the page asks for no translation and shows no translation control.
    expect(await read(["uk"])).toBeNull();
    expect(await read(["pl"])).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it("does not count a mention as the language of the comment", async (): Promise<void> => {
    const name = "@Олексій Володимирович Ковальчук";
    const text = `${name} thanks for the stream!`;
    const id: string = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES (?,?,'fan',?,1)").bind(
        id,
        entryId,
        text,
      ),
      env.DB.prepare('INSERT INTO comment_mentions (comment_id,user_id,start,"end") VALUES (?,?,0,?)').bind(
        id,
        "bob",
        name.length,
      ),
    ]);
    const page = await listComments(env, entryId, "host", { sort: "newest", view: "flat" });
    await attachTranslations(env, page.comments, "de", ["uk"]);
    // The long Ukrainian name would decide the script; the English message keeps its translation.
    expect(page.comments.find((comment) => comment.id === id)?.translation).toBeUndefined();
  });

  it("removes the old rows of the daily count", async (): Promise<void> => {
    await env.DB.prepare(
      "INSERT INTO translation_attempts (comment_id, locale, source_hash, created_at) VALUES ('a','de','old',?),('a','de','new',?)",
    )
      .bind(NOW - TRANSLATION_ATTEMPT_RETENTION_MS - 1, NOW - 1000)
      .run();
    await pruneTranslationAttempts(env, NOW).run();
    const { results } = await env.DB.prepare("SELECT source_hash FROM translation_attempts WHERE comment_id='a'").all();
    expect(results).toEqual([{ source_hash: "new" }]);
  });
});

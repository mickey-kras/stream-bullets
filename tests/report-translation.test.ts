import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { AppEnv } from "../app/env";
import type { ReportItem } from "../app/types";
import { listReportItems } from "../app/server/report-groups.server";
import {
  attachReportTranslations,
  entrySnapshot,
  pruneReportTranslations,
  REPORT_TRANSLATION_RETENTION_MS,
  translateReport,
} from "../app/server/report-translation.server";
import { submitReport } from "../app/server/reports.server";
import { sha256 } from "../app/server/translation.server";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

const NOW = 1_800_000_000_000;
const PAGE = "40000000-0000-4000-8000-000000000001";
const TOPIC = "40000000-0000-4000-8000-000000000011";
const POLL = "40000000-0000-4000-8000-000000000012";
const COMMENT = "40000000-0000-4000-8000-000000000021";
const RUDE = "Ты дурак и твой стрим отстой";
const RUDE_EN = "You are a fool and your stream sucks";

let database: TestDatabase;
let env: AppEnv;
let run: Mock<(model: string, input: unknown) => Promise<{ response: unknown }>>;

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
});
afterAll(async (): Promise<void> => database.dispose());

beforeEach(async (): Promise<void> => {
  run = vi.fn();
  env = {
    DB: database.db,
    AI: { run } as unknown as Ai,
    REQUEST_LIMITER: { limit: (): Promise<{ success: boolean }> => Promise.resolve({ success: true }) },
    ADMIN_EMAILS: "admin@example.test",
  } as unknown as AppEnv;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM content_reports"),
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare("DELETE FROM translation_attempts"),
    env.DB.prepare("DELETE FROM report_translations"),
    env.DB.prepare("DELETE FROM app_rate_limits"),
    env.DB.prepare(
      `INSERT INTO user (id,name,email,email_verified,created_at,updated_at)
        SELECT value, value, value||'@example.test', 1, 1, 1 FROM json_each('["owner","troll","fan","admin"]')`,
    ),
    env.DB.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES (?,'owner','owner_page','Owner')").bind(
      PAGE,
    ),
    env.DB.prepare(
      `INSERT INTO entries (id,streamer_id,author_id,kind,title,body,category,options,created_at) VALUES
        (?1,?3,'troll','topic','Ужасная тема','Все здесь идиоты','Gaming','[]',1),
        (?2,?3,'troll','choice','Кто хуже?','','','["Ведущий","Чат"]',1)`,
    ).bind(TOPIC, POLL, PAGE),
    env.DB.prepare("INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES (?,?,'troll',?,2)").bind(
      COMMENT,
      TOPIC,
      RUDE,
    ),
  ]);
  await submitReport(env, "fan", { targetKind: "comment", targetId: COMMENT, reason: "harassment", details: "" });
  await submitReport(env, "fan", { targetKind: "entry", targetId: TOPIC, reason: "harassment", details: "" });
});

async function items(locale: "en" | "ru" = "en", keep: ("en" | "ru")[] = []): Promise<Record<string, ReportItem>> {
  const list = await listReportItems(env, "admin", { streamer: PAGE }, { locale, keep });
  return Object.fromEntries(list.items.map((item) => [item.targetKind, item]));
}

describe("report snapshots in the language of the admin", (): void => {
  it("writes the entry snapshot as the report copies it", (): void => {
    expect(entrySnapshot({ kind: "topic", title: "T", body: "", options: [] })).toBe("T");
    expect(entrySnapshot({ kind: "choice", title: "T", body: "B", options: ["A", "C"] })).toBe(
      "T\n\nB\n\nOptions: A · C",
    );
  });

  it("uses the stored translation of a comment that still has the snapshot text, without a model start", async (): Promise<void> => {
    await env.DB.prepare(
      "INSERT INTO comment_translations (comment_id,locale,source_hash,text,created_at) VALUES (?,'en',?,?,1)",
    )
      .bind(COMMENT, await sha256(RUDE), RUDE_EN)
      .run();
    const listed = await items();
    expect(listed.comment.translation).toEqual({ text: RUDE_EN, from: "ru" });
    // The topic has no stored translation yet: the card asks for it.
    expect(listed.entry.translation).toBeUndefined();
    await expect(
      translateReport(env, "admin", { targetKind: "comment", targetId: COMMENT, locale: "en" }, [], NOW),
    ).resolves.toEqual({ text: RUDE_EN, from: "ru" });
    expect(run).not.toHaveBeenCalled();
  });

  it("translates a live topic once and stores it as the translation of the topic", async (): Promise<void> => {
    run.mockResolvedValue({
      response: { title: "Awful topic", options: [], body: "Everyone here is an idiot" },
    });
    const translation = await translateReport(
      env,
      "admin",
      { targetKind: "entry", targetId: TOPIC, locale: "en" },
      [],
      NOW,
    );
    expect(translation).toEqual({ text: "Awful topic\n\nEveryone here is an idiot", from: "ru" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(await env.DB.prepare("SELECT title FROM entry_translations WHERE entry_id=?").bind(TOPIC).first()).toEqual({
      title: "Awful topic",
    });
    // The list now carries it, without another model start.
    expect((await items()).entry.translation).toEqual(translation);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("translates the snapshot of removed content and caches it for the author", async (): Promise<void> => {
    await env.DB.prepare("DELETE FROM entry_comments WHERE id=?").bind(COMMENT).run();
    run.mockResolvedValue({ response: `ORIGINAL=ru\n---\n${RUDE_EN}` });
    const translation = await translateReport(
      env,
      "admin",
      { targetKind: "comment", targetId: COMMENT, locale: "en" },
      [],
      NOW,
    );
    expect(translation).toEqual({ text: RUDE_EN, from: "ru" });
    const row = await env.DB.prepare("SELECT author_id, text FROM report_translations WHERE source_hash=?")
      .bind(await sha256(RUDE))
      .first();
    expect(row).toEqual({ author_id: "troll", text: RUDE_EN });
    expect((await items()).comment.translation).toEqual(translation);
    // The cache goes with the account of the author.
    await env.DB.prepare("DELETE FROM user WHERE id='troll'").run();
    expect(await env.DB.prepare("SELECT count(*) AS n FROM report_translations").first()).toEqual({ n: 0 });
  });

  it("translates the snapshot of the report that the card shows, not a newer one", async (): Promise<void> => {
    const shown = await env.DB.prepare("SELECT id FROM content_reports WHERE target_kind='comment'").first<{
      id: string;
    }>();
    await env.DB.prepare(
      `INSERT INTO content_reports (id,target_kind,target_id,streamer_id,reporter_id,target_author_id,reason,details,snapshot,status,created_at)
        VALUES ('newer','comment',?,?,'owner','troll','spam','','Later edited text','open',?)`,
    )
      .bind(COMMENT, PAGE, NOW)
      .run();
    await env.DB.prepare(
      "INSERT INTO comment_translations (comment_id,locale,source_hash,text,created_at) VALUES (?,'en',?,?,1)",
    )
      .bind(COMMENT, await sha256(RUDE), RUDE_EN)
      .run();
    await expect(
      translateReport(
        env,
        "admin",
        { targetKind: "comment", targetId: COMMENT, reportId: shown?.id, locale: "en" },
        [],
        NOW,
      ),
    ).resolves.toEqual({ text: RUDE_EN, from: "ru" });
    expect(run).not.toHaveBeenCalled();
    // A report of another item does not match.
    await expect(
      translateReport(env, "admin", { targetKind: "entry", targetId: TOPIC, reportId: shown?.id, locale: "en" }, []),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("translates the snapshot when the comment changes between the check and the translation", async (): Promise<void> => {
    const real: D1Database = env.DB;
    // The author edits the comment just after the report translation checks its text.
    env.DB = new Proxy(real, {
      get(target: D1Database, key: string | symbol): unknown {
        if (key !== "prepare") {
          const value: unknown = Reflect.get(target, key);
          return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        }
        return (sql: string): D1PreparedStatement => {
          const statement = target.prepare(sql);
          if (!sql.startsWith("SELECT text FROM entry_comments WHERE id=? AND removed_at IS NULL")) return statement;
          return {
            bind: (...values: unknown[]) => ({
              first: async <T>(): Promise<T | null> => {
                const row = await statement.bind(...values).first<T>();
                await target.prepare("UPDATE entry_comments SET text='Edited later' WHERE id=?").bind(COMMENT).run();
                return row;
              },
            }),
          } as unknown as D1PreparedStatement;
        };
      },
    });
    run.mockResolvedValue({ response: `ORIGINAL=ru\n---\n${RUDE_EN}` });
    try {
      await expect(
        translateReport(env, "admin", { targetKind: "comment", targetId: COMMENT, locale: "en" }, [], NOW),
      ).resolves.toEqual({ text: RUDE_EN, from: "ru" });
    } finally {
      env.DB = real;
    }
    // The translation belongs to the snapshot, not to the edited comment.
    expect(
      await env.DB.prepare("SELECT text FROM report_translations WHERE source_hash=?")
        .bind(await sha256(RUDE))
        .first(),
    ).toEqual({ text: RUDE_EN });
    expect(await env.DB.prepare("SELECT count(*) AS n FROM comment_translations").first()).toEqual({ n: 0 });
  });

  it("stores a failed translation as null and shows the original", async (): Promise<void> => {
    await env.DB.prepare("UPDATE entry_comments SET text='changed' WHERE id=?").bind(COMMENT).run();
    run.mockResolvedValue({ response: "not the expected form" });
    await expect(
      translateReport(env, "admin", { targetKind: "comment", targetId: COMMENT, locale: "en" }, [], NOW),
    ).resolves.toBeNull();
    expect((await items()).comment.translation).toBeNull();
  });

  it("gives no translation for a kept language, the language of the admin, or a deleted author", async (): Promise<void> => {
    expect((await items("en", ["ru"])).comment.translation).toBeNull();
    expect((await items("ru")).comment.translation).toBeNull();
    await expect(
      translateReport(env, "admin", { targetKind: "comment", targetId: COMMENT, locale: "ru" }, [], NOW),
    ).resolves.toBeNull();
    const orphan: ReportItem = { ...(await items()).comment, author: null, translation: undefined };
    await attachReportTranslations(env, [orphan], "en", []);
    expect(orphan.translation).toBeNull();
    await attachReportTranslations(env, [], "en", []);
    expect(run).not.toHaveBeenCalled();
  });

  it("refuses bad input, other accounts, unknown items, and a missing model", async (): Promise<void> => {
    await expect(
      translateReport(env, "admin", { targetKind: "page", targetId: COMMENT, locale: "en" } as never, []),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      translateReport(env, "fan", { targetKind: "comment", targetId: COMMENT, locale: "en" }, []),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      translateReport(env, "admin", { targetKind: "comment", targetId: POLL, locale: "en" }, []),
    ).rejects.toMatchObject({ status: 404 });
    env.AI = undefined;
    await expect(
      translateReport(env, "admin", { targetKind: "comment", targetId: COMMENT, locale: "en" }, []),
    ).rejects.toMatchObject({ status: 503 });
  });

  it("counts toward the daily limit of the admin", async (): Promise<void> => {
    await env.DB.prepare("DELETE FROM entry_comments WHERE id=?").bind(COMMENT).run();
    await env.DB.prepare("INSERT INTO app_rate_limits (key,count,window_start) VALUES ('translation-day:admin',500,?)")
      .bind(NOW - (NOW % 86_400_000))
      .run();
    await expect(
      translateReport(env, "admin", { targetKind: "comment", targetId: COMMENT, locale: "en" }, [], NOW),
    ).rejects.toMatchObject({ status: 429 });
    expect(run).not.toHaveBeenCalled();
  });

  it("removes cached translations after 30 days", async (): Promise<void> => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO report_translations (source_hash,locale,author_id,text,created_at) VALUES ('old','en','troll','x',?)",
      ).bind(NOW - REPORT_TRANSLATION_RETENTION_MS - 1),
      env.DB.prepare(
        "INSERT INTO report_translations (source_hash,locale,author_id,text,created_at) VALUES ('new','en','troll','x',?)",
      ).bind(NOW),
    ]);
    await pruneReportTranslations(env, NOW).run();
    const { results } = await env.DB.prepare("SELECT source_hash FROM report_translations").all();
    expect(results).toEqual([{ source_hash: "new" }]);
  });
});

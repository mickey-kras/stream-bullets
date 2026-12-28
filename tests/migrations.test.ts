import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyMigrations, createTestDatabase, migrationFiles, type TestDatabase } from "./helpers/database";

// Seed released schema 0000-0005 (7bf63c1), then apply 0006 onward.
// Rebuilding user, streamers, entries, or entry_comments can trigger destructive ON DELETE CASCADE.

const TABLES = [
  "user",
  "session",
  "account",
  "streamers",
  "entries",
  "entry_votes",
  "entry_reactions",
  "entry_comments",
  "comment_likes",
  "streamer_applications",
  "content_reports",
] as const;

let database: TestDatabase;
let db: D1Database;
let before: Record<string, number>;
let applied: string[];

/** What `overlay_state` holds and how it is built, read before and after the rebuild of 0032. */
interface OverlayTable {
  rows: Record<string, unknown>[];
  columns: Record<string, unknown>[];
  foreignKeys: Record<string, unknown>[];
  objects: Record<string, unknown>[];
}
let overlayBefore: OverlayTable;
const TRANSLATION_TABLES = ["comment_translations", "entry_translations", "page_translations", "translation_attempts"];
const afterReset: Record<string, number> = {};

async function overlayTable(): Promise<OverlayTable> {
  const all = async (sql: string): Promise<Record<string, unknown>[]> => (await db.prepare(sql).all()).results;
  return {
    rows: await all("SELECT * FROM overlay_state ORDER BY streamer_id"),
    columns: await all("SELECT * FROM pragma_table_info('overlay_state')"),
    foreignKeys: await all("SELECT * FROM pragma_foreign_key_list('overlay_state')"),
    objects: await all("SELECT type,name FROM sqlite_master WHERE tbl_name='overlay_state' ORDER BY name"),
  };
}

async function counts(): Promise<Record<string, number>> {
  const results = await db.batch(TABLES.map((table) => db.prepare(`SELECT count(*) AS n FROM "${table}"`)));
  return Object.fromEntries(TABLES.map((table, index) => [table, (results[index].results[0] as { n: number }).n]));
}

async function seedReleasedData(): Promise<void> {
  const now = 1_790_000_000_000;
  const run = (sql: string, ...values: (string | number | null)[]): D1PreparedStatement =>
    db.prepare(sql).bind(...values);
  await db.batch([
    run(
      `INSERT INTO user (id,name,email,email_verified,image,created_at,updated_at) VALUES
        ('host','Host','host@example.test',1,'/images/avatar/host',?1,?1),
        ('fan','Fan',' Fan@Example.Test ',1,NULL,?1,?1),
        ('fan2','Fan two','fan2@example.test',0,NULL,?1,?1)`,
      now,
    ),
    run(
      `INSERT INTO session (id,token,user_id,expires_at,created_at,updated_at) VALUES ('s1','token-1','fan',?1,?1,?1)`,
      now,
    ),
    run(
      `INSERT INTO account (id,account_id,provider_id,user_id,created_at,updated_at) VALUES ('a1','g-1','google','fan',?1,?1)`,
      now,
    ),
    run(
      `INSERT INTO streamers (id,owner_id,handle,name,about,avatar,background,revision)
        VALUES ('page','host','host_page','Host','About','/images/avatar/host',NULL,7)`,
    ),
    run(
      `INSERT INTO entries (id,streamer_id,author_id,kind,title,body,category,options,created_at,ends_at,revealed) VALUES
        ('topic','page','fan','topic','A topic','Body','Gaming','[]',?1,NULL,0),
        ('poll','page','host','choice','A poll','','','["A","B","C"]',?1,?2,0),
        ('binary','page','host','binary','Yes or no','','','["Yes","No"]',?1,NULL,1)`,
      now,
      now + 60_000,
    ),
    run(
      `INSERT INTO entry_votes (entry_id,user_id,choice) VALUES ('poll','fan',2),('poll','fan2',0),('binary','fan',1)`,
    ),
    run(`INSERT INTO entry_reactions (entry_id,user_id,value) VALUES ('topic','host',1),('topic','fan2',-1)`),
    run(
      `INSERT INTO entry_comments (id,entry_id,author_id,text,created_at,parent_id) VALUES
        ('c1','topic','fan','First',?1,NULL),('c2','topic','host','Reply',?2,'c1'),('c3','topic','fan2','Deeper',?3,'c2')`,
      now,
      now + 1,
      now + 2,
    ),
    run(`INSERT INTO comment_likes (comment_id,user_id) VALUES ('c1','host'),('c2','fan')`),
    run(
      `INSERT INTO streamer_applications (id,user_id,links,note,status,created_at,updated_at)
        VALUES ('app','fan2','["https://twitch.tv/fan2"]','','pending',?1,?1)`,
      now,
    ),
    run(
      `INSERT INTO content_reports (id,target_kind,target_id,streamer_id,reporter_id,target_author_id,reason,details,snapshot,status,created_at)
        VALUES ('r1','comment','c3','page','fan','fan2','spam','','Deeper','open',?1)`,
      now,
    ),
  ]);
}

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase({ migrate: false });
  db = database.db;
  const files = await migrationFiles();
  const released = files.filter((file: string): boolean => file < "0006");
  applied = files.filter((file: string): boolean => file >= "0006");
  await applyMigrations(db, released);
  await seedReleasedData();
  before = await counts();
  // Pre-0017 series retain their rows without a stored time or template.
  await applyMigrations(
    db,
    applied.filter((file: string): boolean => file < "0017"),
  );
  await db
    .prepare("INSERT INTO stream_series (id,streamer_id,written_through) VALUES ('old-series','page',1790000000000)")
    .run();
  await applyMigrations(
    db,
    applied.filter((file: string): boolean => file >= "0017" && file < "0026"),
  );
  // Entry removal records written before 0026 kept a copy of the entry title.
  await db.prepare("UPDATE user SET locale='ru' WHERE id='host'").run();
  await db.batch([
    db.prepare(
      `INSERT INTO moderation_actions (id,target_kind,target_id,action,metadata,created_at) VALUES
        ('ma-entry','entry','gone','entry_removed','{"title":"Old topic","via":"page","stepUp":"fresh"}',1),
        ('ma-page','streamer','page','freeze','{"title":"Kept","stepUp":"fresh"}',1),
        ('ma-null','entry','gone2','entry_removed',NULL,1)`,
    ),
  ]);
  await applyMigrations(
    db,
    applied.filter((file: string): boolean => file >= "0026" && file < "0030"),
  );
  // Overlay rows saved before 0030 have no layers.
  await db
    .prepare(
      `INSERT INTO overlay_state (streamer_id,air,position,message,revision,updated_at)
        VALUES ('page','{"type":"message","ref":null}','top','Back soon',9,1)`,
    )
    .run();
  await applyMigrations(
    db,
    applied.filter((file: string): boolean => file >= "0030" && file < "0032"),
  );
  // A row with a value in each column, saved before 0032 rebuilds the table.
  await db
    .prepare(
      `INSERT INTO overlay_state (streamer_id,air,preview,position,size,instant,show_results,message,message_style,
          revision,updated_at,layers,chat_test_until,layers_writes)
        SELECT id,'{"type":"topic","ref":"topic"}','{"type":"hidden","ref":null}','corner','l',1,0,'Kept','hype',
          41,1790000000001,'{"chat":{"enabled":true}}',1790000000002,'[["writer-0001",3]]'
        FROM streamers WHERE id!='page'`,
    )
    .run();
  // The test database has a trigger of another table that reads overlay_state.
  await db
    .prepare(
      `CREATE TRIGGER overlay_reader BEFORE DELETE ON streamers
        BEGIN SELECT RAISE(ABORT,'never') WHERE (SELECT count(*) FROM overlay_state) < 0; END`,
    )
    .run();
  overlayBefore = await overlayTable();
  await applyMigrations(
    db,
    applied.filter((file: string): boolean => file >= "0032" && file < "0036"),
  );
  // Stored translations for Russian and Ukrainian readers, for a different language, and a row without a translation.
  await db.batch([
    db.prepare(
      `INSERT INTO comment_translations (comment_id,locale,source_hash,text,created_at) VALUES
        ('c1','ru','h','First in English',1),('c1','uk','h','Перший',1),('c1','de','h','Erster',1),('c2','uk','h',NULL,1)`,
    ),
    db.prepare(
      `INSERT INTO entry_translations (entry_id,locale,source_hash,title,body,options,created_at) VALUES
        ('topic','uk','h','A title in English','','[]',1),('topic','ru','h','Тема','','[]',1),('topic','en','h','Topic','','[]',1)`,
    ),
  ]);
  await applyMigrations(
    db,
    applied.filter((file: string): boolean => file >= "0036" && file < "0039"),
  );
  for (const table of TRANSLATION_TABLES)
    afterReset[table] = (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? -1;
  // Results from after the reset: a translation, no translation, and a name kept in Cyrillic letters.
  await db.batch([
    db.prepare(
      `INSERT INTO comment_translations (comment_id,locale,source_hash,text,created_at) VALUES
        ('c1','pl','h','Misha, cześć',1),('c1','de','h','Миша, hallo',1),('c1','ru','h','Миша, привет',1),('c2','pl','h',NULL,1)`,
    ),
    db.prepare(
      `INSERT INTO entry_translations (entry_id,locale,source_hash,title,body,options,created_at) VALUES
        ('topic','pl','h',NULL,NULL,NULL,1),('topic','de','h','Thema','Für Миша','[]',1),('topic','en','h','Topic','','[]',1)`,
    ),
    db.prepare(
      `INSERT INTO page_translations (streamer_id,source_hash,locale,value,created_at) VALUES
        ('page','a','pl',NULL,1),('page','a','de','{"title":"Миша"}',1),('page','a','en','{"title":"Misha"}',1)`,
    ),
  ]);
  await applyMigrations(
    db,
    applied.filter((file: string): boolean => file >= "0039" && file < "0040"),
  );
  // A stream with a topic link from before 0040.
  await db.batch([
    db.prepare(
      "INSERT INTO stream_events (id,streamer_id,title,starts_at,duration_min,platform,url,tz,created_at,updated_at) VALUES ('ev39','page','Old',1,60,'twitch','https://twitch.tv/host','UTC',1,1)",
    ),
    db.prepare("INSERT INTO stream_event_topics (event_id,entry_id) VALUES ('ev39','topic')"),
  ]);
  await applyMigrations(
    db,
    applied.filter((file: string): boolean => file >= "0040" && file < "0044"),
  );
  // Before 0044: one stream with a different title on each platform shows two times.
  const event = (
    id: string,
    startsAt: number,
    platform: string,
    imported: number,
    createdAt: number,
  ): D1PreparedStatement =>
    db
      .prepare(
        `INSERT INTO stream_events (id,streamer_id,title,starts_at,duration_min,platform,url,tz,imported,created_at,updated_at)
          VALUES (?,'page',?,?,60,?,'https://www.twitch.tv/host','UTC',?,?,1)`,
      )
      .bind(id, id, startsAt, platform, imported, createdAt);
  const source = (platform: string, externalId: string, eventId: string): D1PreparedStatement =>
    db
      .prepare(
        "INSERT INTO stream_event_sources (streamer_id,platform,external_id,event_id,url,read_at) VALUES ('page',?,?,?,'https://www.twitch.tv/host',1)",
      )
      .bind(platform, externalId, eventId);
  const hour = 3_600_000;
  await db.batch([
    event("tw1", 100 * hour, "twitch", 1, 1),
    event("yt1", 100 * hour + 10 * 60_000, "youtube", 1, 2),
    event("yt2", 102 * hour, "youtube", 1, 2),
    event("tw2", 102 * hour, "twitch", 1, 3),
    event("own", 200 * hour, "kick", 0, 1),
    // A chain: B joins A; C is 20 minutes from A and does not join B, which goes.
    event("chA", 300 * hour, "twitch", 1, 1),
    event("chB", 300 * hour + 10 * 60_000, "youtube", 1, 2),
    event("chC", 300 * hour + 20 * 60_000, "twitch", 1, 3),
    event("yt3", 200 * hour, "youtube", 1, 2),
    source("twitch", "seg1", "tw1"),
    source("youtube", "vid1", "yt1"),
    source("youtube", "vid2", "yt2"),
    source("youtube", "vid9", "tw2"),
    source("youtube", "vid3", "yt3"),
    source("twitch", "segA", "chA"),
    source("youtube", "vidB", "chB"),
    source("twitch", "segC", "chC"),
    db.prepare("INSERT INTO stream_event_topics (event_id,entry_id) VALUES ('yt1','topic')"),
  ]);
  await applyMigrations(
    db,
    applied.filter((file: string): boolean => file >= "0044" && file < "0056"),
  );
  // Before 0056: chatbot settings at the old limit. 0056 makes the table again and keeps the row.
  await db
    .prepare("INSERT INTO chat_bot_settings (streamer_id,settings,updated_at) VALUES ('page',?,7)")
    .bind(`{"v":1,"a":"${"x".repeat(3_900)}"}`)
    .run();
  await applyMigrations(
    db,
    applied.filter((file: string): boolean => file >= "0056"),
  );
});

afterAll(async (): Promise<void> => database.dispose());

describe("migrations 0006 onwards", (): void => {
  it("covers 0006 to 0076", (): void => {
    expect(applied.map((file: string): string => file.slice(0, 4))).toEqual([
      "0006",
      "0007",
      "0008",
      "0009",
      "0010",
      "0011",
      "0012",
      "0013",
      "0014",
      "0015",
      "0016",
      "0017",
      "0018",
      "0019",
      "0020",
      "0021",
      "0022",
      "0023",
      "0024",
      "0025",
      "0026",
      "0027",
      "0028",
      "0029",
      "0030",
      "0031",
      "0032",
      "0033",
      "0034",
      "0035",
      "0036",
      "0037",
      "0038",
      "0039",
      "0040",
      "0041",
      "0042",
      "0043",
      "0044",
      "0045",
      "0046",
      "0047",
      "0048",
      "0049",
      "0050",
      "0051",
      "0052",
      "0053",
      "0054",
      "0055",
      "0056",
      "0057",
      "0058",
      "0059",
      "0060",
      "0061",
      "0062",
      "0063",
      "0064",
      "0065",
      "0066",
      "0067",
      "0068",
      "0069",
      "0070",
      "0071",
      "0072",
      "0073",
      "0074",
      "0075",
      "0076",
    ]);
  });

  it("rebuilds moderation_actions (0072) for the target kind user, and keeps every audit row", async (): Promise<void> => {
    const own: TestDatabase = await createTestDatabase({ migrate: false });
    try {
      const files: string[] = await migrationFiles();
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file < "0072"),
      );
      await own.db.batch([
        own.db.prepare(
          "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('admin','Admin','admin@example.test',1,1,1)",
        ),
        own.db.prepare(
          `INSERT INTO moderation_actions (id,target_kind,target_id,streamer_id,action,reason,note,notify_owner,actor_id,metadata,created_at)
            VALUES ('a1','streamer','page','page','freeze','spam','note',1,'admin','{"stepUp":"fresh"}',5)`,
        ),
      ]);
      const read = async (sql: string): Promise<Record<string, unknown>[]> => (await own.db.prepare(sql).all()).results;
      const before = await read("SELECT * FROM moderation_actions");
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file >= "0072"),
      );
      expect(await read("SELECT * FROM moderation_actions")).toEqual(before);
      expect(await read("SELECT name FROM sqlite_master WHERE name LIKE '__new_%'")).toEqual([]);
      expect(
        await read(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='moderation_actions' AND sql IS NOT NULL ORDER BY name",
        ),
      ).toEqual([{ name: "moderation_actions_actor_idx" }, { name: "moderation_actions_streamer_idx" }]);
      await own.db
        .prepare(
          "INSERT INTO moderation_actions (id,target_kind,target_id,action,created_at) VALUES ('a2','user','troll','account_restricted',6)",
        )
        .run();
      await expect(
        own.db
          .prepare(
            "INSERT INTO moderation_actions (id,target_kind,target_id,action,created_at) VALUES ('a3','page','x','y',7)",
          )
          .run(),
      ).rejects.toThrow(/CHECK constraint failed/);
      // The actor still clears on account deletion.
      await own.db.prepare("DELETE FROM user WHERE id='admin'").run();
      expect(await read("SELECT actor_id FROM moderation_actions WHERE id='a1'")).toEqual([{ actor_id: null }]);
    } finally {
      await own.dispose();
    }
  }, 60_000);

  it("makes chat_violations (0073): a ban mark has no category, a violation has one, and no row has text", async (): Promise<void> => {
    const insert = (id: string, category: string | null, decision: string, user = "222"): D1PreparedStatement =>
      db
        .prepare(
          `INSERT INTO chat_violations (id, streamer_id, platform, platform_user_id, display_name, category, decision, created_at)
            VALUES (?, 'page', 'twitch', ?, 'Viewer', ?, ?, 1)`,
        )
        .bind(id, user, category, decision);
    await insert("v1", "harassment", "hidden").run();
    await insert("v2", null, "banned").run();
    await expect(insert("v3", null, "hidden").run()).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert("v4", "spam", "banned").run()).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert("v5", "insult", "hidden").run()).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert("v6", "spam", "deleted").run()).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert("v7", "spam", "hidden", "").run()).rejects.toThrow(/CHECK constraint failed/);
    const columns = (
      await db.prepare("SELECT name FROM pragma_table_info('chat_violations')").all<{ name: string }>()
    ).results.map((row) => row.name);
    expect(columns).not.toContain("text");
    await db.prepare("DELETE FROM chat_violations").run();
  });

  it("makes held_posts (0074): kinds, flags and targets are checked, and the owner's read time is a column", async (): Promise<void> => {
    const insert = (
      id: string,
      kind: string,
      flag: string,
      entry: string | null,
      comment: string | null,
      payload = '{"title":"T"}',
    ): D1PreparedStatement =>
      db
        .prepare(
          `INSERT INTO held_posts (id, streamer_id, author_id, kind, entry_id, comment_id, payload, flag, created_at)
            VALUES (?, 'page', 'fan', ?, ?, ?, ?, ?, 1)`,
        )
        .bind(id, kind, entry, comment, payload, flag);
    await insert("h1", "topic", "harassment", null, null).run();
    await insert("h2", "comment", "self_harm", "topic", null, '{"text":"x"}').run();
    await insert("h3", "edit", "spam", "topic", "c1", '{"text":"x"}').run();
    await expect(insert("h4", "topic", "insult", null, null).run()).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert("h5", "story", "spam", null, null).run()).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert("h6", "comment", "spam", null, null).run()).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert("h7", "topic", "spam", "topic", null).run()).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert("h8", "edit", "spam", "topic", null).run()).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert("h9", "topic", "spam", null, null, "[1]").run()).rejects.toThrow(/CHECK constraint failed/);
    const columns = (
      await db.prepare("SELECT name FROM pragma_table_info('held_reads')").all<{ name: string }>()
    ).results.map((row) => row.name);
    expect(columns).toEqual(["user_id", "streamer_id", "read_at"]);
    await db.prepare("DELETE FROM held_posts").run();
  });

  it("rebuilds channel_connections (0069) for Instagram and grant_id, and keeps every connection and its tokens", async (): Promise<void> => {
    // A database of its own: the connections and their tokens must exist before the migration runs.
    const own: TestDatabase = await createTestDatabase({ migrate: false });
    try {
      const files: string[] = await migrationFiles();
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file < "0069"),
      );
      const connection = (id: string, platform: string): D1PreparedStatement =>
        own.db
          .prepare(
            `INSERT INTO channel_connections
              (id,streamer_id,platform,external_id,display_name,scopes,status,status_code,created_at,updated_at,
                data_read_at,last_event_at,support_events)
              VALUES (?1,'page',?2,?1,'Host','s',?3,?4,1,2,3,?5,1)`,
          )
          .bind(
            id,
            platform,
            id === "kick" ? "error" : "active",
            id === "kick" ? "delivery_failed" : null,
            id === "kick" ? null : 4,
          );
      const token = (id: string): D1PreparedStatement =>
        own.db
          .prepare(
            "INSERT INTO channel_tokens (connection_id,key_id,access_token,refresh_token,expires_at,updated_at) VALUES (?,'k1','sealed','r',9,5)",
          )
          .bind(id);
      await own.db.batch([
        own.db.prepare(
          "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('host','Host','host@example.test',1,1,1)",
        ),
        own.db.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host_page','Host')"),
        connection("twitch", "twitch"),
        connection("kick", "kick"),
        token("twitch"),
        token("kick"),
      ]);
      const read = async (sql: string): Promise<Record<string, unknown>[]> => (await own.db.prepare(sql).all()).results;
      const before = {
        connections: await read("SELECT * FROM channel_connections ORDER BY id"),
        tokens: await read("SELECT * FROM channel_tokens ORDER BY connection_id"),
      };
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file >= "0069"),
      );
      // The columns come in another order; each value stays, and the new `grant_id` starts null.
      const sorted = (rows: Record<string, unknown>[]): string =>
        JSON.stringify(rows.map((row) => Object.fromEntries(Object.entries(row).sort())));
      expect(sorted(await read("SELECT * FROM channel_connections ORDER BY id"))).toBe(
        sorted(before.connections.map((row) => ({ ...row, grant_id: null }))),
      );
      expect(await read("SELECT * FROM channel_tokens ORDER BY connection_id")).toEqual(before.tokens);
      expect(await read("SELECT name FROM sqlite_master WHERE name LIKE '%_0069'")).toEqual([]);
      expect(
        await read(
          "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='channel_connections' AND sql IS NOT NULL ORDER BY name",
        ),
      ).toEqual([
        { name: "channel_connections_platform_external_idx" },
        { name: "channel_connections_streamer_platform_idx" },
      ]);
      // Instagram connects; the other checks and the unique index stay; tokens still go with their connection.
      await connection("ig", "instagram").run();
      await expect(connection("tiktok", "tiktok").run()).rejects.toThrow(/CHECK constraint failed/);
      await expect(connection("ig2", "instagram").run()).rejects.toThrow(/UNIQUE constraint failed/);
      await expect(own.db.prepare("UPDATE channel_connections SET grant_id='' WHERE id='ig'").run()).rejects.toThrow(
        /CHECK constraint failed/,
      );
      await token("ig").run();
      await own.db.prepare("DELETE FROM channel_connections WHERE id='ig'").run();
      expect(await read("SELECT connection_id FROM channel_tokens ORDER BY connection_id")).toEqual([
        { connection_id: "kick" },
        { connection_id: "twitch" },
      ]);
      await own.db.prepare("DELETE FROM streamers WHERE id='page'").run();
      expect(await read("SELECT count(*) AS n FROM channel_connections")).toEqual([{ n: 0 }]);
      expect(await read("SELECT count(*) AS n FROM channel_tokens")).toEqual([{ n: 0 }]);
    } finally {
      await own.dispose();
    }
  }, 60_000);

  it("removes the game and the platform states of a stream with it, and checks their values (0065)", async (): Promise<void> => {
    const own: TestDatabase = await createTestDatabase();
    const publication = (state: string): D1PreparedStatement =>
      own.db
        .prepare(
          `INSERT INTO stream_event_publications (event_id,streamer_id,platform,state,updated_at)
            VALUES ('e1','s1','twitch',?,1)`,
        )
        .bind(state);
    try {
      await own.db.batch([
        own.db.prepare(
          "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('host','host','host@example.test',1,1,1)",
        ),
        own.db.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('s1','host','host_page','Host')"),
        own.db.prepare(`INSERT INTO stream_events (id,streamer_id,title,starts_at,duration_min,platform,url,tz,created_at,updated_at)
            VALUES ('e1','s1','Show',1,60,'twitch','https://example.test/','UTC',1,1)`),
        own.db.prepare("INSERT INTO stream_event_games (event_id,game_id,game_name) VALUES ('e1','33214','Fortnite')"),
      ]);
      await expect(publication("live").run()).rejects.toThrow(/CHECK/u);
      await publication("failed").run();
      await own.db.prepare("DELETE FROM stream_events WHERE id='e1'").run();
      for (const table of ["stream_event_games", "stream_event_publications"])
        expect(await own.db.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>("n")).toBe(0);
    } finally {
      await own.dispose();
    }
  });

  it("keeps one assistant action for each call key, and the actions go with the account (0064)", async (): Promise<void> => {
    const own: TestDatabase = await createTestDatabase();
    const action = (id: string, client: string): D1PreparedStatement =>
      own.db
        .prepare(
          `INSERT INTO assistant_actions (id,user_id,client_id,tool,call_key,entry_id,created_at)
            VALUES (?,'host',?,'create_suggestion','key-00000001','entry',1)`,
        )
        .bind(id, client);
    try {
      await own.db
        .prepare(
          "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('host','host','host@example.test',1,1,1)",
        )
        .run();
      await action("a", "claude").run();
      await expect(action("b", "claude").run()).rejects.toThrow(/UNIQUE/u);
      // The same key of another assistant is another call.
      await action("c", "chatgpt").run();
      await own.db.prepare("DELETE FROM user WHERE id='host'").run();
      expect(await own.db.prepare("SELECT count(*) AS n FROM assistant_actions").first<number>("n")).toBe(0);
    } finally {
      await own.dispose();
    }
  });

  it("keeps the saved switches, starts push off, and adds the push subscriptions of each account (0070)", async (): Promise<void> => {
    const own: TestDatabase = await createTestDatabase({ migrate: false });
    try {
      const files: string[] = await migrationFiles();
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file < "0070"),
      );
      await own.db.batch([
        own.db.prepare(
          "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('host','Host','host@example.test',1,1,1)",
        ),
        own.db.prepare(
          "INSERT INTO notification_preferences (user_id,replies,comments,polls_checked_at) VALUES ('host',0,0,5)",
        ),
      ]);
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file.startsWith("0070")),
      );
      expect(
        await own.db
          .prepare("SELECT * FROM notification_preferences")
          .all()
          .then((value) => value.results),
      ).toEqual([
        {
          user_id: "host",
          replies: 0,
          mentions: 1,
          topics: 1,
          polls: 1,
          comments: 0,
          poll_closed: 1,
          polls_checked_at: 5,
          push_replies: 0,
          push_mentions: 0,
          push_topics: 0,
          push_polls: 0,
          push_comments: 0,
          push_poll_closed: 0,
        },
      ]);
      await expect(own.db.prepare("UPDATE notification_preferences SET push_polls=2").run()).rejects.toThrow(/CHECK/u);
      const subscription = (id: string, endpoint: string, p256dh = "p".repeat(87)): D1PreparedStatement =>
        own.db
          .prepare(
            "INSERT INTO push_subscriptions (id,user_id,endpoint,p256dh,auth,created_at) VALUES (?,'host',?,?,?,1)",
          )
          .bind(id, endpoint, p256dh, "a".repeat(22));
      await subscription("one", "https://fcm.googleapis.com/fcm/send/one").run();
      await expect(subscription("two", "https://fcm.googleapis.com/fcm/send/one").run()).rejects.toThrow(/UNIQUE/u);
      await expect(subscription("three", "https://fcm.googleapis.com/x", "short").run()).rejects.toThrow(/CHECK/u);
      await own.db.prepare("DELETE FROM user WHERE id='host'").run();
      expect(await own.db.prepare("SELECT count(*) AS n FROM push_subscriptions").first<number>("n")).toBe(0);
    } finally {
      await own.dispose();
    }
  });

  it("adds the email digest settings, off, with their checks, and they go with the account (0076)", async (): Promise<void> => {
    const own: TestDatabase = await createTestDatabase();
    try {
      await own.db
        .prepare("INSERT INTO user (id,name,email,created_at,updated_at) VALUES ('a','A','a@example.test',1,1),('b','B','b@example.test',1,1)")
        .run();
      const add = (user: string, token: string): D1PreparedStatement =>
        own.db.prepare("INSERT INTO notification_emails (user_id,token,covered_at) VALUES (?,?,1)").bind(user, token);
      await add("a", "a".repeat(64)).run();
      expect(await own.db.prepare("SELECT * FROM notification_emails").first()).toMatchObject({
        replies: 0,
        mentions: 0,
        topics: 0,
        polls: 0,
        comments: 0,
        poll_closed: 0,
        daily: 0,
        sent_at: null,
      });
      await expect(add("b", "a".repeat(64)).run()).rejects.toThrow(/UNIQUE/u);
      await expect(add("b", "short").run()).rejects.toThrow(/CHECK/u);
      for (const column of ["poll_closed", "daily"])
        await expect(own.db.prepare(`UPDATE notification_emails SET ${column}=2`).run()).rejects.toThrow(/CHECK/u);
      await own.db.prepare("DELETE FROM user WHERE id='a'").run();
      expect(await own.db.prepare("SELECT count(*) AS n FROM notification_emails").first<number>("n")).toBe(0);
    } finally {
      await own.dispose();
    }
  });

  it("keeps the saved switches, starts the new kinds on, and keeps one open group for each target (0068)", async (): Promise<void> => {
    // A database of its own: the preferences must exist before the migration runs.
    const own: TestDatabase = await createTestDatabase({ migrate: false });
    try {
      const files: string[] = await migrationFiles();
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file < "0068"),
      );
      await own.db.batch([
        own.db.prepare(
          "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('host','Host','host@example.test',1,1,1)",
        ),
        own.db.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host_page','Host')"),
        own.db.prepare("INSERT INTO notification_preferences (user_id,replies,mentions) VALUES ('host',0,1)"),
      ]);
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file.startsWith("0068")),
      );
      expect(
        await own.db
          .prepare("SELECT * FROM notification_preferences")
          .all()
          .then((value) => value.results),
      ).toEqual([
        {
          user_id: "host",
          replies: 0,
          mentions: 1,
          topics: 1,
          polls: 1,
          comments: 1,
          poll_closed: 1,
          polls_checked_at: null,
        },
      ]);
      const group = (id: string, read: number, closed: number): D1PreparedStatement =>
        own.db
          .prepare(
            `INSERT INTO notification_groups (id,user_id,kind,streamer_id,target_id,first_at,last_at,read,closed)
              VALUES (?,'host','topic','page','page',1,1,?,?)`,
          )
          .bind(id, read, closed);
      // Only one group of a target is open. A closed group can be unread next to it.
      await group("read", 1, 1).run();
      await group("unread-closed", 0, 1).run();
      await group("open-1", 0, 0).run();
      await expect(group("open-2", 0, 0).run()).rejects.toThrow(/UNIQUE/u);
      await expect(group("bad", 0, 2).run()).rejects.toThrow(/CHECK/u);
      await expect(
        own.db
          .prepare(
            "INSERT INTO notification_groups (id,user_id,kind,streamer_id,target_id,first_at,last_at) VALUES ('x','host','like','page','page',1,1)",
          )
          .run(),
      ).rejects.toThrow(/CHECK/u);
      await own.db.prepare("DELETE FROM streamers WHERE id='page'").run();
      expect(await own.db.prepare("SELECT count(*) AS n FROM notification_groups").first<number>("n")).toBe(0);
    } finally {
      await own.dispose();
    }
  });

  it("keeps the assistant actions with an overlay change, and the restores go with the account (0067)", async (): Promise<void> => {
    const own: TestDatabase = await createTestDatabase();
    try {
      await own.db.batch([
        own.db.prepare(
          "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('host','host','host@example.test',1,1,1)",
        ),
        own.db.prepare(`INSERT INTO assistant_actions (id,user_id,client_id,tool,call_key,entry_id,created_at)
            VALUES ('a','host','claude','set_layer','key-00000001',NULL,1)`),
        own.db.prepare(`INSERT INTO assistant_overlay_restores (user_id,client_id,streamer_id,layers,layouts,revision,created_at)
            VALUES ('host','claude','s1','{}','{}',1,1)`),
      ]);
      const restore = own.db.prepare(`INSERT INTO assistant_overlay_restores
          (user_id,client_id,streamer_id,layers,layouts,revision,created_at) VALUES ('host','claude','s1','{}','{}',2,2)`);
      await expect(restore.run()).rejects.toThrow(/UNIQUE|PRIMARY/u);
      await own.db.prepare("DELETE FROM user WHERE id='host'").run();
      for (const table of ["assistant_actions", "assistant_overlay_restores"])
        expect(await own.db.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>("n")).toBe(0);
    } finally {
      await own.dispose();
    }
  });

  it("keeps each stream on the schedule until the owner hides it (0061)", async (): Promise<void> => {
    const column = await db
      .prepare("SELECT dflt_value, \"notnull\" FROM pragma_table_info('stream_events') WHERE name = 'hidden'")
      .first<{ dflt_value: string; notnull: number }>();
    expect(column).toEqual({ dflt_value: "false", notnull: 1 });
  });

  it("indexes the tips of a page by time, and not its refunds (0060)", async (): Promise<void> => {
    const { results } = await db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'tip_ledger_tips_idx'")
      .all<{ name: string; sql: string }>();
    expect(results).toHaveLength(1);
    expect(results[0].sql).toContain("(`streamer_id`,`occurred_at`)");
    expect(results[0].sql).toContain(`WHERE "tip_ledger"."kind" = 'tip'`);
  });

  it("removes the tip connections and the tip ledger with their page (0059)", async (): Promise<void> => {
    for (const table of ["tip_connections", "tip_ledger"]) {
      const keys = await db
        .prepare(`SELECT "table" AS target, "from" AS source, on_delete FROM pragma_foreign_key_list('${table}')`)
        .all<{ target: string; source: string; on_delete: string }>();
      expect(keys.results).toEqual([{ target: "streamers", source: "streamer_id", on_delete: "CASCADE" }]);
    }
  });

  it("marks each old YouTube source as unlisted until the next read, and keeps the others listed (0058)", async (): Promise<void> => {
    const { results } = await db
      .prepare(
        "SELECT platform, MIN(unlisted) AS low, MAX(unlisted) AS high FROM stream_event_sources GROUP BY platform",
      )
      .all<{ platform: string; low: number; high: number }>();
    expect(results).toEqual(
      expect.arrayContaining([
        { platform: "youtube", low: 1, high: 1 },
        { platform: "twitch", low: 0, high: 0 },
      ]),
    );
  });

  it("copies each mark to one manual range, and its stream to one link (0062)", async (): Promise<void> => {
    // A database of its own: the marks must exist before the migration runs.
    const own: TestDatabase = await createTestDatabase({ migrate: false });
    try {
      const files: string[] = await migrationFiles();
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file < "0062"),
      );
      await own.db.batch([
        own.db.prepare(
          "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('host','Host','host@example.test',1,1,1)",
        ),
        own.db.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host_page','Host')"),
        own.db.prepare(
          "INSERT INTO entries (id,streamer_id,author_id,kind,title,body,category,options,created_at) VALUES ('topic','page','host','topic','T','','','[]',1)",
        ),
        own.db.prepare(
          "INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES ('live','topic','host','Q1',1),('plain','topic','host','Q2',1),('open','topic','host','Q3',1),('none','topic','host','Q4',1)",
        ),
        own.db.prepare(
          `INSERT INTO stream_events (id,streamer_id,title,starts_at,duration_min,platform,url,tz,created_at,updated_at)
            VALUES ('event','page','Show',0,60,'twitch','https://www.twitch.tv/host','UTC',1,1)`,
        ),
        own.db.prepare(
          `INSERT INTO comment_answers (comment_id,streamer_id,marked_at,marked_by,platform,url,title,event_id,started_at,offset_s,ended_at,end_offset_s)
            VALUES ('live','page',50,'host','twitch','https://www.twitch.tv/videos/1','Show','event',20,30,90,70),
              ('plain','page',70,NULL,NULL,NULL,NULL,NULL,NULL,NULL,70,NULL),
              ('open','page',80,'host','youtube','https://www.youtube.com/watch?v=a','Live',NULL,10,5,NULL,NULL)`,
        ),
      ]);
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file.startsWith("0062")),
      );
      const rows = async (sql: string): Promise<unknown[]> => (await own.db.prepare(sql).all()).results;
      expect(
        await rows(
          `SELECT id,streamer_id,entry_id,comment_id,source,started_at,ended_at,ended_by,session_id,event_id,title,started_by
            FROM answer_ranges ORDER BY started_at`,
        ),
      ).toEqual([
        {
          id: "live",
          streamer_id: "page",
          entry_id: "topic",
          comment_id: "live",
          source: "manual",
          started_at: 50,
          ended_at: 90,
          ended_by: "manual",
          session_id: null,
          event_id: "event",
          title: "Show",
          started_by: "host",
        },
        {
          id: "plain",
          streamer_id: "page",
          entry_id: "topic",
          comment_id: "plain",
          source: "manual",
          started_at: 70,
          ended_at: 70,
          ended_by: "manual",
          session_id: null,
          event_id: null,
          title: null,
          started_by: null,
        },
        {
          id: "open",
          streamer_id: "page",
          entry_id: "topic",
          comment_id: "open",
          source: "manual",
          started_at: 80,
          ended_at: null,
          ended_by: null,
          session_id: null,
          event_id: null,
          title: "Live",
          started_by: "host",
        },
      ]);
      expect(await rows("SELECT * FROM answer_range_links ORDER BY range_id")).toEqual([
        {
          range_id: "live",
          platform: "twitch",
          url: "https://www.twitch.tv/videos/1",
          stream_started_at: 20,
          offset_s: 30,
          end_offset_s: 70,
          external_id: null,
        },
        {
          range_id: "open",
          platform: "youtube",
          url: "https://www.youtube.com/watch?v=a",
          stream_started_at: 10,
          offset_s: 5,
          end_offset_s: null,
          external_id: null,
        },
      ]);
      // The marks stay in their table until a later migration drops it.
      expect(await rows("SELECT count(*) AS n FROM comment_answers")).toEqual([{ n: 3 }]);
    } finally {
      await own.dispose();
    }
  });

  it("keeps the ranges of a reply (0062) whole: checks, one open range, and cascades", async (): Promise<void> => {
    await db.batch([
      db.prepare(
        "INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES ('c59','topic','fan','Q',1),('c59b','topic','fan','Q',1)",
      ),
      db.prepare(
        `INSERT INTO stream_events (id,streamer_id,title,starts_at,duration_min,platform,url,tz,created_at,updated_at)
          VALUES ('e59','page','Show',0,60,'twitch','https://www.twitch.tv/host','UTC',1,1)`,
      ),
      db.prepare(
        `INSERT INTO stream_sessions (id,streamer_id,status,started_at,started_by,summary,timeline,created_at,updated_at)
          VALUES ('s59','page','live',1,'twitch','{}','{}',1,1)`,
      ),
    ]);
    const range = (
      id: string,
      values: {
        comment?: string | null;
        source?: string;
        endedAt?: number | null;
        endedBy?: string | null;
        title?: string | null;
      },
    ): Promise<unknown> =>
      db
        .prepare(
          `INSERT INTO answer_ranges (id,streamer_id,entry_id,comment_id,source,started_at,ended_at,ended_by,session_id,event_id,title,started_by)
            VALUES (?,'page','topic',?,?,100,?,?,'s59','e59',?,'host')`,
        )
        .bind(
          id,
          values.comment === undefined ? "c59" : values.comment,
          values.source ?? "manual",
          values.endedAt ?? null,
          values.endedBy ?? null,
          values.title === undefined ? "Show" : values.title,
        )
        .run();
    // A source that is not known, an end without a reason, a reason without an end, an end before the start, a
    // reason that is not known, and a title that is empty or too long.
    for (const values of [
      { source: "robot" },
      { endedAt: 200 },
      { endedBy: "manual" },
      { endedAt: 99, endedBy: "manual" },
      { endedAt: 200, endedBy: "bored" },
      { title: "" },
      { title: "x".repeat(101) },
    ])
      await expect(range("bad", values)).rejects.toThrow(/CHECK constraint failed/);
    await range("r1", { endedAt: 200, endedBy: "manual" });
    await range("r2", {});
    // One reply in progress for each comment; an ended range and another comment do not count.
    await expect(range("r3", {})).rejects.toThrow(/UNIQUE constraint failed/);
    await range("r4", { comment: "c59b" });
    // One open automatic range of a topic and one of a comment for each page.
    await range("a1", { comment: null, source: "auto", title: null });
    await expect(range("a2", { comment: null, source: "auto" })).rejects.toThrow(/UNIQUE constraint failed/);
    await range("a3", { source: "auto" });
    await expect(range("a4", { comment: "c59b", source: "auto" })).rejects.toThrow(/UNIQUE constraint failed/);
    await range("a5", { comment: "c59b", source: "auto", endedAt: 100, endedBy: "next" });

    const link = (
      rangeId: string,
      platform: string,
      url: string,
      offset: number,
      end: number | null,
      external: string | null = null,
    ): Promise<unknown> =>
      db
        .prepare(
          "INSERT INTO answer_range_links (range_id,platform,url,stream_started_at,offset_s,end_offset_s,external_id) VALUES (?,?,?,0,?,?,?)",
        )
        .bind(rangeId, platform, url, offset, end, external)
        .run();
    const twitch = "https://www.twitch.tv/host";
    await expect(link("r1", "vimeo", twitch, 1, null)).rejects.toThrow(/CHECK constraint failed/);
    await expect(link("r1", "twitch", "http://www.twitch.tv/host", 1, null)).rejects.toThrow(/CHECK constraint failed/);
    await expect(link("r1", "twitch", twitch, -1, null)).rejects.toThrow(/CHECK constraint failed/);
    await expect(link("r1", "twitch", twitch, 172_801, null)).rejects.toThrow(/CHECK constraint failed/);
    await expect(link("r1", "twitch", twitch, 10, 9)).rejects.toThrow(/CHECK constraint failed/);
    await expect(link("r1", "twitch", twitch, 10, 20, "")).rejects.toThrow(/CHECK constraint failed/);
    await expect(link("nothing", "twitch", twitch, 10, 20)).rejects.toThrow(/FOREIGN KEY constraint failed/);
    await link("r1", "twitch", twitch, 10, 20, "9001");
    await link("r1", "kick", "https://kick.com/host", 10, null);
    // One link for each platform of a range.
    await expect(link("r1", "twitch", twitch, 10, 20)).rejects.toThrow(/UNIQUE constraint failed/);

    // A deleted report and a deleted scheduled stream keep the range.
    await db.batch([
      db.prepare("DELETE FROM stream_sessions WHERE id='s59'"),
      db.prepare("DELETE FROM stream_events WHERE id='e59'"),
    ]);
    expect(await db.prepare("SELECT session_id, event_id, title FROM answer_ranges WHERE id='r1'").first()).toEqual({
      session_id: null,
      event_id: null,
      title: "Show",
    });
    // A deleted comment takes its ranges, and a range takes its links. The range of the topic stays.
    await db.prepare("DELETE FROM entry_comments WHERE id IN ('c59','c59b')").run();
    expect((await db.prepare("SELECT id FROM answer_ranges ORDER BY id").all()).results).toEqual([{ id: "a1" }]);
    expect(await db.prepare("SELECT count(*) AS n FROM answer_range_links").first()).toEqual({ n: 0 });
    await db.prepare("DELETE FROM answer_ranges WHERE id='a1'").run();
  });

  it("keeps each old vote and its count, without a time (0052)", async (): Promise<void> => {
    const votes = await db
      .prepare(
        `SELECT (SELECT count(*) FROM entry_votes) AS n, (SELECT count(voted_at) FROM entry_votes) AS timed,
          (SELECT COALESCE(SUM(votes), 0) FROM entry_vote_counts) AS counted`,
      )
      .first<{ n: number; timed: number; counted: number }>();
    expect(votes?.n).toBeGreaterThan(0);
    expect(votes).toMatchObject({ timed: 0, counted: votes?.n });
    const indexes = await db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='index'
          AND name IN ('entry_votes_time_idx','stream_events_starts_idx') ORDER BY name`,
      )
      .all<{ name: string }>();
    expect(indexes.results.map((row: { name: string }): string => row.name)).toEqual([
      "entry_votes_time_idx",
      "stream_events_starts_idx",
    ]);
  });

  it("adds the OAuth tables (0057), and a grant and its tokens go with the account", async (): Promise<void> => {
    const own: TestDatabase = await createTestDatabase();
    const count = async (table: string): Promise<number> =>
      (await own.db.prepare(`SELECT count(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? -1;
    try {
      await own.db.batch([
        own.db.prepare(
          "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('host','host','host@example.test',1,1,1)",
        ),
        own.db.prepare(
          `INSERT INTO oauth_client (id,client_id,redirect_uris)
            VALUES ('c','https://claude.ai/oauth/mcp-oauth-client-metadata','["https://claude.ai/api/mcp/auth_callback"]')`,
        ),
        own.db.prepare(
          `INSERT INTO oauth_consent (id,client_id,user_id,scopes)
            VALUES ('g','https://claude.ai/oauth/mcp-oauth-client-metadata','host','["read"]')`,
        ),
        own.db.prepare(
          `INSERT INTO oauth_refresh_token (id,token,client_id,user_id,scopes)
            VALUES ('r','hash','https://claude.ai/oauth/mcp-oauth-client-metadata','host','["read"]')`,
        ),
        own.db.prepare(
          `INSERT INTO oauth_access_token (id,token,client_id,user_id,refresh_id,scopes)
            VALUES ('a','hash','https://claude.ai/oauth/mcp-oauth-client-metadata','host','r','["read"]')`,
        ),
      ]);
      await own.db.prepare("DELETE FROM user WHERE id='host'").run();
      for (const table of ["oauth_consent", "oauth_refresh_token", "oauth_access_token"])
        expect(await count(table), table).toBe(0);
      expect(await count("oauth_client")).toBe(1);
      for (const table of ["jwks", "oauth_resource", "oauth_client_resource", "oauth_client_assertion"])
        expect(await count(table), table).toBe(0);
    } finally {
      await own.dispose();
    }
  });

  it("keeps the chatbot settings when 0056 makes their table again", async (): Promise<void> => {
    const row = await db
      .prepare("SELECT length(settings) AS size, updated_at FROM chat_bot_settings WHERE streamer_id='page'")
      .first<{ size: number; updated_at: number }>();
    expect(row).toEqual({ size: 3_900 + '{"v":1,"a":""}'.length, updated_at: 7 });
  });

  it("adds the chatbot settings (0054, 0056) with their check, and their row goes with the page", async (): Promise<void> => {
    const own: TestDatabase = await createTestDatabase();
    try {
      await own.db.batch([
        own.db.prepare(
          "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('host','host','host@example.test',1,1,1)",
        ),
        own.db.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host_page','Host')"),
        own.db.prepare("INSERT INTO chat_bot_settings (streamer_id,settings,updated_at) VALUES ('page','{\"v\":1}',1)"),
      ]);
      // 0056 made the table again for longer settings: the row stays, and the check holds at 16,000 characters.
      await own.db
        .prepare("UPDATE chat_bot_settings SET settings=? WHERE streamer_id='page'")
        .bind(`{"a":"${"x".repeat(15_000)}"}`)
        .run();
      for (const settings of ["[]", "not json", `{"a":"${"x".repeat(16_000)}"}`])
        await expect(
          own.db
            .prepare("INSERT OR REPLACE INTO chat_bot_settings (streamer_id,settings,updated_at) VALUES ('page',?,2)")
            .bind(settings)
            .run(),
        ).rejects.toThrow(/CHECK constraint failed/);
      await own.db.prepare("DELETE FROM streamers WHERE id='page'").run();
      const left = await own.db.prepare("SELECT count(*) AS n FROM chat_bot_settings").first<{ n: number }>();
      expect(left?.n).toBe(0);
    } finally {
      await own.dispose();
    }
  });

  it("adds the times of deleted reports (0053) with their check, and their rows go with the page", async (): Promise<void> => {
    const own: TestDatabase = await createTestDatabase();
    try {
      await own.db.batch([
        own.db.prepare(
          "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('host','host','host@example.test',1,1,1)",
        ),
        own.db.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host_page','Host')"),
        own.db.prepare("INSERT INTO stream_report_deletions (streamer_id,started_at,ended_at) VALUES ('page',10,20)"),
      ]);
      await expect(
        own.db
          .prepare("INSERT INTO stream_report_deletions (streamer_id,started_at,ended_at) VALUES ('page',30,20)")
          .run(),
      ).rejects.toThrow(/CHECK constraint failed/);
      await own.db.prepare("DELETE FROM streamers WHERE id='page'").run();
      const left = await own.db.prepare("SELECT count(*) AS n FROM stream_report_deletions").first<{ n: number }>();
      expect(left?.n).toBe(0);
    } finally {
      await own.dispose();
    }
  });

  it("adds the stream sessions (0052) with their checks, and their rows go with the page and the entry", async (): Promise<void> => {
    const own: TestDatabase = await createTestDatabase();
    const run = (sql: string): Promise<D1Result> => own.db.prepare(sql).run();
    const rejects = async (sql: string, pattern: RegExp = /CHECK constraint failed/): Promise<void> => {
      await expect(run(sql)).rejects.toThrow(pattern);
    };
    const count = async (table: string): Promise<number> =>
      (await own.db.prepare(`SELECT count(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? -1;
    // A session row with the given columns. The other columns have valid values.
    const session = (id: string, columns: Record<string, string | number>): string => {
      const row: Record<string, string | number> = {
        id,
        streamer_id: "page",
        status: "live",
        started_at: 10,
        started_by: "twitch",
        summary: "{}",
        timeline: "{}",
        created_at: 1,
        updated_at: 1,
        ...columns,
      };
      const values: string[] = Object.values(row).map((value: string | number): string =>
        typeof value === "number" ? String(value) : `'${value}'`,
      );
      return `INSERT INTO stream_sessions (${Object.keys(row).join(",")}) VALUES (${values.join(",")})`;
    };
    try {
      await own.db.batch([
        own.db.prepare(
          `INSERT INTO user (id,name,email,email_verified,created_at,updated_at)
            SELECT value, value, value||'@example.test', 1, 1, 1 FROM json_each('["host","fan"]')`,
        ),
        own.db.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host_page','Host')"),
        own.db.prepare(`INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at) VALUES
          ('topic','page','fan','topic','Topic','[]',1), ('poll','page','host','choice','Poll','["x","y"]',1)`),
        own.db.prepare(
          `INSERT INTO stream_events (id,streamer_id,title,starts_at,duration_min,platform,url,tz,created_at,updated_at)
            VALUES ('ev','page','Show',1,60,'twitch','https://twitch.tv/host','UTC',1,1)`,
        ),
      ]);
      // A live session has no end. An ended session has a reason and an end at or after its start.
      await run(session("live", { event_id: "ev", title: "t".repeat(140) }));
      await run(session("ended", { status: "ended", started_by: "schedule", ended_at: 10, ended_by: "lost" }));
      await run(session("large", { timeline: `{"a":"${"x".repeat(98_296)}"}` }));
      await rejects(session("s1", { status: "paused" }));
      await rejects(session("s2", { ended_at: 20 }));
      await rejects(session("s3", { ended_by: "provider" }));
      await rejects(session("s4", { status: "ended", ended_at: 20 }));
      await rejects(session("s4b", { status: "ended", ended_by: "provider" }));
      await rejects(session("s5", { status: "ended", ended_at: 9, ended_by: "provider" }));
      await rejects(session("s6", { status: "ended", ended_at: 20, ended_by: "offline" }));
      await rejects(session("s7", { started_by: "tiktok" }));
      await rejects(session("s8", { title: "t".repeat(141) }));
      await rejects(session("s9", { summary: "not json" }));
      await rejects(session("s10", { timeline: "[]" }));
      await rejects(session("s11", { summary: `{"a":"${"x".repeat(16_384)}"}` }));
      await rejects(session("s12", { timeline: `{"a":"${"x".repeat(98_304)}"}` }));
      await rejects(session("s13", { event_id: "gone" }), /FOREIGN KEY/);
      await own.db.batch([
        own.db.prepare("INSERT INTO stream_session_polls (session_id,entry_id,votes) VALUES ('live','poll',0)"),
        own.db.prepare(
          `INSERT INTO stream_session_topics (session_id,entry_id,first_featured_at,times)
            VALUES ('live','topic',10,1), ('ended','topic',10,2)`,
        ),
        own.db.prepare(
          "INSERT INTO stream_features (streamer_id,entry_id,featured_at) VALUES ('page','topic',10), ('page','topic',11)",
        ),
      ]);
      await rejects("INSERT INTO stream_session_polls (session_id,entry_id,votes) VALUES ('ended','poll',-1)");
      await rejects(
        "INSERT INTO stream_session_topics (session_id,entry_id,first_featured_at,times) VALUES ('large','topic',10,0)",
      );
      await rejects(
        "INSERT INTO stream_session_polls (session_id,entry_id,votes) VALUES ('none','poll',1)",
        /FOREIGN KEY/,
      );
      await rejects(
        "INSERT INTO stream_features (streamer_id,entry_id,featured_at) VALUES ('page','none',12)",
        /FOREIGN KEY/,
      );
      await rejects(
        "INSERT INTO stream_features (streamer_id,entry_id,featured_at) VALUES ('page','topic',10)",
        /UNIQUE/,
      );
      // A deleted stream of the schedule keeps its session. A deleted session takes its polls and topics.
      await run("DELETE FROM stream_events WHERE id='ev'");
      expect(await own.db.prepare("SELECT event_id FROM stream_sessions WHERE id='live'").first()).toEqual({
        event_id: null,
      });
      await run("DELETE FROM stream_sessions WHERE id='ended'");
      expect(await count("stream_session_topics")).toBe(1);
      // A deleted topic or poll takes its rows, and the sessions stay.
      await run("DELETE FROM entries WHERE id IN ('topic','poll')");
      for (const table of ["stream_session_polls", "stream_session_topics", "stream_features"])
        expect(await count(table), table).toBe(0);
      expect(await count("stream_sessions")).toBe(2);
      // A deleted page takes its sessions, their rows, and its features.
      await own.db.batch([
        own.db.prepare(
          "INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at) VALUES ('t2','page','fan','topic','T','[]',1)",
        ),
        own.db.prepare("INSERT INTO stream_features (streamer_id,entry_id,featured_at) VALUES ('page','t2',1)"),
        own.db.prepare(
          "INSERT INTO stream_session_topics (session_id,entry_id,first_featured_at,times) VALUES ('live','t2',1,1)",
        ),
      ]);
      await run("DELETE FROM streamers WHERE id='page'");
      for (const table of ["stream_sessions", "stream_session_topics", "stream_features"])
        expect(await count(table), table).toBe(0);
    } finally {
      await own.dispose();
    }
  }, 60_000);

  it("turns the support events on for each old connection that can read them (0051), and keeps the rows and tokens", async (): Promise<void> => {
    // A database of its own: the connections must exist before the migration runs.
    const own: TestDatabase = await createTestDatabase({ migrate: false });
    try {
      const files: string[] = await migrationFiles();
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file < "0051"),
      );
      const chat: string = "user:read:chat user:bot channel:bot";
      const support: string = "moderator:read:followers channel:read:subscriptions bits:read";
      // Each row: the page, the platform, the scopes and the switch of before.
      const rows: [string, string, string, number][] = [
        // A Twitch channel from before the support events: no scope for them.
        ["a", "twitch", chat, 0],
        // The streamer gave the scopes and then turned the switch off, in each order of the scopes.
        ["b", "twitch", `${chat} ${support}`, 0],
        ["c", "twitch", `bits:read ${chat} channel:read:subscriptions moderator:read:followers`, 0],
        // Two of the three scopes, and a longer scope that only ends like one of them, are not enough.
        ["d", "twitch", `${chat} moderator:read:followers bits:read`, 0],
        ["e", "twitch", `${chat} moderator:read:followers channel:read:subscriptions extra:bits:read`, 0],
        ["f", "twitch", `${chat} ${support}`, 1],
        // YouTube and Kick need no scope for the support events.
        ["a", "youtube", "https://www.googleapis.com/auth/youtube.readonly", 0],
        ["a", "kick", "user:read channel:read events:subscribe", 0],
        ["b", "kick", "user:read channel:read events:subscribe", 1],
        ["b", "youtube", "", 0],
      ];
      const pages: string = JSON.stringify(["a", "b", "c", "d", "e", "f"]);
      await own.db.batch([
        own.db
          .prepare(
            `INSERT INTO user (id,name,email,email_verified,created_at,updated_at)
              SELECT value, 'Host', value||'@example.test', 1, 1, 1 FROM json_each(?)`,
          )
          .bind(pages),
        own.db
          .prepare(
            "INSERT INTO streamers (id,owner_id,handle,name) SELECT value, value, 'page_'||value, 'Host' FROM json_each(?)",
          )
          .bind(pages),
        ...rows.map(
          ([page, platform, scopes, on]: [string, string, string, number]): D1PreparedStatement =>
            own.db
              .prepare(
                `INSERT INTO channel_connections
                (id,streamer_id,platform,external_id,display_name,scopes,status,created_at,updated_at,support_events)
                VALUES (?1,?2,?3,?1,'Host',?4,'active',1,7,?5)`,
              )
              .bind(`${page}-${platform}`, page, platform, scopes, on),
        ),
        own.db.prepare(
          `INSERT INTO channel_tokens (connection_id,key_id,access_token,updated_at)
            SELECT id, 'k1', 'sealed-'||id, 1 FROM channel_connections`,
        ),
      ]);
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file >= "0051"),
      );
      const after = await own.db
        .prepare("SELECT id, support_events, scopes, status, updated_at FROM channel_connections ORDER BY id")
        .all<{ id: string; support_events: number; scopes: string; status: string; updated_at: number }>();
      expect(after.results.map((row): [string, number] => [row.id, row.support_events])).toEqual([
        ["a-kick", 1],
        ["a-twitch", 0],
        ["a-youtube", 1],
        ["b-kick", 1],
        ["b-twitch", 1],
        ["b-youtube", 1],
        ["c-twitch", 1],
        ["d-twitch", 0],
        ["e-twitch", 0],
        ["f-twitch", 1],
      ]);
      // Nothing else of a row changes: the old Twitch channel keeps its chat, and the status clock stands.
      expect(after.results.every((row): boolean => row.status === "active" && row.updated_at === 7)).toBe(true);
      expect(after.results.map((row): string => row.scopes).sort()).toEqual(rows.map((row): string => row[2]).sort());
      const tokens = await own.db
        .prepare("SELECT connection_id, access_token FROM channel_tokens ORDER BY connection_id")
        .all();
      expect(tokens.results).toEqual(
        after.results.map(
          (row): Record<string, string> => ({ connection_id: row.id, access_token: `sealed-${row.id}` }),
        ),
      );
    } finally {
      await own.dispose();
    }
  }, 60_000);

  it("adds the support events switch (0049) in place: an old connection keeps its tokens and has the switch off", async (): Promise<void> => {
    // A database of its own: the connection and its tokens must exist before the migration runs.
    const own: TestDatabase = await createTestDatabase({ migrate: false });
    try {
      const files: string[] = await migrationFiles();
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file < "0049"),
      );
      const connection = (
        id: string,
        external: string,
        columns: string = "",
        values: string = "",
      ): D1PreparedStatement =>
        own.db
          .prepare(
            `INSERT INTO channel_connections (id,streamer_id,platform,external_id,display_name,scopes,created_at,updated_at${columns})
              VALUES (?,'page',?,?,'Host','user:read:chat',1,1${values})`,
          )
          .bind(id, id, external);
      await own.db.batch([
        own.db.prepare(
          "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('host','Host','host@example.test',1,1,1)",
        ),
        own.db.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host_page','Host')"),
        connection("twitch", "111"),
        own.db.prepare(
          "INSERT INTO channel_tokens (connection_id,key_id,access_token,updated_at) VALUES ('twitch','k1','sealed',1)",
        ),
      ]);
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file >= "0049"),
      );
      // No rebuild of the table: a rebuild deletes the token rows through their cascade.
      expect(await own.db.prepare("SELECT id, scopes, support_events FROM channel_connections").all()).toMatchObject({
        results: [{ id: "twitch", scopes: "user:read:chat", support_events: 0 }],
      });
      expect(await own.db.prepare("SELECT connection_id, access_token FROM channel_tokens").all()).toMatchObject({
        results: [{ connection_id: "twitch", access_token: "sealed" }],
      });
      const column = await own.db
        .prepare(
          "SELECT name, \"notnull\", dflt_value FROM pragma_table_info('channel_connections') WHERE name='support_events'",
        )
        .all();
      expect(column.results).toEqual([{ name: "support_events", notnull: 1, dflt_value: "false" }]);
      // A row from a Worker from before the migration has no value: the switch is off.
      await connection("youtube", "UC1").run();
      await connection("kick", "333", ",support_events", ",1").run();
      expect(
        (await own.db.prepare("SELECT id, support_events FROM channel_connections ORDER BY id").all()).results,
      ).toEqual([
        { id: "kick", support_events: 1 },
        { id: "twitch", support_events: 0 },
        { id: "youtube", support_events: 0 },
      ]);
      await expect(
        own.db.prepare("UPDATE channel_connections SET support_events=2 WHERE id='kick'").run(),
      ).rejects.toThrow(/CHECK/);
      // The unique indexes of the table are still there.
      const indexes = await own.db
        .prepare("SELECT name FROM pragma_index_list('channel_connections') WHERE \"unique\"=1 ORDER BY name")
        .all();
      expect(indexes.results.map((row) => row.name)).toEqual(
        expect.arrayContaining([
          "channel_connections_platform_external_idx",
          "channel_connections_streamer_platform_idx",
        ]),
      );
    } finally {
      await own.dispose();
    }
  }, 60_000);

  it("adds a key for each output (0046): an old key is horizontal, or vertical for a page that shows vertical", async (): Promise<void> => {
    // A database of its own: the layers of the pages decide the result, and the other tests read those rows.
    const own: TestDatabase = await createTestDatabase({ migrate: false });
    try {
      const files: string[] = await migrationFiles();
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file < "0046"),
      );
      const hash = (letter: string): string => letter.repeat(64);
      const pages: [id: string, layers: string | null][] = [
        ["wide", "{}"],
        ["set-wide", '{"v":3,"orientation":"horizontal"}'],
        ["tall", '{"v":3,"orientation":"vertical","cells":{"vertical":{"chat":{"c":0,"r":0,"w":6,"h":4}}}}'],
        // A page that made a link and never saved the overlay has no state row.
        ["no-state", null],
        // A page that shows the vertical orientation and has no link gets no row.
        ["tall-no-key", '{"orientation":"vertical"}'],
      ];
      await own.db.batch([
        // One owner for each page.
        ...pages.flatMap(([id, layers]: [string, string | null], index: number): D1PreparedStatement[] => [
          own.db
            .prepare("INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES (?,?,?,1,1,1)")
            .bind(`host-${index}`, `Host ${index}`, `host${index}@example.test`),
          own.db
            .prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES (?,?,?,?)")
            .bind(id, `host-${index}`, `page_${index}`, id),
          ...(layers === null
            ? []
            : [
                own.db
                  .prepare("INSERT INTO overlay_state (streamer_id,updated_at,layers) VALUES (?,1,?)")
                  .bind(id, layers),
              ]),
          ...(id === "tall-no-key"
            ? []
            : [
                own.db
                  .prepare(
                    "INSERT INTO overlay_keys (streamer_id,key_hash,key_sealed,key_id,created_at) VALUES (?,?,?,?,?)",
                  )
                  .bind(id, hash(String(index)), `sealed-${id}`, "a", 100 + index),
              ]),
        ]),
      ]);
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file >= "0046"),
      );
      const { results } = await own.db.prepare("SELECT * FROM overlay_keys ORDER BY created_at").all();
      const row = (id: string, index: number, output: string): Record<string, unknown> => ({
        streamer_id: id,
        key_hash: hash(String(index)),
        key_sealed: `sealed-${id}`,
        key_id: "a",
        created_at: 100 + index,
        output,
        other_key_hash: null,
        other_key_sealed: null,
        other_key_id: null,
        other_created_at: null,
      });
      expect(results).toEqual([
        row("wide", 0, "horizontal"),
        row("set-wide", 1, "horizontal"),
        row("tall", 2, "vertical"),
        row("no-state", 3, "horizontal"),
      ]);
      // A new row takes the horizontal output without a value, as a Worker from before the migration writes it.
      await own.db
        .prepare("INSERT INTO overlay_keys (streamer_id,key_hash,created_at) VALUES ('tall-no-key',?,1)")
        .bind(hash("f"))
        .run();
      expect(await own.db.prepare("SELECT output FROM overlay_keys WHERE streamer_id='tall-no-key'").first()).toEqual({
        output: "horizontal",
      });
      // The layers of the pages did not change.
      expect(
        (await own.db.prepare("SELECT streamer_id, layers FROM overlay_state ORDER BY streamer_id").all()).results,
      ).toEqual(
        pages
          .filter(([, layers]: [string, string | null]): boolean => layers !== null)
          .map(([id, layers]: [string, string | null]) => ({ streamer_id: id, layers }))
          .sort((a, b) => a.streamer_id.localeCompare(b.streamer_id)),
      );
    } finally {
      await own.dispose();
    }
  }, 60_000);

  it("joins a stream that each platform holds with a different title into the older entry (0044)", async (): Promise<void> => {
    const rows = async (sql: string): Promise<unknown[]> => (await db.prepare(sql).all()).results;
    expect(
      await rows(
        "SELECT id FROM stream_events WHERE id IN ('tw1','yt1','yt2','tw2','own','yt3','chA','chB','chC') ORDER BY id",
      ),
    ).toEqual([{ id: "chA" }, { id: "chC" }, { id: "own" }, { id: "tw1" }, { id: "tw2" }, { id: "yt2" }]);
    expect(
      await rows(
        "SELECT external_id, event_id FROM stream_event_sources WHERE external_id LIKE 'seg%' OR external_id LIKE 'vid%' ORDER BY external_id",
      ),
    ).toEqual([
      { external_id: "seg1", event_id: "tw1" },
      { external_id: "segA", event_id: "chA" },
      { external_id: "segC", event_id: "chC" },
      { external_id: "vid1", event_id: "tw1" },
      // Both entries already hold a YouTube link: they stay apart.
      { external_id: "vid2", event_id: "yt2" },
      { external_id: "vid3", event_id: "own" },
      { external_id: "vid9", event_id: "tw2" },
      { external_id: "vidB", event_id: "chA" },
    ]);
    expect(await rows("SELECT name FROM sqlite_master WHERE name='merge_0044'")).toEqual([]);

    expect(
      await rows("SELECT event_id FROM stream_event_topics WHERE entry_id='topic' AND event_id IN ('tw1','yt1')"),
    ).toEqual([{ event_id: "tw1" }]);
  });

  it("completes each earlier mark (0055), checks the end, and drops the lead", async (): Promise<void> => {
    // A database of its own: the marks must exist before the migration runs.
    const own: TestDatabase = await createTestDatabase({ migrate: false });
    try {
      const files: string[] = await migrationFiles();
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file < "0055"),
      );
      await own.db.batch([
        own.db.prepare(
          "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('host','Host','host@example.test',1,1,1)",
        ),
        own.db.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host_page','Host')"),
        own.db.prepare("INSERT INTO answer_settings (streamer_id,lead_s) VALUES ('page',600)"),
        own.db.prepare(
          "INSERT INTO entries (id,streamer_id,author_id,kind,title,body,category,options,created_at) VALUES ('topic','page','host','topic','T','','','[]',1)",
        ),
        own.db.prepare(
          "INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES ('live','topic','host','Q1',1),('plain','topic','host','Q2',1),('new','topic','host','Q3',1)",
        ),
        own.db.prepare(
          `INSERT INTO comment_answers (comment_id,streamer_id,marked_at,platform,url,title,started_at,offset_s)
            VALUES ('live','page',50,'twitch','https://www.twitch.tv/host','Show',0,30),('plain','page',70,NULL,NULL,NULL,NULL,NULL)`,
        ),
      ]);
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file.startsWith("0055")),
      );
      expect(
        (
          await own.db
            .prepare("SELECT comment_id, ended_at, offset_s, end_offset_s FROM comment_answers ORDER BY comment_id")
            .all()
        ).results,
      ).toEqual([
        { comment_id: "live", ended_at: 50, offset_s: 30, end_offset_s: null },
        { comment_id: "plain", ended_at: 70, offset_s: null, end_offset_s: null },
      ]);
      expect(
        await own.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='answer_settings'").first(),
      ).toEqual({ n: 0 });
      const insert = (endedAt: number | null, endOffset: number | null, offset: number | null): Promise<unknown> =>
        own.db
          .prepare(
            `INSERT INTO comment_answers (comment_id,streamer_id,marked_at,platform,url,title,started_at,offset_s,ended_at,end_offset_s)
              VALUES ('new','page',100,?,?,?,?,?,?,?)`,
          )
          .bind(
            offset === null ? null : "twitch",
            offset === null ? null : "https://www.twitch.tv/host",
            offset === null ? null : "Show",
            offset === null ? null : 0,
            offset,
            endedAt,
            endOffset,
          )
          .run();
      // An end before the start, an end time code before the start time code, and an end time code without an end
      // or without a stream.
      for (const [endedAt, endOffset, offset] of [
        [99, null, 30],
        [200, 29, 30],
        [null, 40, 30],
        [200, 40, null],
        [200, 172_801, 30],
      ] as const)
        await expect(insert(endedAt, endOffset, offset), `${endedAt} ${endOffset} ${offset}`).rejects.toThrow(
          /CHECK constraint failed/,
        );
      await insert(200, 30, 30);
    } finally {
      await own.dispose();
    }
  }, 60_000);

  it("moves the answered mark of a joined entry to the entry that stays (0044)", async (): Promise<void> => {
    // A database of its own: the marks must exist before the migration runs.
    const own: TestDatabase = await createTestDatabase({ migrate: false });
    try {
      const files: string[] = await migrationFiles();
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file < "0044"),
      );
      const event = (id: string, startsAt: number, platform: string, createdAt: number): D1PreparedStatement =>
        own.db
          .prepare(
            `INSERT INTO stream_events (id,streamer_id,title,starts_at,duration_min,platform,url,tz,imported,created_at,updated_at)
              VALUES (?,'page',?,?,60,?,'https://www.twitch.tv/host','UTC',1,?,1)`,
          )
          .bind(id, id, startsAt, platform, createdAt);
      const hour = 3_600_000;
      await own.db.batch([
        own.db.prepare(
          "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('host','Host','host@example.test',1,1,1)",
        ),
        own.db.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host_page','Host')"),
        own.db.prepare(
          "INSERT INTO entries (id,streamer_id,author_id,kind,title,body,category,options,created_at) VALUES ('topic','page','host','topic','T','','','[]',1)",
        ),
        own.db.prepare(
          "INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES ('joined','topic','host','Q1',1),('kept','topic','host','Q2',1)",
        ),
        // "yt" joins "tw", which starts 10 minutes earlier; "other" stays apart.
        event("tw", 100 * hour, "twitch", 1),
        event("yt", 100 * hour + 10 * 60_000, "youtube", 2),
        event("other", 200 * hour, "youtube", 2),
        own.db.prepare(
          `INSERT INTO comment_answers (comment_id,streamer_id,marked_at,platform,url,title,event_id,started_at,offset_s)
            VALUES ('joined','page',1,'youtube','https://www.twitch.tv/host','Tube title','yt',0,30),
              ('kept','page',1,'youtube','https://www.twitch.tv/host','Other title','other',0,45)`,
        ),
      ]);
      await applyMigrations(
        own.db,
        files.filter((file: string): boolean => file === "0044_schedule_merge_platforms.sql"),
      );
      expect(
        (
          await own.db
            .prepare("SELECT comment_id, event_id, offset_s, title FROM comment_answers ORDER BY comment_id")
            .all()
        ).results,
      ).toEqual([
        { comment_id: "joined", event_id: "tw", offset_s: 30, title: "Tube title" },
        { comment_id: "kept", event_id: "other", offset_s: 45, title: "Other title" },
      ]);
    } finally {
      await own.dispose();
    }
  }, 60_000);

  it("adds the saved layouts of the overlay (0047), with no layout for old rows", async (): Promise<void> => {
    const rows = await db.prepare("SELECT layouts FROM overlay_state").all<{ layouts: string }>();
    expect(rows.results.length).toBeGreaterThan(0);
    for (const row of rows.results) expect(row.layouts).toBe("{}");
  });

  it("adds the category and the picture of a stream source (0045), empty for old rows", async (): Promise<void> => {
    expect(
      await db.prepare("SELECT category, image_url FROM stream_event_sources WHERE external_id='seg1'").first(),
    ).toEqual({
      category: null,
      image_url: null,
    });
  });

  it("adds the imported flag (0040) and keeps each stream and its topic links", async (): Promise<void> => {
    expect(await db.prepare("SELECT imported FROM stream_events WHERE id='ev39'").first()).toEqual({ imported: 0 });
    expect(await db.prepare("SELECT count(*) AS n FROM stream_event_topics WHERE event_id='ev39'").first()).toEqual({
      n: 1,
    });
    await expect(db.prepare("UPDATE stream_events SET imported=2 WHERE id='ev39'").run()).rejects.toThrow(/CHECK/);
    // A source keeps its row without the stream when the owner deletes the stream.
    await db
      .prepare(
        "INSERT INTO stream_event_sources (streamer_id,platform,external_id,event_id,url,read_at) VALUES ('page','twitch','seg','ev39','https://www.twitch.tv/host',1)",
      )
      .run();
    await db.prepare("DELETE FROM stream_events WHERE id='ev39'").run();
    expect(await db.prepare("SELECT event_id FROM stream_event_sources WHERE external_id='seg'").first()).toEqual({
      event_id: null,
    });
    await expect(
      db
        .prepare(
          "INSERT INTO stream_event_sources (streamer_id,platform,external_id,url,read_at) VALUES ('page','tiktok','x','https://tiktok.com/x',1)",
        )
        .run(),
    ).rejects.toThrow(/CHECK/);
  });

  it("adds comment revisions (0041) that go with their comment and hold a JSON array of mentions", async (): Promise<void> => {
    await db
      .prepare("INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES ('c9','topic','fan','New',1)")
      .run();
    await expect(
      db
        .prepare(
          "INSERT INTO comment_revisions (comment_id,text,mentions,written_at,edited_at) VALUES ('c9','Old','{}',1,2)",
        )
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);
    await db
      .prepare(
        "INSERT INTO comment_revisions (comment_id,text,mentions,written_at,edited_at) VALUES ('c9','Old','[]',1,2)",
      )
      .run();
    await db.prepare("DELETE FROM entry_comments WHERE id='c9'").run();
    expect(await db.prepare("SELECT count(*) AS n FROM comment_revisions").first()).toEqual({ n: 0 });
  });

  it("adds answered marks (0043) that go with their comment and hold a stream only as a whole", async (): Promise<void> => {
    await db
      .prepare("INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES ('c10','topic','fan','Q',1)")
      .run();
    await expect(
      db
        .prepare(
          "INSERT INTO comment_answers (comment_id,streamer_id,marked_at,platform) VALUES ('c10','page',1,'twitch')",
        )
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);
    await db
      .prepare(
        `INSERT INTO comment_answers (comment_id,streamer_id,marked_at,platform,url,title,started_at,offset_s)
          VALUES ('c10','page',1,'twitch','https://www.twitch.tv/host','Show',0,30)`,
      )
      .run();
    await db.prepare("DELETE FROM entry_comments WHERE id='c10'").run();
    expect(await db.prepare("SELECT count(*) AS n FROM comment_answers WHERE comment_id='c10'").first()).toEqual({
      n: 0,
    });
  });

  it("deletes each stored translation (0036 and 0038), so the job makes them again", (): void => {
    for (const table of TRANSLATION_TABLES) expect(afterReset[table], table).toBe(0);
  });

  it("deletes the results without a translation and the names in Cyrillic letters (0039)", async (): Promise<void> => {
    const rows = async (sql: string): Promise<unknown[]> => (await db.prepare(sql).all()).results;
    expect(await rows("SELECT locale, text FROM comment_translations ORDER BY locale")).toEqual([
      { locale: "pl", text: "Misha, cześć" },
      { locale: "ru", text: "Миша, привет" },
    ]);
    expect(await rows("SELECT locale FROM entry_translations ORDER BY locale")).toEqual([{ locale: "en" }]);
    expect(await rows("SELECT locale FROM page_translations ORDER BY locale")).toEqual([{ locale: "en" }]);
  });

  it("rebuilds overlay_state (0032) with every row, column, default and foreign key", async (): Promise<void> => {
    expect(overlayBefore.rows).toHaveLength(2);
    // After the rebuild, 0047 adds the saved layouts, and 0063 the time of the message banner and its end.
    const now: OverlayTable = await overlayTable();
    const later: readonly unknown[] = ["layouts", "message_hide_s", "message_until"];
    const added = (column: Record<string, unknown>): boolean => later.includes(column.name);
    expect(now.columns.filter(added)).toMatchObject([
      { name: "layouts", notnull: 1, dflt_value: "'{}'", pk: 0 },
      { name: "message_hide_s", notnull: 1, dflt_value: "0", pk: 0 },
      { name: "message_until", notnull: 1, dflt_value: "0", pk: 0 },
    ]);
    // A row from before 0063 has a banner that stays.
    expect(now.rows.map((row: Record<string, unknown>): unknown[] => [row.message_hide_s, row.message_until])).toEqual([
      [0, 0],
      [0, 0],
    ]);
    const rows: Record<string, unknown>[] = now.rows.map(
      (row: Record<string, unknown>): Record<string, unknown> =>
        Object.fromEntries(Object.entries(row).filter(([name]: [string, unknown]): boolean => !later.includes(name))),
    );
    expect({ ...now, rows, columns: now.columns.filter((column) => !added(column)) }).toEqual(overlayBefore);
    expect(await db.prepare("SELECT name FROM sqlite_master WHERE name='overlay_state_rows'").first()).toBeNull();
    expect(await db.prepare("SELECT * FROM pragma_foreign_key_check('overlay_state')").first()).toBeNull();
  });

  it("raises the layers limit (0032) to 4000 characters and keeps the other checks", async (): Promise<void> => {
    const other = "(SELECT streamer_id FROM overlay_state WHERE streamer_id!='page')";
    const set = (column: string, value: number | string | null): Promise<D1Result> =>
      db.prepare(`UPDATE overlay_state SET ${column}=? WHERE streamer_id=${other}`).bind(value).run();
    const layers = (length: number): string => JSON.stringify({ note: "x".repeat(length - 11) });
    expect(layers(4000)).toHaveLength(4000);
    await set("layers", layers(4000));
    await expect(set("layers", layers(4001))).rejects.toThrow(/constraint failed/);
    const refused: [string, number | string | null][] = [
      ["layers", "[]"],
      ["air", '{"type":"other","ref":null}'],
      ["preview", "not json"],
      ["position", "left"],
      ["size", "xl"],
      ["instant", 2],
      ["show_results", 2],
      ["message", "x".repeat(121)],
      ["message_style", "loud"],
      ["chat_test_until", -1],
      ["layers_writes", "{}"],
      ["revision", -1],
      ["updated_at", null],
    ];
    for (const [column, value] of refused) await expect(set(column, value)).rejects.toThrow(/constraint failed/);
    await expect(
      db.prepare("INSERT INTO overlay_state (streamer_id,updated_at) VALUES ('no-page',1)").run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);
  });

  it("localizes existing fixed binary labels from the host locale (0031)", async (): Promise<void> => {
    expect(await db.prepare("SELECT options,binary_labels FROM entries WHERE id='binary'").first()).toEqual({
      options: '["Yes","No"]',
      binary_labels: '["Да","Нет"]',
    });
  });

  it("backfills entry activity counts (0031) without losing replies or reactions", async (): Promise<void> => {
    const result = await db
      .prepare("SELECT likes,dislikes,comments FROM entry_activity_counts WHERE entry_id='topic'")
      .first();
    expect(result).toEqual({ likes: 1, dislikes: 1, comments: 3 });
    expect(
      await db.prepare("SELECT likes,dislikes,comments FROM entry_activity_counts WHERE entry_id='poll'").first(),
    ).toEqual({ likes: 0, dislikes: 0, comments: 0 });
  });

  it("adds discussion metadata (0029) without changing existing comment text", async (): Promise<void> => {
    const row = await db.prepare("SELECT text,edited_at FROM entry_comments WHERE id='c1'").first();
    expect(row).toEqual({ text: "First", edited_at: null });
    for (const table of ["comment_mentions", "notifications", "notification_preferences"]) {
      expect(
        await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").bind(table).first(),
      ).toEqual({ name: table });
    }
  });

  it("adds overlay layers (0030) in place: old rows keep their values and read {}", async (): Promise<void> => {
    expect(
      await db
        .prepare("SELECT air,position,message,revision,layers FROM overlay_state WHERE streamer_id='page'")
        .first(),
    ).toEqual({
      air: '{"type":"message","ref":null}',
      position: "top",
      message: "Back soon",
      revision: 9,
      layers: "{}",
    });
    const column = await db
      .prepare("SELECT dflt_value, \"notnull\" AS required FROM pragma_table_info('overlay_state') WHERE name='layers'")
      .first();
    expect(column).toEqual({ dflt_value: "'{}'", required: 1 });
    const rejects = async (layers: string | null): Promise<void> => {
      await expect(
        db.prepare("UPDATE overlay_state SET layers=? WHERE streamer_id='page'").bind(layers).run(),
      ).rejects.toThrow(/constraint failed/);
    };
    await rejects("not json");
    await rejects("[]");
    await rejects('"text"');
    await rejects(null);
    await rejects(JSON.stringify({ chat: { note: "x".repeat(4000) } }));
    const layers = JSON.stringify({
      chat: { enabled: true },
      cells: { horizontal: { chat: { c: 0, r: 0, w: 3, h: 2 } } },
    });
    await db.prepare("UPDATE overlay_state SET layers=? WHERE streamer_id='page'").bind(layers).run();
    expect(await db.prepare("SELECT layers FROM overlay_state WHERE streamer_id='page'").first()).toEqual({ layers });
  });

  it("adds the chat test end and the layer write order (0030) with defaults for old rows", async (): Promise<void> => {
    expect(
      await db.prepare("SELECT chat_test_until,layers_writes FROM overlay_state WHERE streamer_id='page'").first(),
    ).toEqual({ chat_test_until: 0, layers_writes: "[]" });
    const rejects = async (column: string, value: number | string | null): Promise<void> => {
      await expect(
        db.prepare(`UPDATE overlay_state SET ${column}=? WHERE streamer_id='page'`).bind(value).run(),
      ).rejects.toThrow(/constraint failed/);
    };
    await rejects("chat_test_until", -1);
    await rejects("chat_test_until", null);
    await rejects("layers_writes", null);
    await rejects("layers_writes", "not json");
    await rejects("layers_writes", "{}");
    const pair = (index: number): [string, number] => [`${index}`.padStart(64, "w"), Number.MAX_SAFE_INTEGER];
    await rejects("layers_writes", JSON.stringify(Array.from({ length: 9 }, (_, index: number) => [`w${index}`, 1])));
    // Eight pairs of the longest writer and the largest number fit.
    const full: string = JSON.stringify(Array.from({ length: 8 }, (_, index: number) => pair(index)));
    await db
      .prepare("UPDATE overlay_state SET chat_test_until=?,layers_writes=? WHERE streamer_id='page'")
      .bind(1_800_000_000_000, full)
      .run();
  });

  it("adds data_read_at (0028) with a default for new rows", async (): Promise<void> => {
    const columns = await db
      .prepare("SELECT name, dflt_value FROM pragma_table_info('channel_connections') WHERE name='data_read_at'")
      .all();
    expect(columns.results).toEqual([{ name: "data_read_at", dflt_value: "0" }]);
  });

  it("adds channel connections (0027) that keep one channel per page and platform", async (): Promise<void> => {
    const insert = (id: string, external: string): D1PreparedStatement =>
      db
        .prepare(
          `INSERT INTO channel_connections (id,streamer_id,platform,external_id,display_name,scopes,created_at,updated_at)
            VALUES (?,'page','twitch',?,'Host','user:read:chat',1,1)`,
        )
        .bind(id, external);
    await insert("c1", "111").run();
    await expect(insert("c2", "222").run()).rejects.toThrow(/UNIQUE/);
    await db.prepare("DELETE FROM channel_connections WHERE id='c1'").run();
  });

  it("normalizes existing email addresses without changing user identity", async () => {
    expect(await db.prepare("SELECT id,email FROM user WHERE id='fan'").first()).toEqual({
      id: "fan",
      email: "fan@example.test",
    });
  });

  it("removes copied entry titles from moderation records (0026) and keeps the other keys", async (): Promise<void> => {
    const { results } = await db.prepare("SELECT id,metadata FROM moderation_actions ORDER BY id").all();
    expect(results).toEqual([
      { id: "ma-entry", metadata: '{"via":"page","stepUp":"fresh"}' },
      { id: "ma-null", metadata: null },
      { id: "ma-page", metadata: '{"title":"Kept","stepUp":"fresh"}' },
    ]);
  });

  it("backfills the vote counts (0019) from the votes already stored", async (): Promise<void> => {
    const { results } = await db
      .prepare(
        `SELECT v.entry_id, v.choice, count(*) AS stored, c.votes FROM entry_votes v
          LEFT JOIN entry_vote_counts c ON c.entry_id=v.entry_id AND c.choice=v.choice GROUP BY v.entry_id, v.choice`,
      )
      .all<{ stored: number; votes: number | null }>();
    expect(results.length).toBeGreaterThan(0);
    for (const row of results) expect(row.votes).toBe(row.stored);
  });

  it("adds the series time (0017) and template (0018) to existing series without a value", async (): Promise<void> => {
    const { results } = await db.prepare("SELECT * FROM stream_series").all();
    const added = ["hour", "minute", "title", "notes", "duration_min", "platform", "url", "tz", "repeat_days"];
    const empty = Object.fromEntries([...added, "repeat_until", "topics"].map((column: string) => [column, null]));
    expect(results).toEqual([{ id: "old-series", streamer_id: "page", written_through: 1_790_000_000_000, ...empty }]);
  });

  it("keeps every existing row, vote, reaction, comment and like", async (): Promise<void> => {
    expect(before).toMatchObject({ entries: 3, entry_votes: 3, entry_comments: 3, comment_likes: 2 });
    expect(await counts()).toEqual({ ...before, user: before.user + 1, streamers: before.streamers + 1 });
    const votes = await db.prepare("SELECT entry_id,user_id,choice FROM entry_votes ORDER BY entry_id,user_id").all();
    expect(votes.results).toEqual([
      { entry_id: "binary", user_id: "fan", choice: 1 },
      { entry_id: "poll", user_id: "fan", choice: 2 },
      { entry_id: "poll", user_id: "fan2", choice: 0 },
    ]);
    const thread = await db.prepare("SELECT id,parent_id,removed_at FROM entry_comments ORDER BY id").all();
    expect(thread.results).toEqual([
      { id: "c1", parent_id: null, removed_at: null },
      { id: "c2", parent_id: "c1", removed_at: null },
      { id: "c3", parent_id: "c2", removed_at: null },
    ]);
  });

  it("gives existing rows the new defaults", async (): Promise<void> => {
    const page = await db
      .prepare(
        "SELECT revision,logo,is_official,handle_changed_at,status,status_reason,support_visible,support_card FROM streamers",
      )
      .first();
    expect(page).toEqual({
      revision: 7,
      logo: null,
      is_official: 0,
      handle_changed_at: null,
      status: "active",
      status_reason: null,
      support_visible: 1,
      support_card: 0,
    });
    const account = await db.prepare("SELECT avatar_preset,locale,display_prefs FROM user WHERE id='fan'").first();
    expect(account).toEqual({ avatar_preset: null, locale: null, display_prefs: null });
    expect(await db.prepare("SELECT status FROM entries WHERE id='topic'").first()).toEqual({ status: null });
    expect(await db.prepare("SELECT admin_verified_at FROM session").first()).toEqual({ admin_verified_at: null });
  });

  it("leaves foreign keys consistent and the cascades in place", async (): Promise<void> => {
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    await db.batch([
      db.prepare(
        "INSERT INTO stream_events (id,streamer_id,title,starts_at,duration_min,platform,url,tz,created_at,updated_at) VALUES ('ev','page','Show',1,60,'twitch','https://twitch.tv/host','UTC',1,1)",
      ),
      db.prepare("INSERT INTO stream_event_topics (event_id,entry_id) VALUES ('ev','topic')"),
      db.prepare("INSERT INTO stream_series (id,streamer_id,written_through) VALUES ('series','page',1)"),
      db.prepare("INSERT INTO entry_mash (entry_id,duration_s) VALUES ('poll',30)"),
      db.prepare("INSERT INTO mash_taps (entry_id,user_id,side,taps) VALUES ('poll','fan',2,10)"),
      db.prepare(`INSERT INTO overlay_keys (streamer_id,key_hash,created_at) VALUES ('page','${"0".repeat(64)}',1)`),
    ]);
    expect(await db.prepare("SELECT is_exception FROM stream_events WHERE id='ev'").first()).toEqual({
      is_exception: 0,
    });
    await expect(db.prepare("UPDATE stream_events SET is_exception=2 WHERE id='ev'").run()).rejects.toThrow(/CHECK/);
    await db.prepare("DELETE FROM entries WHERE id='poll'").run();
    const left = await db.batch([
      db.prepare("SELECT count(*) AS n FROM entry_mash"),
      db.prepare("SELECT count(*) AS n FROM mash_taps"),
      db.prepare("SELECT count(*) AS n FROM entry_votes WHERE entry_id='poll'"),
    ]);
    expect(left.map((result) => (result.results[0] as { n: number }).n)).toEqual([0, 0, 0]);
    await db.prepare("DELETE FROM user WHERE id='host'").run();
    expect(await db.prepare("SELECT count(*) AS n FROM stream_events").first()).toEqual({ n: 0 });
    expect(await db.prepare("SELECT count(*) AS n FROM stream_series").first()).toEqual({ n: 0 });
    expect(await db.prepare("SELECT count(*) AS n FROM overlay_keys").first()).toEqual({ n: 0 });
    expect(await db.prepare("SELECT count(*) AS n FROM entries").first()).toEqual({ n: 0 });
  });

  it("enforces the new CHECK constraints added in place", async (): Promise<void> => {
    const rejects = async (sql: string): Promise<void> => {
      await expect(db.prepare(sql).run()).rejects.toThrow(/CHECK constraint failed/);
    };
    await rejects("UPDATE user SET avatar_preset=18 WHERE id='fan'");
    await rejects("UPDATE user SET locale='xx' WHERE id='fan'");
    await rejects("UPDATE user SET display_prefs='not json' WHERE id='fan'");
    await db.prepare("UPDATE user SET avatar_preset=17, locale='pt-BR', display_prefs='{}' WHERE id='fan'").run();
    await db.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page2','fan','fan_page','Fan')").run();
    await rejects("UPDATE streamers SET status='deleted' WHERE id='page2'");
    await rejects("UPDATE streamers SET is_official=2 WHERE id='page2'");
    await rejects("UPDATE streamers SET support_card=5 WHERE id='page2'");
    await db
      .prepare(
        "INSERT INTO entries (id,streamer_id,author_id,kind,title,created_at) VALUES ('idea','page2','fan','topic','Idea',1)",
      )
      .run();
    await rejects("UPDATE entries SET status='done' WHERE id='idea'");
    await rejects(`UPDATE entries SET status_reason='${"x".repeat(501)}' WHERE id='idea'`);
    await rejects(
      "INSERT INTO community_cards (id,streamer_id,position,title,body,button_label,button_target) VALUES ('k','page2',0,'T','B','Go','http://x.test')",
    );
    await rejects(
      "INSERT INTO streamer_links (id,streamer_id,position,kind,url) VALUES ('l','page2',4,'kofi','https://ko-fi.com/x')",
    );
    await rejects("INSERT INTO overlay_state (streamer_id,air,updated_at) VALUES ('page2','{\"type\":\"upnext\"}',1)");
    await rejects("INSERT INTO ai_interest (day,ip_hash,value) VALUES ('2026-11-05','0123456789abcdef',0)");
    await rejects(`INSERT INTO overlay_keys (streamer_id,key_hash,created_at) VALUES ('page2','${"A".repeat(64)}',1)`);
    await rejects("INSERT INTO overlay_keys (streamer_id,key_hash,created_at) VALUES ('page2','raw-key',1)");
  });
});

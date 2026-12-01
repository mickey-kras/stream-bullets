import { expect, it } from "vitest";
import {
  cleanExpiredData,
  FEATURE_RETENTION_MS,
  REPORT_RETENTION_MS,
  VOTE_TIME_RETENTION_MS,
} from "../app/server/cleanup.server";
import { NOTIFICATION_RETENTION_MS } from "../app/server/discussion-notifications.server";
import { createTestDatabase } from "./helpers/database";
import type { AppEnv } from "../app/env";

it("removes expired session and limiter data without revoking active sessions", async () => {
  const database = await createTestDatabase();
  const now = Date.now();
  try {
    await database.db
      .prepare("INSERT INTO user (id,name,email,created_at,updated_at) VALUES (?,?,?,?,?)")
      .bind("cleanup-user", "User", "cleanup@example.test", now, now)
      .run();
    for (const [id, expiresAt] of [
      ["expired", now - 1],
      ["active", now + 60_000],
    ] as const) {
      await database.db
        .prepare("INSERT INTO session (id,token,user_id,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?)")
        .bind(id, id, "cleanup-user", expiresAt, now, now)
        .run();
      await database.db
        .prepare("INSERT INTO verification (id,identifier,value,expires_at,created_at,updated_at) VALUES (?,?,?,?,?,?)")
        .bind(id, id, "test", expiresAt, now, now)
        .run();
      const windowStart = id === "expired" ? now - 172_800_000 : now;
      await database.db
        .prepare("INSERT INTO rate_limit (id,key,count,last_request) VALUES (?,?,?,?)")
        .bind(id, id, 1, windowStart)
        .run();
      await database.db
        .prepare("INSERT INTO app_rate_limits (key,count,window_start) VALUES (?,?,?)")
        .bind(id, 1, windowStart)
        .run();
    }
    await cleanExpiredData({ DB: database.db } as AppEnv, now);
    for (const table of ["session", "verification", "rate_limit", "app_rate_limits"]) {
      expect(await database.db.prepare(`SELECT count(*) AS count FROM ${table}`).first("count")).toBe(1);
    }
    expect(await database.db.prepare("SELECT id FROM session").first("id")).toBe("active");
  } finally {
    await database.dispose();
  }
});

it("keeps open and recent reports and removes resolved reports after the retention period", async () => {
  const database = await createTestDatabase();
  const now = Date.now();
  try {
    const report = (id: string, status: string, resolvedAt: number | null): D1PreparedStatement =>
      database.db
        .prepare(
          `INSERT INTO content_reports (id,target_kind,target_id,streamer_id,reason,details,snapshot,status,created_at,resolved_at)
            VALUES (?,'entry',?,'page','spam','','Text',?,1,?)`,
        )
        .bind(id, id, status, resolvedAt);
    await database.db.batch([
      report("open-old", "open", null),
      report("resolved-recent", "dismissed", now - REPORT_RETENTION_MS + 60_000),
      report("resolved-old", "actioned", now - REPORT_RETENTION_MS - 1),
    ]);
    await cleanExpiredData({ DB: database.db } as AppEnv, now);
    const rows = await database.db.prepare("SELECT id FROM content_reports ORDER BY id").all<{ id: string }>();
    expect(rows.results.map((row: { id: string }) => row.id)).toEqual(["open-old", "resolved-recent"]);
  } finally {
    await database.dispose();
  }
});

it("deletes old features of topics and removes old vote times, and keeps the votes", async () => {
  const database = await createTestDatabase();
  const db: D1Database = database.db;
  const now = Date.now();
  try {
    await db.batch([
      db.prepare(
        `INSERT INTO user (id,name,email,created_at,updated_at)
          SELECT value, value, value||'@example.test', 1, 1 FROM json_each('["host","a","b","c","d"]')`,
      ),
      db.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host_page','Host')"),
      db.prepare(`INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at) VALUES
        ('topic','page','host','topic','Topic','[]',1), ('poll','page','host','choice','Poll','["x","y"]',1)`),
      db
        .prepare(
          `INSERT INTO stream_features (streamer_id,entry_id,featured_at) VALUES
            ('page','topic',?1), ('page','topic',?2), ('page','topic',?3)`,
        )
        .bind(now - FEATURE_RETENTION_MS - 1, now - FEATURE_RETENTION_MS, now),
      db
        .prepare(
          `INSERT INTO entry_votes (entry_id,user_id,choice,voted_at) VALUES
            ('poll','a',0,?1), ('poll','b',1,?2), ('poll','c',1,?3), ('poll','d',0,NULL)`,
        )
        .bind(now - VOTE_TIME_RETENTION_MS - 1, now - VOTE_TIME_RETENTION_MS, now),
    ]);
    await cleanExpiredData({ DB: db } as AppEnv, now);
    const features = await db
      .prepare("SELECT featured_at FROM stream_features ORDER BY featured_at")
      .all<{ featured_at: number }>();
    expect(features.results.map((row) => row.featured_at)).toEqual([now - FEATURE_RETENTION_MS, now]);
    const votes = await db
      .prepare("SELECT user_id,choice,voted_at FROM entry_votes ORDER BY user_id")
      .all<{ user_id: string; choice: number; voted_at: number | null }>();
    expect(votes.results).toEqual([
      { user_id: "a", choice: 0, voted_at: null },
      { user_id: "b", choice: 1, voted_at: now - VOTE_TIME_RETENTION_MS },
      { user_id: "c", choice: 1, voted_at: now },
      { user_id: "d", choice: 0, voted_at: null },
    ]);
    // The count triggers watch only the choice, so the totals stay.
    const counts = await db
      .prepare("SELECT choice,votes FROM entry_vote_counts WHERE entry_id='poll' ORDER BY choice")
      .all<{ choice: number; votes: number }>();
    expect(counts.results).toEqual([
      { choice: 0, votes: 2 },
      { choice: 1, votes: 2 },
    ]);
  } finally {
    await database.dispose();
  }
});

it("finds old vote times with the index of the vote time, without a scan of each vote", async () => {
  const database = await createTestDatabase();
  try {
    const plan = await database.db
      .prepare("EXPLAIN QUERY PLAN SELECT rowid FROM entry_votes WHERE voted_at < ? LIMIT 5000")
      .bind(Date.now() - VOTE_TIME_RETENTION_MS)
      .all<{ detail: string }>();
    expect(plan.results.map((row) => row.detail)).toEqual([
      expect.stringMatching(/^SEARCH entry_votes USING (COVERING )?INDEX entry_votes_voted_at_idx \(voted_at<\?\)$/),
    ]);
  } finally {
    await database.dispose();
  }
});

it("finds old features of topics with the index of the feature time, without a scan of each feature", async () => {
  const database = await createTestDatabase();
  try {
    const plan = await database.db
      .prepare("EXPLAIN QUERY PLAN SELECT rowid FROM stream_features WHERE featured_at < ? LIMIT 5000")
      .bind(Date.now() - FEATURE_RETENTION_MS)
      .all<{ detail: string }>();
    expect(plan.results.map((row) => row.detail)).toEqual([
      expect.stringMatching(
        /^SEARCH stream_features USING (COVERING )?INDEX stream_features_time_idx \(featured_at<\?\)$/,
      ),
    ]);
  } finally {
    await database.dispose();
  }
});

it("removes notices older than the retention period on the hourly run, without a new comment", async () => {
  const database = await createTestDatabase();
  const db: D1Database = database.db;
  const now = Date.now();
  try {
    await db.batch([
      db.prepare(
        `INSERT INTO user (id,name,email,created_at,updated_at)
          SELECT value, value, value||'@example.test', 1, 1 FROM json_each('["host","fan"]')`,
      ),
      db.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES ('page','host','host_page','Host')"),
      db.prepare(`INSERT INTO entries (id,streamer_id,author_id,kind,title,options,created_at) VALUES
        ('topic','page','host','topic','Topic','[]',1)`),
      db.prepare(`INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES
        ('old','topic','fan','Old',1), ('edge','topic','fan','Edge',1), ('new','topic','fan','New',1)`),
      db
        .prepare(
          `INSERT INTO notifications (id,user_id,actor_id,comment_id,kind,created_at) VALUES
            ('old','host','fan','old','reply',?1), ('edge','host','fan','edge','reply',?2), ('new','host','fan','new','reply',?3)`,
        )
        .bind(now - NOTIFICATION_RETENTION_MS - 1, now - NOTIFICATION_RETENTION_MS, now),
    ]);
    await cleanExpiredData({ DB: db } as AppEnv, now);
    const { results } = await db.prepare("SELECT id FROM notifications ORDER BY id").all<{ id: string }>();
    expect(results.map((row: { id: string }): string => row.id)).toEqual(["edge", "new"]);
  } finally {
    await database.dispose();
  }
});

it("removes expired assistant tokens and client assertions, and keeps the ones that still work", async () => {
  const database = await createTestDatabase();
  const db: D1Database = database.db;
  const now = Date.now();
  try {
    await db.batch([
      db.prepare("INSERT INTO user (id,name,email,created_at,updated_at) VALUES ('streamer','S','s@example.test',1,1)"),
      db.prepare(
        "INSERT INTO oauth_client (id,client_id,redirect_uris) VALUES ('client','https://claude.example.test/cimd','[]')",
      ),
    ]);
    const refresh = (id: string, expiresAt: number): D1PreparedStatement =>
      db
        .prepare(
          "INSERT INTO oauth_refresh_token (id,token,client_id,user_id,expires_at,scopes) VALUES (?,?,'https://claude.example.test/cimd','streamer',?,'[]')",
        )
        .bind(id, id, expiresAt);
    const access = (id: string, expiresAt: number, refreshId: string | null): D1PreparedStatement =>
      db
        .prepare(
          "INSERT INTO oauth_access_token (id,token,client_id,user_id,refresh_id,expires_at,scopes) VALUES (?,?,'https://claude.example.test/cimd','streamer',?,?,'[]')",
        )
        .bind(id, id, refreshId, expiresAt);
    await db.batch([
      refresh("refresh-expired", now - 1),
      refresh("refresh-active", now + 60_000),
      // An access token that has not expired goes with its expired refresh token.
      access("access-of-expired", now + 60_000, "refresh-expired"),
      access("access-expired", now - 1, "refresh-active"),
      access("access-active", now + 60_000, "refresh-active"),
      db.prepare("INSERT INTO oauth_client_assertion (id,expires_at) VALUES ('assertion-expired',?)").bind(now - 1),
      db.prepare("INSERT INTO oauth_client_assertion (id,expires_at) VALUES ('assertion-active',?)").bind(now + 60_000),
    ]);
    await cleanExpiredData({ DB: db } as AppEnv, now);
    const ids = async (table: string): Promise<string[]> =>
      (await db.prepare(`SELECT id FROM ${table} ORDER BY id`).all<{ id: string }>()).results.map((row) => row.id);
    expect(await ids("oauth_refresh_token")).toEqual(["refresh-active"]);
    expect(await ids("oauth_access_token")).toEqual(["access-active"]);
    expect(await ids("oauth_client_assertion")).toEqual(["assertion-active"]);
  } finally {
    await database.dispose();
  }
});

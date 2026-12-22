import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../app/env";
import type { PageBlock, ReportItemList } from "../app/types";
import { getCommentThread, listComments, mutateComment } from "../app/server/comments.server";
import { getEntry, getOverlaySnapshot, listEntries, mutateEntry } from "../app/server/data.server";
import { createMash } from "../app/server/mash.server";
import { getOverlayData } from "../app/server/overlay.server";
import { listNotifications } from "../app/server/discussion-notifications.server";
import { moderatePage } from "../app/server/moderation.server";
import { SIDE_SQL } from "../app/server/mash-sql";
import {
  adminBlock,
  assertCanParticipate,
  changeRestriction,
  BLOCK_PAGE_SIZE,
  listPageBlocks,
  moderationStates,
  exportModeration,
  ownerBlock,
  participation,
} from "../app/server/page-blocks.server";
import { listReportGroups, listReportItems } from "../app/server/report-groups.server";
import { submitReport } from "../app/server/reports.server";
import type { AdminSession } from "../app/server/stepup.server";
import { apiCaller } from "./helpers/api";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

const origin = "https://stream.example.test";
const secret = "test-only-secret-1f0c3f1e9a2b4c5d8e7f6a5b4c3d2e1f";
const PAGE = "30000000-0000-4000-8000-000000000001";
const OTHER = "30000000-0000-4000-8000-000000000002";
const ADMIN_PAGE = "30000000-0000-4000-8000-000000000003";
const TOPIC = "30000000-0000-4000-8000-000000000011";
const POLL = "30000000-0000-4000-8000-000000000012";
const OTHER_TOPIC = "30000000-0000-4000-8000-000000000013";
const COMMENT = "30000000-0000-4000-8000-000000000021";

let database: TestDatabase;
let env: AppEnv;
const { call } = apiCaller(() => env, origin, secret);

function admin(stepUp: AdminSession["stepUp"] = "fresh"): AdminSession {
  return { viewer: { id: "admin" } as AdminSession["viewer"], sessionId: "s-admin", stepUp };
}

async function seed(): Promise<void> {
  const now = Date.now();
  const run = (sql: string, ...values: (string | number | null)[]): D1PreparedStatement =>
    env.DB.prepare(sql).bind(...values);
  await env.DB.batch([
    run(
      `INSERT INTO user (id,name,email,email_verified,image,created_at,updated_at)
        SELECT value, 'Name '||value, value||'@example.test', 1,
          CASE WHEN value='troll' THEN '/images/avatar/troll' END, ?1, ?1 FROM json_each(?2)`,
      now,
      JSON.stringify(["owner", "troll", "fan", "admin", "other"]),
    ),
    run(
      `INSERT INTO session (id,token,user_id,expires_at,created_at,updated_at)
        SELECT 's-'||value, value||'-session-token', value, ?1, ?2, ?2 FROM json_each(?3)`,
      now + 86_400_000,
      now,
      JSON.stringify(["owner", "troll", "fan", "admin", "other"]),
    ),
    run(
      `INSERT INTO streamers (id,owner_id,handle,name) VALUES
        (?1,'owner','owner_page','Owner Page'),(?2,'other','other_page','Other Page'),(?3,'admin','admin_page','Admin Page')`,
      PAGE,
      OTHER,
      ADMIN_PAGE,
    ),
    run(
      `INSERT INTO entries (id,streamer_id,author_id,kind,title,body,category,options,created_at) VALUES
        (?1,?4,'troll','topic','Offensive topic','Body','Gaming','[]',1),
        (?2,?4,'owner','choice','Pick one','','','["Red","Blue"]',1),
        (?3,?5,'troll','topic','Elsewhere','Body','Gaming','[]',1)`,
      TOPIC,
      POLL,
      OTHER_TOPIC,
      PAGE,
      OTHER,
    ),
    run(
      "INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES (?,?,'troll','Rude comment',2)",
      COMMENT,
      TOPIC,
    ),
  ]);
}

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
  env = {
    DB: database.db,
    IMAGES: database.bucket,
    POLL_ROOMS: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: (): Promise<Response> => Promise.resolve(new Response(null, { status: 204 })) }),
    } as unknown as DurableObjectNamespace,
    REQUEST_LIMITER: { limit: (): Promise<{ success: boolean }> => Promise.resolve({ success: true }) },
    APP_ORIGIN: origin,
    BETTER_AUTH_SECRET: secret,
    ADMIN_EMAILS: "admin@example.test",
    ADMIN_STEP_UP: "off",
  } as unknown as AppEnv;
});

afterAll(async (): Promise<void> => database.dispose());

beforeEach(async (): Promise<void> => {
  vi.restoreAllMocks();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare("DELETE FROM app_rate_limits"),
    env.DB.prepare("DELETE FROM moderation_actions"),
  ]);
  await seed();
});

async function audit(): Promise<
  { action: string; target_kind: string; target_id: string; streamer_id: string | null }[]
> {
  const { results } = await env.DB.prepare(
    "SELECT action, target_kind, target_id, streamer_id FROM moderation_actions ORDER BY created_at, rowid",
  ).all<{ action: string; target_kind: string; target_id: string; streamer_id: string | null }>();
  return results;
}

describe("page blocks", (): void => {
  it("lets the owner block and unblock an account on the own page, with one audit row for each change", async (): Promise<void> => {
    expect(await participation(env, PAGE, "troll")).toBe("ok");
    await expect(ownerBlock(env, "owner", { action: "block", userId: "troll", reason: "Slurs" })).resolves.toEqual({
      streamerId: PAGE,
      blocked: true,
      changed: true,
    });
    // A second block changes nothing and writes no audit row.
    await expect(ownerBlock(env, "owner", { action: "block", userId: "troll" })).resolves.toMatchObject({
      changed: false,
    });
    expect(await participation(env, PAGE, "troll")).toBe("blocked");
    // The block covers only this page.
    expect(await participation(env, OTHER, "troll")).toBe("ok");
    const { blocks, next } = await listPageBlocks(env, "owner");
    expect(next).toBeNull();
    expect(blocks).toEqual([
      expect.objectContaining({ userId: "troll", name: "Name troll", avatar: "/images/avatar/troll", reason: "Slurs" }),
    ]);
    expect(blocks[0]).toMatchObject({ source: "page", avatarPreset: null });
    await expect(ownerBlock(env, "owner", { action: "unblock", userId: "troll" })).resolves.toMatchObject({
      blocked: false,
      changed: true,
    });
    expect(await participation(env, PAGE, "troll")).toBe("ok");
    expect(await listPageBlocks(env, "owner")).toEqual({ blocks: [], next: null });
    expect(await audit()).toEqual([
      { action: "page_block", target_kind: "user", target_id: "troll", streamer_id: PAGE },
      { action: "page_unblock", target_kind: "user", target_id: "troll", streamer_id: PAGE },
    ]);
  });

  it("refuses a block of the own account, the page owner, an admin, or a missing account", async (): Promise<void> => {
    await expect(ownerBlock(env, "owner", { action: "block", userId: "owner" })).rejects.toMatchObject({
      status: 400,
      code: "cannot_block_self",
    });
    await expect(ownerBlock(env, "owner", { action: "block", userId: "admin" })).rejects.toMatchObject({
      status: 403,
      code: "cannot_block_admin",
    });
    await expect(ownerBlock(env, "owner", { action: "block", userId: "ghost" })).rejects.toMatchObject({
      status: 404,
    });
    await expect(adminBlock(env, admin(), PAGE, { action: "block", userId: "owner" })).rejects.toMatchObject({
      status: 400,
      code: "cannot_block_owner",
    });
    await expect(ownerBlock(env, "owner", { action: "block", userId: "bad id!" })).rejects.toMatchObject({
      status: 400,
    });
    // An account without a page has nothing to block on.
    await expect(ownerBlock(env, "fan", { action: "block", userId: "troll" })).rejects.toMatchObject({ status: 404 });
    expect(await audit()).toEqual([]);
  });

  it("lets only admins block on another page, and records the admin source", async (): Promise<void> => {
    await expect(
      adminBlock(env, { ...admin(), viewer: { id: "fan" } as AdminSession["viewer"] }, PAGE, {
        action: "block",
        userId: "troll",
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(adminBlock(env, admin(), OTHER_TOPIC, { action: "block", userId: "troll" })).rejects.toMatchObject({
      status: 404,
    });
    await expect(adminBlock(env, admin("missing"), PAGE, { action: "block", userId: "troll" })).resolves.toEqual({
      blocked: true,
      changed: true,
    });
    const row = await env.DB.prepare("SELECT metadata FROM moderation_actions WHERE action='page_block'").first<{
      metadata: string;
    }>();
    expect(JSON.parse(row?.metadata ?? "{}")).toEqual({ source: "report", by: "admin", stepUp: "missing" });
    expect((await listPageBlocks(env, "owner")).blocks[0]).toMatchObject({ source: "report" });
  });

  it("serves the owner list and the owner block over the API", async (): Promise<void> => {
    const blocked = await call("POST", "page-blocks", { user: "owner", body: { action: "block", userId: "troll" } });
    expect(blocked.status).toBe(200);
    expect(await blocked.json()).toEqual({ blocked: true, changed: true });
    const list = await call("GET", "page-blocks", { user: "owner" });
    const listed: { blocks: PageBlock[] } = await list.json();
    expect(listed.blocks.map((block) => block.userId)).toEqual(["troll"]);
    expect((await call("GET", "page-blocks")).status).toBe(401);
    const self = await call("POST", "page-blocks", { user: "owner", body: { action: "block", userId: "owner" } });
    expect(self.status).toBe(400);
    expect(await self.json()).toMatchObject({ code: "cannot_block_self" });
  });
});

describe("hidden posts", (): void => {
  const FAN_REPLY = "30000000-0000-4000-8000-000000000022";
  const LONE = "30000000-0000-4000-8000-000000000023";
  const OWNER_TOPIC = "30000000-0000-4000-8000-000000000014";
  const TROLL_POLL = "30000000-0000-4000-8000-000000000015";
  const query = { sort: "newest", view: "thread" } as const;

  beforeEach(async (): Promise<void> => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO entries (id,streamer_id,author_id,kind,title,body,category,options,created_at) VALUES
          (?1,?3,'owner','topic','Calm topic','Body','Gaming','[]',3),(?2,?3,'troll','choice','Rude poll','','','["A","B"]',3)`,
      ).bind(OWNER_TOPIC, TROLL_POLL, PAGE),
      env.DB.prepare("UPDATE entry_comments SET entry_id=? WHERE id=?").bind(OWNER_TOPIC, COMMENT),
      env.DB.prepare(
        `INSERT INTO entry_comments (id,entry_id,author_id,text,created_at,parent_id) VALUES
          (?1,?3,'fan','A calm reply',4,?4),(?2,?3,'troll','Another rude comment',5,NULL)`,
      ).bind(FAN_REPLY, LONE, OWNER_TOPIC, COMMENT),
    ]);
  });

  const page = { id: PAGE, ownerId: "owner" } as Parameters<typeof listEntries>[1];
  async function titles(viewer: string | null, kind: "topics" | "polls"): Promise<string[]> {
    const { entries } = await listEntries(env, page, viewer, { kind });
    return entries.map((entry) => entry.title).sort((a, b) => a.localeCompare(b));
  }

  it("hides the topics, polls and comments of a blocked account from everyone else, and shows them again", async (): Promise<void> => {
    expect(await titles("fan", "topics")).toEqual(["Calm topic", "Offensive topic"]);
    expect((await getEntry(env, OWNER_TOPIC, "fan"))?.comments).toBe(3);
    // A block alone keeps the posts.
    await ownerBlock(env, "owner", { action: "block", userId: "troll", reason: "Slurs" });
    expect(await titles("fan", "topics")).toEqual(["Calm topic", "Offensive topic"]);

    await expect(ownerBlock(env, "owner", { action: "block", userId: "troll", hide: true })).resolves.toMatchObject({
      changed: true,
    });
    for (const viewer of [null, "fan", "owner"]) {
      expect(await titles(viewer, "topics")).toEqual(["Calm topic"]);
      expect(await titles(viewer, "polls")).toEqual(["Pick one"]);
      expect(await getEntry(env, TOPIC, viewer)).toBeNull();
      expect((await getEntry(env, OWNER_TOPIC, viewer))?.comments).toBe(1);
      const { comments } = await listComments(env, OWNER_TOPIC, viewer, query);
      // The comment with a reply keeps its place without its text or author; the one without replies is gone.
      expect(comments).toEqual([
        expect.objectContaining({
          id: COMMENT,
          removed: true,
          text: "",
          author: "",
          replies: [expect.objectContaining({ id: FAN_REPLY, text: "A calm reply", parentAuthor: "" })],
        }),
      ]);
      await expect(getCommentThread(env, LONE, viewer)).rejects.toMatchObject({ status: 404 });
    }
    // The author still sees the own posts, to remove them.
    expect(await titles("troll", "topics")).toEqual(["Calm topic", "Offensive topic"]);
    expect((await listComments(env, OWNER_TOPIC, "troll", query)).comments).toHaveLength(2);
    // The other pages do not change.
    expect(await getEntry(env, OTHER_TOPIC, "fan")).not.toBeNull();
    // The block keeps its reason, and a repeated block without the option keeps the posts hidden.
    await ownerBlock(env, "owner", { action: "block", userId: "troll" });
    expect((await listPageBlocks(env, "owner")).blocks).toEqual([
      expect.objectContaining({ userId: "troll", reason: "Slurs", hidden: true }),
    ]);

    await ownerBlock(env, "owner", { action: "block", userId: "troll", hide: false });
    expect(await titles("fan", "topics")).toEqual(["Calm topic", "Offensive topic"]);
    expect(await participation(env, PAGE, "troll")).toBe("blocked");
    await adminBlock(env, admin(), PAGE, { action: "block", userId: "troll", hide: true });
    expect(await titles("fan", "topics")).toEqual(["Calm topic"]);
    await ownerBlock(env, "owner", { action: "unblock", userId: "troll" });
    expect(await titles("fan", "topics")).toEqual(["Calm topic", "Offensive topic"]);
    expect((await audit()).map((row) => row.action)).toEqual([
      "page_block",
      "page_block",
      "page_block",
      "page_block",
      "page_unblock",
    ]);
  });

  it("keeps hidden posts out of the overlay and the notifications", async (): Promise<void> => {
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO notifications (id,user_id,actor_id,comment_id,kind,created_at,read) VALUES ('n1','owner','troll',?,'reply',?,0)",
    )
      .bind(LONE, now)
      .run();
    const inbox = async (): Promise<number> => (await listNotifications(env, "owner")).notifications.length;
    expect(await inbox()).toBe(1);
    expect((await getOverlaySnapshot(env, PAGE, TROLL_POLL)).polls).toHaveLength(1);
    await ownerBlock(env, "owner", { action: "block", userId: "troll", hide: true });
    expect(await inbox()).toBe(0);
    expect((await getOverlaySnapshot(env, PAGE, TROLL_POLL)).polls).toEqual([]);
    // A comment of another account in a hidden topic: only the author of the topic still gets its notification.
    const reply = "30000000-0000-4000-8000-000000000024";
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES (?,?,'fan','In a hidden topic',6)",
      ).bind(reply, TOPIC),
      env.DB.prepare(
        `INSERT INTO notifications (id,user_id,actor_id,comment_id,kind,created_at,read) VALUES
          ('n2','owner','fan',?1,'reply',?2,0),('n3','troll','fan',?1,'reply',?2,0)`,
      ).bind(reply, now),
    ]);
    expect(await listNotifications(env, "owner")).toMatchObject({ notifications: [], unreadCount: 0 });
    expect((await listNotifications(env, "troll")).notifications).toHaveLength(1);
    const data = await getOverlayData(env, PAGE, [TOPIC]);
    expect(data.topics.map((topic) => topic.title)).toEqual(["Calm topic"]);
    expect(data.polls.map((poll) => poll.title)).toEqual(["Pick one"]);
  });
});

describe("participation writes", (): void => {
  const topic = { action: "create", kind: "topic", title: "Hello", body: "Details", category: "Gaming" };

  async function blockTroll(): Promise<void> {
    await ownerBlock(env, "owner", { action: "block", userId: "troll" });
  }

  it("refuses each participation write of a blocked account on the page with blocked_on_page", async (): Promise<void> => {
    await blockTroll();
    const refused = { status: 403, code: "blocked_on_page" };
    await expect(mutateEntry(env, "troll", PAGE, topic)).rejects.toMatchObject(refused);
    await expect(
      mutateEntry(env, "troll", PAGE, { action: "create", kind: "choice", title: "Poll", options: ["A", "B"] }),
    ).rejects.toMatchObject(refused);
    await expect(mutateEntry(env, "troll", PAGE, { action: "vote", id: POLL, choice: 0 })).rejects.toMatchObject(
      refused,
    );
    await expect(mutateEntry(env, "troll", PAGE, { action: "react", id: TOPIC, value: 1 })).rejects.toMatchObject(
      refused,
    );
    await expect(
      mutateEntry(env, "troll", PAGE, { action: "comment", id: TOPIC, text: "Again", mentions: [] }),
    ).rejects.toMatchObject(refused);
    await expect(
      createMash(env, "troll", PAGE, {
        action: "create",
        kind: "mash",
        title: "Battle",
        options: ["A", "B"],
        durationS: 30,
      }),
    ).rejects.toMatchObject(refused);
    await expect(
      mutateComment(env, "troll", { action: "edit", id: COMMENT, text: "Edited", mentions: [] }),
    ).rejects.toMatchObject(refused);
    await expect(mutateComment(env, "troll", { action: "like", id: COMMENT, liked: true })).rejects.toMatchObject(
      refused,
    );
    await expect(
      submitReport(env, "troll", { targetKind: "entry", targetId: POLL, reason: "spam", details: "" }),
    ).rejects.toMatchObject(refused);
    // Nothing reached the page.
    const counts = await env.DB.prepare(
      `SELECT (SELECT count(*) FROM entries WHERE author_id='troll') AS entries,
        (SELECT count(*) FROM entry_votes) AS votes, (SELECT count(*) FROM entry_reactions) AS reactions,
        (SELECT count(*) FROM entry_comments) AS comments, (SELECT count(*) FROM content_reports) AS reports`,
    ).first();
    expect(counts).toEqual({ entries: 2, votes: 0, reactions: 0, comments: 1, reports: 0 });
  });

  it("keeps the illegal report, the removal of the own content, and the other pages open", async (): Promise<void> => {
    await blockTroll();
    await expect(
      submitReport(env, "troll", { targetKind: "entry", targetId: POLL, reason: "illegal", details: "Threat" }),
    ).resolves.toHaveProperty("id");
    await expect(mutateEntry(env, "troll", OTHER, topic)).resolves.toHaveProperty("id");
    await expect(mutateComment(env, "troll", { action: "delete", id: COMMENT })).resolves.toEqual({ id: COMMENT });
    await expect(mutateEntry(env, "troll", PAGE, { action: "delete", id: TOPIC })).resolves.toEqual({ id: TOPIC });
    // Other viewers still post on the page.
    await expect(mutateEntry(env, "fan", PAGE, { action: "react", id: POLL, value: 1 })).resolves.toEqual({ id: POLL });
  });

  it("opens the writes again after an unblock", async (): Promise<void> => {
    await blockTroll();
    await ownerBlock(env, "owner", { action: "unblock", userId: "troll" });
    await expect(mutateEntry(env, "troll", PAGE, { action: "vote", id: POLL, choice: 1 })).resolves.toEqual({
      id: POLL,
    });
  });

  it("gives a blocked or restricted player no side in a Mash Battle", async (): Promise<void> => {
    await mutateEntry(env, "troll", PAGE, { action: "vote", id: POLL, choice: 1 });
    const side = (): Promise<unknown> => env.DB.prepare(SIDE_SQL).bind(POLL, "troll").first();
    expect(await side()).toEqual({ choice: 1 });
    await blockTroll();
    expect(await side()).toBeNull();
    await ownerBlock(env, "owner", { action: "unblock", userId: "troll" });
    await changeRestriction(env, admin(), "troll", { action: "restrict", reason: "spam" });
    expect(await side()).toBeNull();
  });

  it("lists the block and the restriction of an account for its data export", async (): Promise<void> => {
    expect(await exportModeration(env, "troll")).toEqual({ restriction: null, pageBlocks: [], heldPosts: [] });
    await blockTroll();
    await changeRestriction(env, admin(), "troll", { action: "restrict", reason: "spam" });
    const data = await exportModeration(env, "troll");
    expect(data.restriction?.reason).toBe("spam");
    expect(Date.parse(data.restriction?.createdAt ?? "")).not.toBeNaN();
    expect(data.pageBlocks).toHaveLength(1);
    expect(data.pageBlocks[0].streamerHandle).toMatch(/\S/);
  });

  it("pages the blocked accounts, so the owner can reach and unblock every one", async (): Promise<void> => {
    const count = BLOCK_PAGE_SIZE + 2;
    await env.DB.batch([
      env.DB.prepare(
        `WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value < ?)
          INSERT INTO user (id,name,email,email_verified,created_at,updated_at)
          SELECT 'b'||value, 'B'||value, 'b'||value||'@example.test', 1, 1, 1 FROM n`,
      ).bind(count),
      // Two blocks share a time, so the cursor needs the account too.
      env.DB.prepare(
        `WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM n WHERE value < ?2)
          INSERT INTO page_blocks (streamer_id,user_id,created_at,created_by,reason,source)
          SELECT ?1, 'b'||value, CASE WHEN value <= 2 THEN 1 ELSE value END, 'owner', '', 'page' FROM n`,
      ).bind(PAGE, count),
    ]);
    const first = await listPageBlocks(env, "owner");
    expect(first.blocks).toHaveLength(BLOCK_PAGE_SIZE);
    expect(first.next).not.toBeNull();
    const second = await listPageBlocks(env, "owner", first.next);
    expect(second.next).toBeNull();
    const ids = [...first.blocks, ...second.blocks].map((block: PageBlock) => block.userId);
    expect(new Set(ids).size).toBe(count);
    // The oldest blocks come last; they share a time and keep the order of the account.
    expect(ids.slice(-2)).toEqual(["b1", "b2"]);
    await expect(listPageBlocks(env, "owner", "not-a-cursor")).rejects.toMatchObject({ status: 400 });
    const api = await call("GET", `page-blocks?cursor=${encodeURIComponent(first.next ?? "")}`, { user: "owner" });
    const page: { blocks: PageBlock[]; next: string | null } = await api.json();
    expect(page.blocks.map((block: PageBlock) => block.userId)).toEqual(ids.slice(BLOCK_PAGE_SIZE));
    expect((await call("GET", "page-blocks?other=1", { user: "owner" })).status).toBe(400);
  });

  it("returns the code over the API", async (): Promise<void> => {
    await blockTroll();
    const response = await call("POST", "streamers/owner_page", { user: "troll", body: topic });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "blocked_on_page" });
  });
});

describe("account restrictions", (): void => {
  it("refuses participation on every page, the own page too, and lifts it again", async (): Promise<void> => {
    await expect(
      changeRestriction(env, admin(), "owner", { action: "restrict", reason: "harassment" }),
    ).resolves.toEqual({
      restricted: true,
    });
    expect(await participation(env, OTHER, "owner")).toBe("restricted");
    const refused = { status: 403, code: "account_restricted" };
    await expect(
      mutateEntry(env, "owner", OTHER, { action: "react", id: OTHER_TOPIC, value: 1 }),
    ).rejects.toMatchObject(refused);
    await expect(
      mutateEntry(env, "owner", PAGE, { action: "comment", id: TOPIC, text: "Mine", mentions: [] }),
    ).rejects.toMatchObject(refused);
    // The page of the account does not change, and its owner actions stay.
    expect(await env.DB.prepare("SELECT status FROM streamers WHERE id=?").bind(PAGE).first()).toEqual({
      status: "active",
    });
    await expect(mutateEntry(env, "owner", PAGE, { action: "reveal", id: POLL })).resolves.toEqual({ id: POLL });
    // A restriction wins over a block.
    await adminBlock(env, admin(), OTHER, { action: "block", userId: "owner" });
    await expect(assertCanParticipate(env, OTHER, "owner")).rejects.toMatchObject(refused);
    await expect(
      changeRestriction(env, admin(), "owner", { action: "restrict", reason: "spam" }),
    ).rejects.toMatchObject({
      status: 409,
      code: "status_changed",
    });
    await expect(changeRestriction(env, admin(), "owner", { action: "lift", note: "Appeal" })).resolves.toEqual({
      restricted: false,
    });
    await expect(changeRestriction(env, admin(), "owner", { action: "lift" })).rejects.toMatchObject({ status: 409 });
    expect(await participation(env, PAGE, "owner")).toBe("ok");
    expect((await audit()).map((row) => [row.action, row.streamer_id])).toEqual([
      ["account_restricted", null],
      ["page_block", OTHER],
      ["account_unrestricted", null],
    ]);
  });

  it("refuses admins, the own account, a bad id, and callers that are not admins", async (): Promise<void> => {
    await expect(
      changeRestriction(env, admin(), "admin", { action: "restrict", reason: "spam" }),
    ).rejects.toMatchObject({
      code: "cannot_block_self",
    });
    await expect(
      changeRestriction(env, admin(), "bad id!", { action: "restrict", reason: "spam" }),
    ).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      changeRestriction(env, { ...admin(), viewer: { id: "fan" } as AdminSession["viewer"] }, "troll", {
        action: "restrict",
        reason: "spam",
      }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      changeRestriction(env, admin(), "troll", { action: "restrict", reason: "nope" } as never),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("restricts over the admin API", async (): Promise<void> => {
    const response = await call("POST", "admin/users/troll/restriction", {
      user: "admin",
      body: { action: "restrict", reason: "spam", note: "Many reports" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ restricted: true });
    const blocked = await call("POST", `admin/streamers/${PAGE}/blocks`, {
      user: "admin",
      body: { action: "block", userId: "troll" },
    });
    expect(await blocked.json()).toEqual({ blocked: true, changed: true });
  });

  it("reports the states of a list of accounts", async (): Promise<void> => {
    expect(await moderationStates(env, PAGE, [])).toEqual({ blocked: new Set(), restricted: new Set() });
    await ownerBlock(env, "owner", { action: "block", userId: "troll" });
    await changeRestriction(env, admin(), "fan", { action: "restrict", reason: "spam" });
    expect(await moderationStates(env, PAGE, ["troll", "fan", "troll"])).toEqual({
      blocked: new Set(["troll"]),
      restricted: new Set(["fan"]),
    });
  });
});

describe("admin report card targets", (): void => {
  it("gives the author state with each item and marks the own page of the admin", async (): Promise<void> => {
    await submitReport(env, "fan", { targetKind: "comment", targetId: COMMENT, reason: "harassment", details: "" });
    await submitReport(env, "fan", { targetKind: "entry", targetId: POLL, reason: "spam", details: "" });
    await ownerBlock(env, "owner", { action: "block", userId: "troll" });
    const list: ReportItemList = await listReportItems(env, "admin", { streamer: PAGE });
    const byKind = Object.fromEntries(list.items.map((item) => [item.targetKind, item]));
    expect(byKind.comment.authorState).toEqual({
      handle: null,
      blocked: true,
      restricted: false,
      pageOwner: false,
      admin: false,
    });
    // The author of the poll owns the page: the card offers no block on the own page.
    expect(byKind.entry.authorState).toMatchObject({ handle: "owner_page", pageOwner: true });
    expect(list.streamer).toMatchObject({ own: false });
    const groups = await listReportGroups(env, "admin", { group: "streamer" });
    expect(groups.groups[0].streamer).toMatchObject({ id: PAGE, own: false });
  });

  it("asks for an extra confirmation before an admin freezes or suspends the own page", async (): Promise<void> => {
    await expect(moderatePage(env, admin(), ADMIN_PAGE, { action: "suspend", reason: "spam" })).rejects.toMatchObject({
      status: 409,
      code: "own_page_confirmation",
    });
    expect(await env.DB.prepare("SELECT status FROM streamers WHERE id=?").bind(ADMIN_PAGE).first()).toEqual({
      status: "active",
    });
    await expect(
      moderatePage(env, admin(), ADMIN_PAGE, { action: "freeze", reason: "spam", confirmOwnPage: true }),
    ).resolves.toMatchObject({ status: "frozen" });
    // Lifting needs no extra confirmation, and other pages never do.
    await expect(moderatePage(env, admin(), ADMIN_PAGE, { action: "unfreeze", reason: "spam" })).resolves.toMatchObject(
      {
        status: "active",
      },
    );
    await expect(moderatePage(env, admin(), PAGE, { action: "freeze", reason: "spam" })).resolves.toMatchObject({
      status: "frozen",
    });
  });
});

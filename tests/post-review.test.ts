import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEnv } from "../app/env";
import { flaggedCategory } from "../app/lib/chat-ai-check";
import { heldText, isCare, needsReview, POST_REVIEW_CATEGORIES, reviewText } from "../app/lib/post-review";
import { listComments, mutateComment } from "../app/server/comments.server";
import { getStreamer, listEntries, mutateEntry } from "../app/server/data.server";
import {
  listNotifications,
  markAllNotifications,
  markNotification,
} from "../app/server/discussion-notifications.server";
import { listHeldQueue, listOwnHeld, pruneHeldPosts, resolveHeld } from "../app/server/held-posts.server";
import { createMash } from "../app/server/mash.server";
import { exportModeration, participation } from "../app/server/page-blocks.server";
import { classifySafety } from "../app/server/safety-check.server";
import type { Comment, CommentThread, DiscussionSnapshot, OwnHeldPost, ThreadSnapshot } from "../app/types";
import { createTestDatabase, type TestDatabase } from "./helpers/database";

const PAGE = "40000000-0000-4000-8000-000000000001";
const TOPIC = "40000000-0000-4000-8000-000000000011";
const COMMENT = "40000000-0000-4000-8000-000000000021";
const HANDLE = "owner_page";

let database: TestDatabase;
let env: AppEnv;
// The answer of the fake model for the next checks.
let answer: () => Promise<unknown>;
const run = vi.fn((): Promise<unknown> => answer());

function unsafe(codes: string): () => Promise<unknown> {
  return () => Promise.resolve({ response: `unsafe\n${codes}` });
}
const safe = (): Promise<unknown> => Promise.resolve({ response: "safe" });

beforeAll(async (): Promise<void> => {
  database = await createTestDatabase();
  env = {
    DB: database.db,
    IMAGES: database.bucket,
    AI: { run } as unknown as Ai,
    POLL_ROOMS: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: (): Promise<Response> => Promise.resolve(new Response(null, { status: 204 })) }),
    } as unknown as DurableObjectNamespace,
    REQUEST_LIMITER: { limit: (): Promise<{ success: boolean }> => Promise.resolve({ success: true }) },
    APP_ORIGIN: "https://stream.example.test",
    BETTER_AUTH_SECRET: "test-only-secret-1f0c3f1e9a2b4c5d8e7f6a5b4c3d2e1f",
    ADMIN_EMAILS: "admin@example.test",
    ADMIN_STEP_UP: "off",
  } as unknown as AppEnv;
});

afterAll(async (): Promise<void> => database.dispose());

beforeEach(async (): Promise<void> => {
  vi.restoreAllMocks();
  run.mockClear();
  answer = safe;
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM user"),
    env.DB.prepare("DELETE FROM app_rate_limits"),
    env.DB.prepare(
      `INSERT INTO user (id,name,email,email_verified,created_at,updated_at)
        SELECT value, 'Name '||value, value||'@example.test', 1, ?1, ?1 FROM json_each(?2)`,
    ).bind(now, JSON.stringify(["owner", "troll", "fan"])),
    env.DB.prepare("INSERT INTO streamers (id,owner_id,handle,name) VALUES (?,'owner',?,'Owner Page')").bind(
      PAGE,
      HANDLE,
    ),
    env.DB.prepare(
      `INSERT INTO entries (id,streamer_id,author_id,kind,title,body,category,options,created_at)
        VALUES (?,?,'fan','topic','A topic','Body','Gaming','[]',1)`,
    ).bind(TOPIC, PAGE),
    env.DB.prepare(
      "INSERT INTO entry_comments (id,entry_id,author_id,text,created_at) VALUES (?,?,'troll','Kind words',2)",
    ).bind(COMMENT, TOPIC),
  ]);
});

const topic = { action: "create", kind: "topic", title: "Hello", body: "Some details", category: "Gaming" } as const;
// The admin session check passes.
const pass = (): Promise<void> => Promise.resolve();

async function publicTitles(viewer: string | null = null): Promise<string[]> {
  const streamer = await getStreamer(env, HANDLE);
  const page = await listEntries(env, streamer!, viewer, { kind: "topics" });
  return page.entries.map((entry) => entry.title);
}

// The own held posts of an account on the board and in the discussion of the topic.
async function ownHeld(author: string): Promise<OwnHeldPost[]> {
  const board = await listOwnHeld(env, author, PAGE);
  const discussion = await listOwnHeld(env, author, PAGE, { entryId: TOPIC });
  return [...board.items, ...discussion.items];
}

async function commentTexts(viewer: string | null): Promise<string[]> {
  const page: DiscussionSnapshot | ThreadSnapshot = await listComments(env, TOPIC, viewer, {});
  return page.comments
    .flatMap((comment: Comment | CommentThread) => ("replies" in comment ? [comment, ...comment.replies] : [comment]))
    .map((comment: Comment) => comment.text);
}

describe("the post review rules", (): void => {
  it("reads the title, the details and each option, and never a post of the page owner", (): void => {
    expect(reviewText({ title: "Pick", body: "", options: ["Red", "Blue"] })).toBe("Pick\n\nRed\n\nBlue");
    expect(heldText("comment", '{"text":"hi","id":"x"}')).toEqual({ title: "", body: "hi", options: [] });
    expect(heldText("poll", '{"title":"Pick","options":["A","B"]}')).toEqual({
      title: "Pick",
      body: "",
      options: ["A", "B"],
    });
    expect(needsReview("owner", "owner")).toBe(false);
    expect(needsReview("fan", "owner")).toBe(true);
  });

  it("holds every violation category, and treats self-harm as a care case that wins", (): void => {
    expect(flaggedCategory("unsafe\nS10", { categories: POST_REVIEW_CATEGORIES })).toBe("harassment");
    expect(flaggedCategory("unsafe\nS2", { categories: POST_REVIEW_CATEGORIES })).toBe("spam");
    expect(flaggedCategory("unsafe\nS1,S11", { categories: POST_REVIEW_CATEGORIES })).toBe("self_harm");
    expect(isCare("self_harm")).toBe(true);
    expect(isCare("violence")).toBe(false);
  });

  it("fails open on an error, a timeout and an answer that does not parse, with a fixed log code", async (): Promise<void> => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const check = { categories: POST_REVIEW_CATEGORIES, maxChars: 100, timeoutMs: 20, log: "post_review_failed" };
    const failing = { run: () => Promise.reject(new TypeError("boom")) } as unknown as Ai;
    const slow = { run: () => new Promise(() => undefined) } as unknown as Ai;
    const odd = { run: () => Promise.resolve({ response: "maybe" }) } as unknown as Ai;
    expect(await classifySafety(failing, "text", check)).toBe("failed");
    expect(await classifySafety(slow, "text", check)).toBe("failed");
    expect(await classifySafety(odd, "text", check)).toBe("failed");
    expect(await classifySafety(undefined, "text", check)).toBe("failed");
    expect(warn.mock.calls.map((call): unknown => call[0])).toEqual(Array(3).fill("post_review_failed"));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("text");
  });
});

describe("holding posts", (): void => {
  it("publishes a clean topic at once", async (): Promise<void> => {
    const result = await mutateEntry(env, "fan", PAGE, topic);
    expect(result.held).toBeUndefined();
    expect(await publicTitles()).toContain("Hello");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("publishes when the model fails, and when Workers AI is not bound", async (): Promise<void> => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    answer = () => Promise.reject(new Error("down"));
    expect((await mutateEntry(env, "fan", PAGE, topic)).held).toBeUndefined();
    const unbound = { ...env, AI: undefined } as AppEnv;
    expect((await mutateEntry(unbound, "fan", PAGE, { ...topic, title: "Second" })).held).toBeUndefined();
    expect(await publicTitles()).toEqual(expect.arrayContaining(["Hello", "Second"]));
  });

  it("never checks a post of the page owner", async (): Promise<void> => {
    answer = unsafe("S10");
    expect((await mutateEntry(env, "owner", PAGE, topic)).held).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it("holds a flagged topic: only the author and the owner see it, and nothing public counts it", async (): Promise<void> => {
    answer = unsafe("S10");
    const result = await mutateEntry(env, "troll", PAGE, topic);
    expect(result.held).toBe(true);
    expect(await publicTitles()).not.toContain("Hello");
    expect(await publicTitles("troll")).not.toContain("Hello");
    expect(await publicTitles("owner")).not.toContain("Hello");
    const own = await ownHeld("troll");
    expect(own).toEqual([
      expect.objectContaining({ id: result.id, kind: "topic", title: "Hello", body: "Some details" }),
    ]);
    expect(own[0]).not.toHaveProperty("flag");
    expect(await ownHeld("fan")).toEqual([]);
    const queue = await listHeldQueue(env, "owner", "en", []);
    expect(queue.items).toEqual([
      expect.objectContaining({ id: result.id, kind: "topic", flag: "harassment", care: false, title: "Hello" }),
    ]);
    expect((await listHeldQueue(env, "fan", "en", [])).items).toEqual([]);
    // No vote, comment or reaction can reach it: the entry does not exist yet.
    await expect(mutateEntry(env, "fan", PAGE, { action: "react", id: result.id, value: 1 })).rejects.toThrow();
  });

  it("holds a flagged poll and its options, and the poll takes no votes", async (): Promise<void> => {
    answer = unsafe("S1");
    const result = await mutateEntry(env, "troll", PAGE, {
      action: "create",
      kind: "choice",
      title: "Who goes first",
      options: ["A", "B"],
      duration: 0,
    });
    expect(result.held).toBe(true);
    await expect(mutateEntry(env, "fan", PAGE, { action: "vote", id: result.id, choice: 0 })).rejects.toThrow();
    // The model read the title and each option.
    expect(JSON.stringify(run.mock.calls[0])).toContain(String.raw`Who goes first\n\nA\n\nB`);
  });

  it("holds a flagged comment off the thread and the counts, and approves it with its ID", async (): Promise<void> => {
    answer = unsafe("S10");
    const result = await mutateEntry(env, "troll", PAGE, { action: "comment", id: TOPIC, text: "You are awful" });
    expect(result.held).toBe(true);
    expect(await commentTexts(null)).not.toContain("You are awful");
    expect(await commentTexts("troll")).not.toContain("You are awful");
    const counts = await env.DB.prepare("SELECT comments FROM entry_activity_counts WHERE entry_id=?")
      .bind(TOPIC)
      .first<{ comments: number }>();
    expect(counts?.comments ?? 1).toBe(1);
    expect(await ownHeld("troll")).toEqual([expect.objectContaining({ entryId: TOPIC, kind: "comment" })]);
    const approved = await resolveHeld(env, "owner", { action: "approve", id: result.id });
    expect(approved.published).toMatchObject({ kind: "comment", id: result.id });
    expect(await commentTexts(null)).toContain("You are awful");
    await expect(resolveHeld(env, "owner", { action: "approve", id: result.id })).rejects.toMatchObject({
      status: 404,
    });
  });

  it("holds a flagged edit: the comment keeps its text until the owner approves the edit", async (): Promise<void> => {
    answer = unsafe("S12");
    const result = await mutateComment(env, "troll", { action: "edit", id: COMMENT, text: "Something lewd" });
    expect(result.held).toBe(true);
    expect(await commentTexts(null)).toContain("Kind words");
    const own = await ownHeld("troll");
    expect(own).toEqual([expect.objectContaining({ kind: "edit", commentId: COMMENT, body: "Something lewd" })]);
    await resolveHeld(env, "owner", { action: "approve", id: result.id });
    expect(await commentTexts(null)).toContain("Something lewd");
  });

  it("keeps only the newest edit: a later edit replaces an earlier held edit", async (): Promise<void> => {
    answer = unsafe("S12");
    const first = await mutateComment(env, "troll", { action: "edit", id: COMMENT, text: "Lewd one" });
    const second = await mutateComment(env, "troll", { action: "edit", id: COMMENT, text: "Lewd two" });
    expect((await ownHeld("troll")).map((item) => item.id)).toEqual([second.id]);
    answer = safe;
    await mutateComment(env, "troll", { action: "edit", id: COMMENT, text: "Polite now" });
    expect(await ownHeld("troll")).toEqual([]);
    await expect(resolveHeld(env, "owner", { action: "approve", id: first.id })).rejects.toMatchObject({ status: 404 });
    expect(await commentTexts(null)).toContain("Polite now");
  });

  it("approves a held comment after a mentioned account changed its name, without that mention", async (): Promise<void> => {
    answer = unsafe("S10");
    const text = "@Name owner you are awful";
    const { id } = await mutateEntry(env, "troll", PAGE, {
      action: "comment",
      id: TOPIC,
      text,
      mentions: [{ userId: "owner", start: 0, end: 11 }],
    });
    await env.DB.prepare("UPDATE user SET name='Renamed' WHERE id='owner'").run();
    await resolveHeld(env, "owner", { action: "approve", id });
    expect(await commentTexts(null)).toContain(text);
    const mentions = await env.DB.prepare("SELECT count(*) AS n FROM comment_mentions WHERE comment_id=?")
      .bind(id)
      .first<{ n: number }>();
    expect(mentions?.n).toBe(0);
  });

  it("keeps a newer held edit when an older one is approved", async (): Promise<void> => {
    answer = unsafe("S12");
    const older = await mutateComment(env, "troll", { action: "edit", id: COMMENT, text: "Lewd old" });
    // A newer held edit that arrived after the approval claimed the older one.
    const newer = "50000000-0000-4000-8000-0000000000ff";
    await env.DB.prepare(
      `INSERT INTO held_posts (id,streamer_id,author_id,kind,entry_id,comment_id,payload,flag,created_at)
        VALUES (?,?,'troll','edit',?,?,?,'sexual',?)`,
    )
      .bind(newer, PAGE, TOPIC, COMMENT, JSON.stringify({ action: "edit", id: COMMENT, text: "Lewd new" }), Date.now())
      .run();
    await resolveHeld(env, "owner", { action: "approve", id: older.id });
    expect((await ownHeld("troll")).map((item) => item.id)).toEqual([newer]);
  });

  it("keeps one held edit when two flagged edits arrive at the same time", async (): Promise<void> => {
    answer = unsafe("S12");
    await Promise.all([
      mutateComment(env, "troll", { action: "edit", id: COMMENT, text: "Lewd A" }),
      mutateComment(env, "troll", { action: "edit", id: COMMENT, text: "Lewd B" }),
    ]);
    expect(await ownHeld("troll")).toHaveLength(1);
  });

  it("drops the held edits of a removed comment and the held replies to it", async (): Promise<void> => {
    // A live reply keeps the removed comment as a placeholder.
    await env.DB.prepare(
      "INSERT INTO entry_comments (id,entry_id,author_id,parent_id,text,created_at) VALUES (?,?,'fan',?,'A reply',3)",
    )
      .bind("40000000-0000-4000-8000-000000000022", TOPIC, COMMENT)
      .run();
    answer = unsafe("S10");
    await mutateComment(env, "troll", { action: "edit", id: COMMENT, text: "Rude edit" });
    await mutateEntry(env, "fan", PAGE, { action: "comment", id: TOPIC, parentId: COMMENT, text: "Rude reply" });
    expect((await listHeldQueue(env, "owner", "en", [])).items).toHaveLength(2);
    await mutateComment(env, "troll", { action: "delete", id: COMMENT });
    expect((await listHeldQueue(env, "owner", "en", [])).items).toEqual([]);
  });

  it("holds a flagged Mash Battle and approves it", async (): Promise<void> => {
    answer = unsafe("S10");
    const result = await createMash(env, "troll", PAGE, {
      action: "create",
      kind: "mash",
      title: "Battle",
      options: ["Left", "Right"],
      durationS: 30,
    });
    expect(result.held).toBe(true);
    await resolveHeld(env, "owner", { action: "approve", id: result.id });
    const row = await env.DB.prepare("SELECT 1 AS found FROM entry_mash WHERE entry_id=?").bind(result.id).first();
    expect(row).not.toBeNull();
  });
});

describe("the review queue", (): void => {
  it("approves a topic as a new post with the same ID", async (): Promise<void> => {
    answer = unsafe("S2");
    const { id } = await mutateEntry(env, "troll", PAGE, topic);
    await expect(resolveHeld(env, "fan", { action: "approve", id })).rejects.toMatchObject({ status: 404 });
    const result = await resolveHeld(env, "owner", { action: "approve", id });
    expect(result.published).toMatchObject({ kind: "topic", id });
    expect(await publicTitles()).toContain("Hello");
    expect(await ownHeld("troll")).toEqual([]);
  });

  it("removes a held post, and the author can delete an own held post", async (): Promise<void> => {
    answer = unsafe("S2");
    const first = await mutateEntry(env, "troll", PAGE, topic);
    const second = await mutateEntry(env, "troll", PAGE, { ...topic, title: "Other" });
    await resolveHeld(env, "owner", { action: "remove", id: first.id });
    await expect(resolveHeld(env, "fan", { action: "withdraw", id: second.id })).rejects.toMatchObject({ status: 404 });
    await resolveHeld(env, "troll", { action: "withdraw", id: second.id });
    expect((await listHeldQueue(env, "owner", "en", [])).items).toEqual([]);
    expect(await publicTitles()).not.toContain("Hello");
  });

  it("blocks the author and removes each held post of the author on the page", async (): Promise<void> => {
    answer = unsafe("S10");
    const first = await mutateEntry(env, "troll", PAGE, topic);
    await mutateEntry(env, "troll", PAGE, { action: "comment", id: TOPIC, text: "More abuse" });
    await resolveHeld(env, "owner", { action: "block", id: first.id });
    expect(await participation(env, PAGE, "troll")).toBe("blocked");
    expect(await ownHeld("troll")).toEqual([]);
  });

  it("shows self-harm as a care case without Block author, and publishes it on approval", async (): Promise<void> => {
    answer = unsafe("S11");
    const { id } = await mutateEntry(env, "fan", PAGE, { action: "comment", id: TOPIC, text: "I feel hopeless" });
    const queue = await listHeldQueue(env, "owner", "en", []);
    expect(queue.items[0]).toMatchObject({ id, flag: "self_harm", care: true });
    await expect(resolveHeld(env, "owner", { action: "block", id })).rejects.toMatchObject({ status: 400 });
    expect(await participation(env, PAGE, "fan")).toBe("ok");
    await resolveHeld(env, "owner", { action: "approve", id });
    expect(await commentTexts(null)).toContain("I feel hopeless");
  });

  it("refuses to approve a post of an author that was blocked meanwhile", async (): Promise<void> => {
    answer = unsafe("S10");
    const { id } = await mutateEntry(env, "troll", PAGE, topic);
    await env.DB.prepare(
      "INSERT INTO page_blocks (streamer_id,user_id,created_at,created_by,reason,source) VALUES (?,'troll',1,'owner','','page')",
    )
      .bind(PAGE)
      .run();
    await expect(resolveHeld(env, "owner", { action: "approve", id })).rejects.toMatchObject({
      status: 409,
      code: "author_cannot_post",
    });
    // The failed approval puts the post back, so the owner can still remove it.
    expect((await listHeldQueue(env, "owner", "en", [])).items.map((item) => item.id)).toEqual([id]);
    await resolveHeld(env, "owner", { action: "remove", id });
  });

  it("claims the post before it publishes: a withdrawal first makes the approval fail", async (): Promise<void> => {
    answer = unsafe("S10");
    const { id } = await mutateEntry(env, "troll", PAGE, topic);
    await resolveHeld(env, "troll", { action: "withdraw", id });
    await expect(resolveHeld(env, "owner", { action: "approve", id })).rejects.toMatchObject({ status: 404 });
    expect(await publicTitles()).not.toContain("Hello");
  });

  it("lists the own held posts of one place, 50 on each page", async (): Promise<void> => {
    const now = Date.now();
    const rows = Array.from({ length: 52 }, (_, index) =>
      env.DB.prepare(
        `INSERT INTO held_posts (id,streamer_id,author_id,kind,entry_id,comment_id,payload,flag,created_at)
          VALUES (?,?,'troll','comment',?,NULL,?,'spam',?)`,
      ).bind(
        `50000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        PAGE,
        TOPIC,
        JSON.stringify({ action: "comment", id: TOPIC, text: `Spam ${index}`, mentions: [] }),
        now + index,
      ),
    );
    await env.DB.batch(rows);
    expect((await listOwnHeld(env, "troll", PAGE)).items).toEqual([]);
    const first = await listOwnHeld(env, "troll", PAGE, { entryId: TOPIC });
    expect(first.items).toHaveLength(50);
    expect(first.items[0]).toMatchObject({ body: "Spam 51" });
    const second = await listOwnHeld(env, "troll", PAGE, { entryId: TOPIC, cursor: first.next });
    expect(second.items.map((item) => item.body)).toEqual(["Spam 1", "Spam 0"]);
    expect(second.next).toBeNull();
    await expect(listOwnHeld(env, "troll", PAGE, { entryId: TOPIC, cursor: "bad" })).rejects.toMatchObject({
      status: 400,
    });
  });

  it("lets an administrator review the official Ideas board, without Block author", async (): Promise<void> => {
    const board = "00000000-0000-4000-8000-000000000002";
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO user (id,name,email,email_verified,created_at,updated_at)
          VALUES ('00000000-0000-4000-8000-000000000001','StreamBullets system','',0,0,0),
            ('admin','Admin','admin@example.test',1,0,0)`,
      ),
      env.DB.prepare(
        `INSERT INTO streamers (id,owner_id,handle,name,about,is_official)
          VALUES (?,'00000000-0000-4000-8000-000000000001','streambullets','StreamBullets','',1)`,
      ).bind(board),
    ]);
    answer = unsafe("S10");
    const { id } = await mutateEntry(env, "troll", board, { ...topic, category: "feature" });
    expect((await listHeldQueue(env, "owner", "en", [])).items).toEqual([]);
    // Without the admin session check, the queue leaves the board out and each action is refused.
    expect((await listHeldQueue(env, "admin", "en", [])).items).toEqual([]);
    await expect(resolveHeld(env, "admin", { action: "remove", id })).rejects.toMatchObject({
      status: 403,
      code: "step_up_required",
    });
    const queue = await listHeldQueue(env, "admin", "en", [], null, true);
    expect(queue.items).toEqual([
      expect.objectContaining({ id, page: { handle: "streambullets", name: "StreamBullets", official: true } }),
    ]);
    const inbox = await listNotifications(env, "admin");
    expect(inbox.notifications).toEqual([
      expect.objectContaining({ kind: "held", count: 1, read: false, href: "/admin?view=review" }),
    ]);
    await expect(resolveHeld(env, "admin", { action: "block", id }, pass)).rejects.toMatchObject({ status: 400 });
    await expect(resolveHeld(env, "owner", { action: "approve", id })).rejects.toMatchObject({ status: 404 });
    // The administrator's own page keeps its own read state.
    await env.DB.prepare("UPDATE streamers SET owner_id='admin' WHERE id=?").bind(PAGE).run();
    await mutateEntry(env, "troll", PAGE, topic);
    expect((await listNotifications(env, "admin")).notifications).toHaveLength(2);
    await markNotification(env, "admin", board.replaceAll("-", ""), true);
    const after = (await listNotifications(env, "admin")).notifications;
    const states = Object.fromEntries(after.map((row) => [row.id, row.read]));
    expect(after.find((row) => row.id === PAGE.replaceAll("-", ""))?.href).toBe("/tools?view=review");
    expect(states).toEqual({ [board.replaceAll("-", "")]: true, [PAGE.replaceAll("-", "")]: false });
    await resolveHeld(env, "admin", { action: "approve", id }, pass);
    const published = await env.DB.prepare("SELECT streamer_id FROM entries WHERE id=?").bind(id).first();
    expect(published).toEqual({ streamer_id: board });
  });

  it("stops a post when the owner blocks its author while the model reads it", async (): Promise<void> => {
    answer = async (): Promise<unknown> => {
      await env.DB.prepare(
        "INSERT INTO page_blocks (streamer_id,user_id,created_at,created_by,reason,source) VALUES (?,'troll',1,'owner','','page')",
      )
        .bind(PAGE)
        .run();
      return { response: "unsafe\nS10" };
    };
    await expect(mutateEntry(env, "troll", PAGE, topic)).rejects.toMatchObject({ code: "blocked_on_page" });
    expect((await listHeldQueue(env, "owner", "en", [])).items).toEqual([]);
    await env.DB.prepare("DELETE FROM page_blocks").run();
    answer = async (): Promise<unknown> => {
      await env.DB.prepare(
        "INSERT INTO page_blocks (streamer_id,user_id,created_at,created_by,reason,source) VALUES (?,'troll',1,'owner','','page')",
      )
        .bind(PAGE)
        .run();
      return { response: "safe" };
    };
    await expect(mutateEntry(env, "troll", PAGE, topic)).rejects.toMatchObject({ code: "blocked_on_page" });
    expect(await publicTitles()).not.toContain("Hello");
  });

  it("tells the owner in the notifications, and marks the row read and unread", async (): Promise<void> => {
    answer = unsafe("S10");
    await mutateEntry(env, "troll", PAGE, topic);
    await mutateEntry(env, "troll", PAGE, { ...topic, title: "Again" });
    let list = await listNotifications(env, "owner");
    const row = list.notifications.find((item) => item.kind === "held");
    expect(row).toMatchObject({ kind: "held", count: 2, read: false, href: "/tools?view=review" });
    expect(list.unreadCount).toBe(1);
    expect((await listNotifications(env, "troll")).notifications.some((item) => item.kind === "held")).toBe(false);
    await markNotification(env, "owner", row!.id, true);
    list = await listNotifications(env, "owner");
    expect(list.unreadCount).toBe(0);
    await markNotification(env, "owner", row!.id, false);
    expect((await listNotifications(env, "owner")).unreadCount).toBe(1);
    await markAllNotifications(env, "owner");
    expect((await listNotifications(env, "owner")).unreadCount).toBe(0);
    // A new held post makes the row unread again.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await mutateEntry(env, "troll", PAGE, { ...topic, title: "Third" });
    expect((await listNotifications(env, "owner")).unreadCount).toBe(1);
  });

  it("puts the own held posts in the account export, and the cleanup removes old ones", async (): Promise<void> => {
    answer = unsafe("S10");
    await mutateEntry(env, "troll", PAGE, topic);
    const data = await exportModeration(env, "troll");
    expect(data.heldPosts).toEqual([
      expect.objectContaining({
        kind: "topic",
        streamerHandle: HANDLE,
        text: { title: "Hello", body: "Some details", options: [] },
      }),
    ]);
    await pruneHeldPosts(env, Date.now() + 91 * 86_400_000).run();
    expect(await ownHeld("troll")).toEqual([]);
  });
});

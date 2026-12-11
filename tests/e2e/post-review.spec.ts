import { randomUUID } from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import { test, expect, newPage, close } from "./coverage";
import { clientIp } from "./client-ips";
import { accounts, runSql, signedIn } from "./fixtures";

// The AI review of posts (docs/moderation.md#ai-review). The local test server has no Workers AI, so the spec stores
// held posts directly, as the review would, and checks who sees them and what the owner's actions do.

const PAGE = "other_host";

function sqlText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

async function seedHeld(topicId: string, commentId: string): Promise<void> {
  const viewer = (await accounts()).viewer.id;
  const topic = JSON.stringify({
    action: "create",
    kind: "topic",
    title: "Held topic for review",
    body: "Rude details",
    category: "Gaming",
  });
  const now = Date.now();
  await runSql("post-review", [
    `INSERT INTO held_posts (id,streamer_id,author_id,kind,entry_id,comment_id,payload,flag,created_at)
      SELECT ${sqlText(topicId)},id,${sqlText(viewer)},'topic',NULL,NULL,${sqlText(topic)},'harassment',${now}
      FROM streamers WHERE handle='${PAGE}';`,
    `INSERT INTO held_posts (id,streamer_id,author_id,kind,entry_id,comment_id,payload,flag,created_at)
      SELECT ${sqlText(commentId)},e.streamer_id,${sqlText(viewer)},'comment',e.id,NULL,
        json_object('action','comment','id',e.id,'text','I feel hopeless lately','mentions',json('[]')),'self_harm',${now + 1}
      FROM entries e JOIN streamers s ON s.id=e.streamer_id WHERE s.handle='${PAGE}' AND e.title='Leaver discussion';`,
  ]);
}

// The ID of the seeded topic of the other page.
async function leaverTopic(api: APIRequestContext): Promise<string> {
  const board = (await (await api.get(`/api/streamers/${PAGE}`)).json()) as {
    entries: { id: string; title: string }[];
  };
  const entry = board.entries.find((item) => item.title === "Leaver discussion");
  if (!entry) throw new Error("Missing seeded topic.");
  return entry.id;
}

test("a held post is visible only to its author and the owner, who approves it or does not publish it", async ({
  browser,
  request,
}) => {
  const topicId = randomUUID();
  const commentId = randomUUID();
  await seedHeld(topicId, commentId);

  // Nobody else sees the held topic, not even in the API.
  const board = (await (await request.get(`/api/streamers/${PAGE}`)).json()) as { entries: { title: string }[] };
  expect(board.entries.map((entry) => entry.title)).not.toContain("Held topic for review");

  // The author sees it marked "Awaiting review", without the reason.
  const author = await signedIn(browser, "viewer", clientIp("post-review", 112));
  const authorPage = await newPage(author);
  await authorPage.goto(`/@${PAGE}?view=topics`);
  const awaiting = authorPage.getByRole("region", { name: "Your posts awaiting review" });
  await expect(awaiting).toContainText("Awaiting review");
  await expect(awaiting).toContainText("Held topic for review");
  await expect(awaiting).not.toContainText("Harassment");
  await expect(awaiting).not.toContainText("I feel hopeless lately");
  // The held comment shows only in the discussion of its topic.
  await authorPage.goto(`/@${PAGE}?view=topics&entry=${await leaverTopic(request)}`);
  await expect(authorPage.getByRole("region", { name: "Your comments awaiting review" })).toContainText(
    "I feel hopeless lately",
  );

  // The owner gets one notification row, and the queue lists both posts with plain-language categories.
  const owner = await signedIn(browser, "otherowner", clientIp("post-review", 113));
  const inbox = (await (await owner.request.get("/api/notifications")).json()) as {
    notifications: { kind: string; count: number; href: string }[];
  };
  expect(inbox.notifications.find((item) => item.kind === "held")).toMatchObject({
    count: 2,
    href: "/tools?view=review",
  });
  const page = await newPage(owner);
  await page.goto("/tools?view=review");
  await expect(page.getByRole("heading", { name: "Posts waiting for review" })).toBeVisible();
  const topicCard = page.locator(".review-card").filter({ hasText: "Held topic for review" });
  const careCard = page.locator(".review-card").filter({ hasText: "I feel hopeless lately" });
  await expect(topicCard).toContainText("Harassment, hate, or personal data");
  await expect(careCard).toContainText("May need support");
  await expect(careCard.getByRole("button", { name: "Block author" })).toHaveCount(0);

  await topicCard.getByRole("button", { name: "Approve" }).click();
  await expect(topicCard).toHaveCount(0);
  const published = (await (await request.get(`/api/streamers/${PAGE}`)).json()) as { entries: { title: string }[] };
  expect(published.entries.map((entry) => entry.title)).toContain("Held topic for review");

  await careCard.getByRole("button", { name: "Do not publish" }).click();
  await expect(page.getByText("Nothing to review")).toBeVisible();

  // The author's list is empty again.
  await authorPage.reload();
  await expect(authorPage.getByRole("region", { name: "Your posts awaiting review" })).toHaveCount(0);
  await Promise.all([close(author), close(owner)]);
});

test("an administrator reviews the held posts of the official Ideas board in the admin area", async ({ browser }) => {
  const id = randomUUID();
  const viewer = (await accounts()).viewer.id;
  const idea = JSON.stringify({ action: "create", kind: "topic", title: "Held idea for admins", category: "feature" });
  await runSql("post-review", [
    `INSERT INTO held_posts (id,streamer_id,author_id,kind,entry_id,comment_id,payload,flag,created_at)
      SELECT ${sqlText(id)},id,${sqlText(viewer)},'topic',NULL,NULL,${sqlText(idea)},'spam',${Date.now()}
      FROM streamers WHERE handle='streambullets';`,
  ]);
  const admin = await signedIn(browser, "admin", clientIp("post-review", 114));
  const inbox = (await (await admin.request.get("/api/notifications")).json()) as {
    notifications: { kind: string; href: string }[];
  };
  expect(inbox.notifications.some((item) => item.kind === "held" && item.href === "/admin?view=review")).toBe(true);
  const page = await newPage(admin);
  await page.goto("/admin?view=review");
  const card = page.locator(".review-card").filter({ hasText: "Held idea for admins" });
  await expect(card).toContainText("StreamBullets");
  await expect(card.getByRole("button", { name: "Block author" })).toHaveCount(0);
  await card.getByRole("button", { name: "Remove" }).click();
  await expect(card).toHaveCount(0);
  await close(admin);
});

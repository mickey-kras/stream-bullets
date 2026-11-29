import { randomUUID } from "node:crypto";
import { close, expect, newPage, test } from "./coverage";
import { accounts, runSql, signedIn } from "./fixtures";
import { clientIp } from "./client-ips";

test("a YouTube link in a topic or a comment shows its player", async ({ browser }) => {
  const users = await accounts();
  const entryId: string = randomUUID();
  const commentId: string = randomUUID();
  const now: number = Date.now();
  await runSql("youtube-embeds", [
    `INSERT INTO entries(id,streamer_id,author_id,kind,title,body,category,created_at) SELECT '${entryId}',id,'${users.viewer.id}','topic','Watch this','See https://youtu.be/aaaaaaaaaaa?t=90.','Just chatting',${now} FROM streamers WHERE handle='test_host';`,
    `INSERT INTO entry_comments(id,entry_id,author_id,text,created_at) VALUES ('${commentId}','${entryId}','${users.viewer.id}','Also [this](https://www.youtube.com/watch?v=bbbbbbbbbbb) and https://example.com/x',${now});`,
  ]);
  const viewer = await signedIn(browser, "viewer", clientIp("youtube-embeds", 22));
  try {
    const page = await newPage(viewer);
    const response = await page.goto(`/@test_host?view=topics&entry=${entryId}`);
    expect(response?.headers()["content-security-policy"]).toContain("frame-src https://www.youtube-nocookie.com");
    await expect(page.locator("#detail .youtube-embed").first()).toHaveAttribute(
      "src",
      "https://www.youtube-nocookie.com/embed/aaaaaaaaaaa?start=90",
    );
    const players = page.locator(`#cm-${commentId} iframe[title="YouTube video"]`);
    await expect(players).toHaveCount(1);
    await expect(players).toHaveAttribute("src", "https://www.youtube-nocookie.com/embed/bbbbbbbbbbb");
  } finally {
    await close(viewer);
  }
});

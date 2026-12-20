import { randomUUID } from "node:crypto";
import { close, expect, newPage, test } from "./coverage";
import { accounts, runSql, signedIn } from "./fixtures";
import { clientIp } from "./client-ips";

test("the page owner replies to a comment two times during a stream, and every reader sees each time range with its buttons", async ({
  browser,
}) => {
  const users = await accounts();
  const entryId: string = randomUUID();
  const commentId: string = randomUUID();
  const eventId: string = randomUUID();
  const sessionId: string = randomUUID();
  const now: number = Date.now();
  // The stream is live on YouTube for 30 minutes and on Twitch for 40 minutes: a scheduled stream with a source for
  // each platform, and a live session with an open interval for each.
  const timeline: string = JSON.stringify({
    v: 1,
    bucketMs: 300_000,
    start: now - 40 * 60_000,
    chat: {},
    support: {},
    votes: [],
    intervals: [
      { platform: "twitch", from: now - 40 * 60_000, to: now, endedBy: "provider" },
      { platform: "youtube", from: now - 30 * 60_000, to: now, endedBy: "provider" },
    ],
    gaps: [],
    markers: [],
  });
  await runSql("comment-answer", [
    `INSERT INTO entries(id,streamer_id,author_id,kind,title,body,category,created_at) SELECT '${entryId}',id,'${users.viewer.id}','topic','Answered questions','Ask during the stream.','Just chatting',${now} FROM streamers WHERE handle='test_host';`,
    `INSERT INTO entry_comments(id,entry_id,author_id,text,created_at) VALUES ('${commentId}','${entryId}','${users.viewer.id}','Which game is next?',${now});`,
    `INSERT INTO stream_events(id,streamer_id,title,starts_at,duration_min,platform,url,tz,created_at,updated_at) SELECT '${eventId}',id,'Answer stream',${now - 30 * 60_000},120,'youtube','https://www.youtube.com/watch?v=answer1','UTC',${now},${now} FROM streamers WHERE handle='test_host';`,
    `INSERT INTO stream_event_sources(streamer_id,platform,external_id,event_id,url,read_at) SELECT id,'twitch','answer-twitch','${eventId}','https://www.twitch.tv/answer_host',${now} FROM streamers WHERE handle='test_host';`,
    `INSERT INTO stream_sessions(id,streamer_id,status,started_at,started_by,event_id,title,summary,timeline,created_at,updated_at) SELECT '${sessionId}',id,'live',${now - 40 * 60_000},'twitch','${eventId}','Answer stream','{}','${timeline}',${now},${now} FROM streamers WHERE handle='test_host';`,
  ]);
  const owner = await signedIn(browser, "owner", clientIp("comment-answer", 20));
  const viewer = await signedIn(browser, "viewer", clientIp("comment-answer", 21));
  try {
    const ownerPage = await newPage(owner);
    await ownerPage.goto(`/@test_host?view=topics&entry=${entryId}`);
    const comment = ownerPage.locator(`#cm-${commentId}`);
    const youtube = /^https:\/\/www\.youtube\.com\/watch\?v=answer1&t=18\d\ds$/;
    await comment.getByRole("button", { name: "Start replying" }).click();
    await expect(comment.getByRole("region", { name: "Replying now" })).toBeVisible();
    await expect(comment.locator("[data-answer-range]")).toHaveText(/^from 0:30:\d\d$/);
    // One button for each platform where the stream is live: YouTube first, then Twitch, at the exact time of the
    // start, 30 minutes into the stream on YouTube. Twitch takes no time code on a channel address.
    const watch = comment.locator("a.answer-watch");
    await expect(watch).toHaveText(["YouTube", "Twitch"]);
    await expect(watch.nth(0)).toHaveAttribute("href", youtube);
    await expect(watch.nth(0)).toHaveAccessibleName(/^Watch on YouTube from 0:30:\d\d$/);
    await expect(watch.nth(1)).toHaveAttribute("href", "https://www.twitch.tv/answer_host");
    await comment.getByRole("button", { name: "End replying" }).click();
    await expect(comment.getByRole("region", { name: "Answered on stream" })).toBeVisible();
    await expect(watch.nth(0)).toHaveAttribute("href", youtube);

    // The owner changes the time range in hours, minutes and seconds, in place of the card.
    const actions = comment.getByRole("button", { name: "Answer actions" });
    await actions.click();
    await ownerPage.getByRole("menuitem", { name: "Edit time range" }).click();
    const editor = comment.getByRole("form", { name: "Edit time range" });
    await editor.getByLabel("Starts at").fill("1:30");
    await editor.getByLabel("Ends at").fill("0:02:25");
    await editor.getByRole("button", { name: "End 5 seconds later" }).click();
    await expect(editor.getByLabel("Ends at")).toHaveValue("0:02:30");
    await expect(editor).toContainText("Length 1 min 0 s");
    await editor.getByRole("button", { name: "Save time range" }).click();
    await expect(editor).toHaveCount(0);
    await expect(watch.nth(0)).toHaveAttribute("href", "https://www.youtube.com/watch?v=answer1&t=90s");
    await expect(comment.locator("[data-answer-range]")).toHaveText("0:01:30–0:02:30 (1 min 0 s)");

    // A second reply adds a time range, and the first one stays.
    await actions.click();
    await ownerPage.getByRole("menuitem", { name: "Start replying again" }).click();
    await expect(comment.getByRole("region", { name: "Replying now" })).toBeVisible();
    await expect(comment.getByRole("region", { name: "Answered on stream" })).toBeVisible();
    // One reply at a time: the menu of the first range has no restart while the second one is open.
    await actions.click();
    await expect(ownerPage.getByRole("menuitem", { name: "Edit time range" })).toBeVisible();
    await expect(ownerPage.getByRole("menuitem", { name: "Start replying again" })).toHaveCount(0);
    await ownerPage.keyboard.press("Escape");
    await comment.getByRole("button", { name: "End replying" }).click();
    // The two ranges of the stream share one card, a row each.
    const ranges = comment.locator("[data-answer-range]");
    await expect(ranges).toHaveText(["0:01:30–0:02:30 (1 min 0 s)", /^0:30:\d\d–0:30:\d\d \(\d+ s\)$/]);
    await expect(comment.getByRole("region", { name: "Answered on stream" })).toHaveCount(1);
    await expect(watch).toHaveText(["YouTube", "Twitch", "YouTube", "Twitch"]);

    // The author of the comment sees each range with its buttons, and no control.
    const page = await newPage(viewer);
    await page.goto(`/@test_host?view=topics&entry=${entryId}`);
    const seen = page.locator(`#cm-${commentId}`);
    await expect(seen.getByRole("region", { name: "Answered on stream" })).toBeVisible();
    await expect(seen.locator("[data-answer-range]")).toHaveText([
      "0:01:30–0:02:30 (1 min 0 s)",
      /^0:30:\d\d–0:30:\d\d \(\d+ s\)$/,
    ]);
    await expect(seen.locator("a.answer-watch")).toHaveText(["YouTube", "Twitch", "YouTube", "Twitch"]);
    await expect(seen.locator("a.answer-watch").nth(0)).toHaveAttribute(
      "href",
      "https://www.youtube.com/watch?v=answer1&t=90s",
    );
    await expect(seen.locator("a.answer-watch").nth(2)).toHaveAttribute("href", youtube);
    await expect(seen.getByRole("button", { name: /Start replying/ })).toHaveCount(0);
    await expect(seen.getByRole("button", { name: "Answer actions" })).toHaveCount(0);

    // A new time code of one range reaches an open discussion with a refresh, without a page reload. An end
    // before the start is refused before it is sent.
    await expect(actions).toHaveCount(2);
    await actions.nth(1).click();
    await ownerPage.getByRole("menuitem", { name: "Edit time range" }).click();
    await editor.getByLabel("Starts at").fill("0:02:00");
    await editor.getByLabel("Ends at").fill("0:01:00");
    await editor.getByRole("button", { name: "Save time range" }).click();
    await expect(editor.getByRole("alert")).toHaveText("The end can't be before the start.");
    await editor.getByLabel("Ends at").fill("130");
    await editor.getByRole("button", { name: "Save time range" }).click();
    // The ranges stay in the order of their replies.
    await expect(ranges).toHaveText(["0:01:30–0:02:30 (1 min 0 s)", "0:02:00–0:02:10 (10 s)"]);
    await expect(watch.nth(2)).toHaveAttribute("href", "https://www.youtube.com/watch?v=answer1&t=120s");
    await page.getByRole("button", { name: "Refresh comments" }).click();
    await expect(seen.locator("[data-answer-range]")).toHaveText([
      "0:01:30–0:02:30 (1 min 0 s)",
      "0:02:00–0:02:10 (10 s)",
    ]);

    // The owner removes one range, then the mark.
    await actions.nth(0).click();
    await ownerPage.getByRole("menuitem", { name: "Remove this time range" }).click();
    await expect(ranges).toHaveText(["0:02:00–0:02:10 (10 s)"]);
    await expect(watch.nth(0)).toHaveAttribute("href", "https://www.youtube.com/watch?v=answer1&t=120s");
    await actions.click();
    await expect(ownerPage.getByRole("menuitem", { name: "Remove this time range" })).toHaveCount(0);
    await ownerPage.getByRole("menuitem", { name: "Remove the answered mark" }).click();
    await expect(comment.getByRole("button", { name: "Start replying", exact: true })).toBeVisible();
    await page.reload();
    await expect(page.locator(`#cm-${commentId}`).getByText(/Answered/)).toHaveCount(0);
  } finally {
    await close(owner);
    await close(viewer);
    // A live stream on the page changes what the later tests of the page see.
    await runSql("comment-answer-cleanup", [
      `DELETE FROM stream_sessions WHERE id='${sessionId}';`,
      `DELETE FROM stream_event_sources WHERE event_id='${eventId}';`,
      `DELETE FROM stream_events WHERE id='${eventId}';`,
    ]);
  }
});

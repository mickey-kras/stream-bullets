import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createStaticHandler, createStaticRouter, StaticRouterProvider } from "react-router";
import { describe, expect, it } from "vitest";
import { appendNew, boardShowsHeld, heldUrl, showsAwaiting } from "../app/components/awaiting-review";
import { resolvedBy } from "../app/components/tools/review-section";
import { ReviewCard } from "../app/components/tools/review-card";
import { NOTIFICATION_KINDS, notificationLabel } from "../app/lib/notification-kinds";
import type { HeldPost, NotificationItem, OwnHeldPost } from "../app/types";

const NOW = 1_800_000_000_000;

async function markup(element: ReactElement): Promise<string> {
  const handler = createStaticHandler([{ path: "/tools", Component: () => element, loader: () => null }]);
  const context = await handler.query(new Request("https://stream.example.test/tools"));
  if (context instanceof Response) throw new Error("Expected route data.");
  return renderToStaticMarkup(
    createElement(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }),
  );
}

function held(overrides: Partial<HeldPost> = {}): HeldPost {
  return {
    id: "60000000-0000-4000-8000-000000000001",
    kind: "comment",
    flag: "harassment",
    care: false,
    author: { id: "troll", name: "cris27403", avatar: null, avatarPreset: 3 },
    title: "",
    body: "Ты ужасен",
    options: [],
    entry: { id: "60000000-0000-4000-8000-000000000011", kind: "topic", title: "Friday stream" },
    page: { handle: "owner_page", name: "Owner page", official: false },
    createdAt: NOW,
    translation: { text: "You are awful", from: "ru" },
    ...overrides,
  };
}

function card(item: HeldPost): Promise<string> {
  return markup(createElement(ReviewCard, { item, busy: false, onAction: () => undefined }));
}

describe("the review queue card", (): void => {
  it("shows the kind, the topic, the category in plain words, the translation and the three actions", async (): Promise<void> => {
    const html = await card(held());
    expect(html).toContain("Comment");
    expect(html).toContain('href="/@owner_page?view=topics&amp;entry=60000000-0000-4000-8000-000000000011"');
    expect(html).toContain("Harassment, hate, or personal data");
    expect(html).toContain("You are awful");
    expect(html).toContain("Show original");
    expect(html).not.toContain("Ты ужасен");
    for (const label of ["Approve", "Remove", "Block author"]) expect(html).toContain(label);
  });

  it("shows a care post as May need support, with no Block author", async (): Promise<void> => {
    const html = await card(held({ flag: "self_harm", care: true, translation: null, body: "I feel hopeless" }));
    expect(html).toContain("May need support");
    expect(html).toContain("not a violation");
    expect(html).toContain("Publish");
    expect(html).toContain("Do not publish");
    expect(html).not.toContain("Block author");
    expect(html).toContain('data-care="true"');
  });

  it("takes a blocked author's cards from the same page only", (): void => {
    const own = held();
    const other = held({ id: "60000000-0000-4000-8000-000000000002" });
    const ideas = held({
      id: "60000000-0000-4000-8000-000000000003",
      page: { handle: "streambullets", name: "StreamBullets", official: true },
    });
    expect(resolvedBy(own, own, "remove")).toBe(true);
    expect(resolvedBy(other, own, "remove")).toBe(false);
    expect(resolvedBy(other, own, "block")).toBe(true);
    expect(resolvedBy(ideas, own, "block")).toBe(false);
  });

  it("names the Ideas board for an administrator, links into it, and has no Block author there", async (): Promise<void> => {
    const html = await card(held({ page: { handle: "streambullets", name: "StreamBullets", official: true } }));
    expect(html).toContain("StreamBullets");
    expect(html).toContain("/@streambullets?view=topics&amp;entry=");
    expect(html).toContain("Approve");
    expect(html).not.toContain("Block author");
  });

  it("shows the title and the options of a held poll", async (): Promise<void> => {
    const html = await card(
      held({ kind: "poll", entry: null, title: "Pick one", body: "", options: ["Red", "Blue"], translation: null }),
    );
    expect(html).toContain("Poll");
    expect(html).toContain("Pick one\n\nRed\n\nBlue");
  });
});

describe("the author's Awaiting review list", (): void => {
  it("asks for the board or one topic, and shows on the topic and poll lists", (): void => {
    expect(heldUrl("my_page", null)).toBe("/api/streamers/my_page/held");
    expect(heldUrl("my_page", "t1")).toBe("/api/streamers/my_page/held?entry=t1");
    expect(heldUrl("my_page", "t1", "5.x")).toBe("/api/streamers/my_page/held?entry=t1&cursor=5.x");
    expect(showsAwaiting([], null)).toBe(false);
    expect(showsAwaiting([], "5.x")).toBe(true);
    expect(boardShowsHeld({ id: "fan" }, "topics")).toBe(true);
    expect(boardShowsHeld({ id: "fan" }, "polls")).toBe(true);
    expect(boardShowsHeld(null, "topics")).toBe(false);
    expect(boardShowsHeld({ id: "fan" }, "schedule")).toBe(false);
  });

  it("adds an older page after the loaded posts, without a post it already shows", (): void => {
    const post = (id: string): OwnHeldPost => ({
      id,
      kind: "topic",
      entryId: null,
      commentId: null,
      title: id,
      body: "",
      options: [],
      createdAt: NOW,
    });
    const ids: string[] = appendNew([post("b"), post("a")], [post("a"), post("c")]).map(
      (item: OwnHeldPost): string => item.id,
    );
    expect(ids).toEqual(["b", "a", "c"]);
  });
});

describe("the held notification", (): void => {
  it("has its row in the kind map: an icon, a single row, and a count", (): void => {
    expect(NOTIFICATION_KINDS.held).toMatchObject({ icon: "shield-check", grouped: false });
    const item: NotificationItem = {
      id: "6".repeat(32),
      kind: "held",
      count: 2,
      commentId: null,
      entryId: null,
      title: null,
      handle: "owner_page",
      href: "/tools?view=review",
      actor: null,
      createdAt: NOW,
      read: false,
    };
    expect(notificationLabel(item)).toBe("2 posts on your page are waiting for your review");
    expect(notificationLabel({ ...item, count: 1 })).toBe("1 post on your page is waiting for your review");
  });
});

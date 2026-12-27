import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createStaticHandler, createStaticRouter, StaticRouterProvider } from "react-router";
import { expect, it } from "vitest";
import { DeleteButton, Discussion } from "../app/components/discussion";
import { MentionInput } from "../app/components/mention-input";
import { Notifications, NotificationSettings, type NotificationCenter } from "../app/components/notifications";
import type { NotificationSnapshot, StreamerStatus, Viewer } from "../app/types";

async function render(content: ReactNode): Promise<string> {
  const handler = createStaticHandler([{ path: "/", Component: (): ReactNode => content }]);
  const context = await handler.query(new Request("https://stream.example.test/"));
  if (context instanceof Response) throw new Error("Expected a discussion render.");
  return renderToStaticMarkup(
    createElement(StaticRouterProvider, {
      router: createStaticRouter(handler.dataRoutes, context),
      context,
      hydrate: false,
    }),
  );
}

it("keeps delete controls enabled by default and exposes the full accessible label for a short caption", () => {
  const onDelete = async (): Promise<void> => {};
  const enabled: string = renderToStaticMarkup(createElement(DeleteButton, { label: "Delete comment", onDelete }));
  expect(enabled).toContain("Delete comment</button>");
  expect(enabled).not.toContain("disabled");
  const disabled: string = renderToStaticMarkup(
    createElement(DeleteButton, {
      label: "Delete comment",
      text: "Delete",
      disabled: true,
      onDelete,
    }),
  );
  expect(disabled).toContain('disabled="" aria-label="Delete comment"');
  expect(disabled).toContain("Delete</button>");
});

it.each<StreamerStatus>(["frozen", "suspended"])("renders a disabled composer on a %s page", async (status) => {
  const viewer: Viewer = {
    id: "viewer",
    name: "Viewer",
    avatar: null,
    avatarPreset: null,
    locale: null,
    displayPrefs: null,
    keepOriginal: [],
  };
  const markup: string = await render(
    createElement(Discussion, {
      entryId: "entry",
      handle: "host",
      viewer,
      ownerId: "owner",
      status,
      refreshKey: 0,
      onChanged: (): void => {},
    }),
  );
  expect(markup).toMatch(/<textarea[^>]*disabled=""[^>]*aria-label="Write a comment"/u);
  expect(markup).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/u);
  expect(markup).toContain(
    status === "frozen"
      ? "Comments are paused while this page is frozen."
      : "Comments are closed while this page is suspended.",
  );
});

const off = { replies: false, mentions: false, topics: false, polls: false, comments: false, pollClosed: false };

it("renders the empty inbox as a caught-up state, without preferences until the settings open", async () => {
  const initial: NotificationSnapshot = {
    notifications: [],
    nextCursor: null,
    unreadCount: 0,
    preferences: { ...off, push: off, email: off, emailDaily: false },
    pushKey: null,
    emailTo: null,
  };
  const markup: string = await render(createElement(Notifications, { initial }));
  expect(markup).toContain("You&#x27;re all caught up");
  expect(markup).toContain("Replies to your comments, mentions, and new activity on your page show up here.");
  expect(markup).toContain('aria-label="Notification settings"');
  expect(markup).toContain("Unread notifications: 0");
  // No count badge, and "Mark all as read" waits for an unread row.
  expect(markup).not.toContain('class="notification-count"');
  expect(markup).toMatch(/<button type="button" class="notification-mark-all" disabled="">/u);
  expect(markup).not.toContain('role="switch"');
  expect(markup).not.toContain("Load more notifications");
  // Without a push key the server sends no browser push: no push column.
  expect(markup).not.toContain("Browser push");
});

it("renders the preference switches in two groups, with a description for each", () => {
  const center = {
    preferences: {
      replies: true, mentions: false, topics: true, polls: false, comments: true, pollClosed: true,
      push: { ...off, replies: true },
      email: { ...off, topics: true },
      emailDaily: false,
    },
    pushKey: null,
    emailTo: null,
    saveState: "saved",
    saveError: "",
    setPreference: (): void => {},
  } as unknown as NotificationCenter;
  const markup: string = renderToStaticMarkup(createElement(NotificationSettings, { center }));
  expect(markup).toContain("<legend>Your activity</legend>");
  expect(markup).toContain("<legend>Your page</legend>");
  expect(markup.match(/role="switch"/gu)).toHaveLength(6);
  expect(markup.match(/checked=""/gu)).toHaveLength(4);
  expect(markup).toContain("Someone replies to one of your comments.");
  expect(markup).toContain("Notification preferences saved.");
  // Without a push key the server sends no browser push: one in-app switch for each kind.
  expect(markup).not.toContain("Browser push");
  expect(markup).toMatch(/aria-labelledby="[^"]+-replies [^"]+-app"/u);

  // With a push key each kind has a push switch too. It needs the in-app switch of its kind.
  const push: string = renderToStaticMarkup(
    createElement(NotificationSettings, { center: { ...center, pushKey: "key" } }),
  );
  expect(push.match(/role="switch"/gu)).toHaveLength(12);
  expect(push.match(/checked=""/gu)).toHaveLength(5);
  expect(push.match(/<input[^>]*disabled=""/gu)).toHaveLength(2);
  expect(push).toMatch(/aria-labelledby="[^"]+-polls [^"]+-push" aria-describedby="[^"]+-polls-description"/u);
  expect(push).toContain("Browser push sends a copy of each new notification");
  expect(push).not.toContain("Email");

  // With an address each kind has an email switch, and the digest has a frequency.
  const email: string = renderToStaticMarkup(
    createElement(NotificationSettings, { center: { ...center, emailTo: "me@example.test" } }),
  );
  expect(email.match(/role="switch"/gu)).toHaveLength(12);
  expect(email).toContain("of the selected kinds to me@example.test.");
  expect(email).toMatch(/aria-labelledby="[^"]+-topics [^"]+-email"/u);
  expect(email.match(/type="radio"/gu)).toHaveLength(2);
  expect(email).toMatch(/type="radio"[^>]*checked=""[^>]*\/>Weekly/u);
});

it("renders a group of each kind with its count, and a single notification with its author and topic", async () => {
  const base = { commentId: null, entryId: null, title: null, handle: "host", actor: null, createdAt: 0, read: false };
  const initial: NotificationSnapshot = {
    notifications: [
      { ...base, id: "a", kind: "topic", count: 12, href: "/@host?view=topics" },
      { ...base, id: "b", kind: "poll", count: 1, href: "/@host?view=polls" },
      { ...base, id: "c", kind: "comment", count: 34, title: "Friday's stream", entryId: "e", href: "/@host?view=topics&entry=e" },
      { ...base, id: "d", kind: "poll_closed", count: 1, title: "Best map", entryId: "p", href: "/@host?view=polls&entry=p", read: true },
      { ...base, id: "f", kind: "reply", count: 1, actor: "fan", commentId: "x", entryId: "e", title: "Friday's stream", href: "/@host?view=topics&entry=e&comment=x" },
    ],
    nextCursor: "1.f",
    unreadCount: 4,
    preferences: {
      replies: true, mentions: true, topics: true, polls: false, comments: true, pollClosed: true,
      push: { ...off, replies: true },
      email: { ...off, topics: true },
      emailDaily: false,
    },
    pushKey: "key",
    emailTo: null,
  };
  const markup: string = await render(createElement(Notifications, { initial }));
  expect(markup).toContain("12 new topics on your page");
  expect(markup).toContain("1 new poll on your page");
  expect(markup).toContain("34 new comments on “Friday&#x27;s stream”");
  expect(markup).toContain("Your poll “Best map” closed");
  expect(markup).toContain("fan replied to your comment on “Friday&#x27;s stream”");
  // Groups with events open their list; a closed poll and a single notification are links.
  expect(markup.match(/aria-expanded="false"/gu)).toHaveLength(3);
  expect(markup).toContain('href="/@host?view=polls&amp;entry=p"');
  // Four unread rows: a dot and "Mark read" each. The read row offers "Mark unread".
  expect(markup.match(/class="notification-dot"/gu)).toHaveLength(4);
  expect(markup.match(/aria-label="Mark read"/gu)).toHaveLength(4);
  expect(markup.match(/aria-label="Mark unread"/gu)).toHaveLength(1);
  expect(markup).toContain('<span class="notification-count" aria-hidden="true">4</span>');
  expect(markup).toContain('aria-pressed="true" class="active">All</button>');
  expect(markup).toContain("Load more notifications");
});

it("renders a disabled mention editor with the supplied draft and input boundary", () => {
  const markup: string = renderToStaticMarkup(
    createElement(MentionInput, {
      entryId: "entry",
      value: "Draft <text>",
      mentions: [],
      onChange: (): void => {},
      onMentionsChange: (): void => {},
      label: "Edit comment",
      placeholder: "Comment",
      disabled: true,
    }),
  );
  expect(markup).toContain('disabled="" maxLength="2000"');
  expect(markup).toContain('aria-label="Edit comment"');
  expect(markup).toContain("Draft &lt;text&gt;");
  expect(markup).not.toContain('class="mention-options"');
});

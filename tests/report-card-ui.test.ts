import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createStaticHandler, createStaticRouter, StaticRouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { afterAuthorFailure, AuthorSheet } from "../app/components/admin/author-sheet";
import { ModerateSheet, moderationRetry } from "../app/components/admin/moderate-sheet";
import { ApiError } from "../app/components/api";
import { authorActions, ItemRow, ReportGroups, shownTranslation } from "../app/components/admin/report-groups";
import { ParticipationNotice, participationPlaceholder } from "../app/components/block-author";
import type { ReportGroup, ReportItem } from "../app/types";

// The real sheet renders into a portal, which a static render leaves out.
vi.mock("../app/components/ui/sheet", () => ({
  Sheet: ({ title, children, actions }: { title: string; children?: ReactNode; actions?: ReactNode }): ReactElement =>
    createElement("section", null, createElement("h2", null, title), children, actions),
}));

vi.mock("../app/components/ui/dialog", async (original) => ({
  ...(await original<typeof import("../app/components/ui/dialog")>()),
  DialogActions: ({ children }: { children?: ReactNode }): ReactElement => createElement("div", null, children),
}));

const NOW = 1_800_000_000_000;

async function markup(element: ReactElement): Promise<string> {
  const handler = createStaticHandler([{ path: "/admin", Component: () => element, loader: () => null }]);
  const context = await handler.query(new Request("https://stream.example.test/admin"));
  if (context instanceof Response) throw new Error("Expected admin route data.");
  return renderToStaticMarkup(
    createElement(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }),
  );
}

function item(overrides: Partial<ReportItem> = {}): ReportItem {
  return {
    targetKind: "entry",
    targetId: "50000000-0000-4000-8000-000000000001",
    entryId: "50000000-0000-4000-8000-000000000001",
    snapshot: "Ужасная тема",
    author: { id: "troll", name: "cris27403", avatar: null, avatarPreset: 3 },
    authorState: { handle: null, blocked: false, restricted: false, pageOwner: false, admin: false },
    translation: { text: "Awful topic", from: "ru" },
    status: "open",
    resolvedAt: null,
    reportCount: 1,
    openCount: 1,
    reasons: [{ reason: "harassment", count: 1 }],
    reports: [
      {
        id: "r1",
        reason: "harassment",
        details: "",
        status: "open",
        createdAt: NOW,
        reporter: { id: "owner", name: "Misha", avatar: null, avatarPreset: null },
      },
    ],
    ...overrides,
  };
}

const page: NonNullable<ReportGroup["streamer"]> = {
  id: "50000000-0000-4000-8000-0000000000aa",
  handle: "misha",
  name: "Misha MacLeod",
  logo: null,
  avatar: null,
  ownerAvatarPreset: null,
  status: "active",
  own: true,
};

describe("report card actions", (): void => {
  it("puts the author actions next to the item and names the author, never the page", async (): Promise<void> => {
    const html = await markup(
      createElement(ItemRow, {
        item: item(),
        handle: "misha",
        busy: false,
        onResolve: () => undefined,
        onAuthor: () => undefined,
      }),
    );
    // The translation shows first, with the source language and the control for the original.
    expect(html).toContain("Awful topic");
    expect(html).toContain("Translated from Russian");
    expect(html).toContain("Show original");
    expect(html).toContain("cris27403");
    expect(html).toContain('aria-label="Actions on this topic or poll"');
    expect(html).toContain('aria-label="Actions on the author cris27403"');
    expect(html).toContain('aria-label="Block on this page: cris27403"');
    expect(html).toContain('aria-label="Suspend account: cris27403"');
    expect(html).toContain("Remove content");
    // No page action sits in an item.
    expect(html).not.toContain("Suspend page");
    expect(html).not.toContain("Freeze page");
  });

  it("offers unblock and lift for a moderated author, no block for the page owner, and nothing for admins", (): void => {
    const state = { handle: "cris", blocked: true, restricted: true, pageOwner: false, admin: false };
    expect(authorActions(item({ authorState: state }))).toEqual(["unblock", "lift"]);
    expect(authorActions(item({ authorState: { ...state, blocked: false, pageOwner: true } }))).toEqual(["lift"]);
    expect(authorActions(item({ authorState: { ...state, admin: true } }))).toEqual([]);
    expect(authorActions(item({ author: null, authorState: null }))).toEqual([]);
  });

  it("shows the original text without a translation, and the badges of the author", async (): Promise<void> => {
    const html = await markup(
      createElement(ItemRow, {
        item: item({
          translation: null,
          status: "dismissed",
          resolvedAt: NOW,
          authorState: { handle: "cris", blocked: true, restricted: true, pageOwner: true, admin: true },
        }),
        handle: null,
        busy: false,
        onResolve: () => undefined,
        onAuthor: () => undefined,
      }),
    );
    expect(html).toContain("Ужасная тема");
    expect(html).not.toContain("Show original");
    expect(html).toContain('href="/@cris"');
    expect(html).toContain("Blocked on this page");
    expect(html).toContain("Account suspended");
    expect(html).toContain("Page owner");
    expect(html).toContain("Administrator");
    expect(html).toContain("Dismissed");
  });

  it("keeps the author actions on a resolved item, so an admin can lift them there", async (): Promise<void> => {
    const html = await markup(
      createElement(ItemRow, {
        item: item({
          status: "dismissed",
          resolvedAt: NOW,
          authorState: { handle: null, blocked: true, restricted: true, pageOwner: false, admin: false },
        }),
        handle: "misha",
        busy: false,
        onResolve: () => undefined,
        onAuthor: () => undefined,
      }),
    );
    expect(html).toContain('aria-label="Unblock: cris27403"');
    expect(html).toContain('aria-label="Lift suspension: cris27403"');
    expect(html).not.toContain("Remove content");
  });

  it("keeps the page actions in a separate zone that names the page", async (): Promise<void> => {
    const group: ReportGroup = {
      streamer: page,
      streamerId: page.id,
      reports: 2,
      items: 1,
      open: 2,
      last30Days: 2,
      newest: NOW,
      reasons: [{ reason: "harassment", count: 2 }],
    };
    const html = await markup(
      createElement(ReportGroups, { filter: "open", query: "", list: { groups: [group], next: null } }),
    );
    expect(html).toContain("Page: Misha MacLeod — actions on the whole page");
    expect(html).toContain("These actions change the whole page for everyone.");
    expect(html).toContain("Freeze page");
    expect(html).toContain("Suspend page");
    expect(html).toContain('aria-label="Suspend @misha"');
  });

  it("names the page in the page confirmation and asks the admin to confirm the own page", async (): Promise<void> => {
    const html = await markup(
      createElement(ModerateSheet, {
        page,
        action: "suspend",
        ownPage: true,
        onClose: () => undefined,
        onDone: () => Promise.resolve(),
      }),
    );
    expect(html).toContain("This changes the whole page Misha MacLeod (@misha) for everyone.");
    expect(html).toContain("I understand that Misha MacLeod is my own page.");
    const other = await markup(
      createElement(ModerateSheet, {
        page,
        action: "unsuspend",
        ownPage: true,
        onClose: () => undefined,
        onDone: () => Promise.resolve(),
      }),
    );
    expect(other).not.toContain("is my own page");
  });

  it("leaves the key step for the own-page check box when the server asks for it after a step-up", (): void => {
    expect(moderationRetry(new ApiError("Step-up", 403, "step_up_required"))).toBe("step-up");
    expect(moderationRetry(new ApiError("Confirm", 409, "own_page_confirmation"))).toBe("own-page");
    expect(moderationRetry(new ApiError("Changed", 409, "status_changed"))).toBe("none");
    expect(moderationRetry(new Error("network"))).toBe("none");
  });

  it("shows a loaded translation only for the snapshot it was loaded for, and trusts a null from the list", (): void => {
    const loaded = { key: `r1\n${item().snapshot}`, value: { text: "Old translation", from: "ru" as const } };
    expect(shownTranslation(item({ translation: undefined }), loaded)).toEqual(loaded.value);
    // The same item, edited and reported again: the old translation does not show.
    expect(shownTranslation(item({ translation: undefined, snapshot: "Edited text" }), loaded)).toBeNull();
    // The list says that the new snapshot needs no translation.
    expect(shownTranslation(item({ translation: null }), loaded)).toBeNull();
    expect(shownTranslation(item(), undefined)).toEqual({ text: "Awful topic", from: "ru" });
  });

  it("leaves the key prompt for the form when an author action fails after a step-up", (): void => {
    const call = { url: "/api/admin/users/troll/restriction", body: { action: "restrict" } };
    expect(afterAuthorFailure(new ApiError("Step-up", 403, "step_up_required"), call)).toEqual({
      pending: call,
      error: "",
    });
    const failed = afterAuthorFailure(new ApiError("Changed", 409, "status_changed"), call);
    expect(failed.pending).toBeNull();
    expect(failed.error).not.toBe("");
  });

  it("names the author and the page in the author confirmation", async (): Promise<void> => {
    const target = {
      person: { id: "troll", name: "cris27403", avatar: null, avatarPreset: null },
      page: { id: page.id, name: page.name },
    };
    const block = await markup(
      createElement(AuthorSheet, {
        action: "block",
        target,
        onClose: () => undefined,
        onDone: () => Promise.resolve(),
      }),
    );
    expect(block).toContain("Block cris27403 on Misha MacLeod?");
    expect(block).toContain("Only on Misha MacLeod");
    expect(block).toContain("Also hide their topics, polls, and comments on this page");
    const restrict = await markup(
      createElement(AuthorSheet, {
        action: "restrict",
        target,
        onClose: () => undefined,
        onDone: () => Promise.resolve(),
      }),
    );
    expect(restrict).toContain("Suspend the account of cris27403?");
    expect(restrict).toContain("On the whole site");
    expect(restrict).toContain("Their own page and their existing posts stay as they are.");
  });
});

describe("participation notice", (): void => {
  it("tells a blocked or restricted account that it can read but not post", (): void => {
    expect(renderToStaticMarkup(createElement(ParticipationNotice, { participation: "ok" }))).toBe("");
    expect(renderToStaticMarkup(createElement(ParticipationNotice, { participation: "blocked" }))).toContain(
      "You can read this page, but you can&#x27;t post, comment, or vote here.",
    );
    expect(participationPlaceholder("restricted")).toBe("Your account can't post right now.");
    expect(participationPlaceholder("blocked")).toBe("You can't post on this page.");
    expect(participationPlaceholder("ok")).toBeNull();
  });
});

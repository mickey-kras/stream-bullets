import { useRouteLoaderData } from "react-router";
import { getLocale, type Locale } from "../i18n";
import type { DisplayPrefs, Provider, StreamerStatus, Viewer } from "../types";

export type { Provider } from "../types";

// Shared root loader data.
export interface ShellData {
  viewer: Viewer | null;
  providers: Provider[];
  admin: boolean;
  // Owner's page; frozen/suspended status appears in the account menu.
  ownStreamer: {
    handle: string;
    name: string;
    status: StreamerStatus;
    statusReason: string | null;
    statusChangedAt: number | null;
  } | null;
  // An admin approved the viewer's host request and the viewer has no page yet: the account menu says so.
  hostApproved: boolean;
  // Locale priority: account, cookie, browser, English.
  locale: Locale;
  // Saved account preferences; otherwise browser cookie.
  prefs: DisplayPrefs;
  // APP_ORIGIN for absolute structured-data links.
  origin: string;
}

// Default to signed out if the root loader did not run, such as some 404s.
export function useShell(): ShellData {
  return (
    useRouteLoaderData<ShellData>("root") ?? {
      viewer: null,
      providers: [],
      admin: false,
      ownStreamer: null,
      hostApproved: false,
      locale: getLocale(),
      prefs: {},
      origin: "",
    }
  );
}

export function shellFromMatches(
  matches: readonly ({ id: string; loaderData?: unknown } | undefined)[],
): ShellData | null {
  const root = matches.find((match) => match?.id === "root");
  return (root?.loaderData as ShellData | undefined) ?? null;
}

// Account settings use ?dialog=profile; /settings redirects there.
export const paths = {
  home: "/",
  streamers: "/streamers",
  profile: "/streamers?dialog=profile",
  admin: "/admin",
  tools: "/tools",
  privacy: "/privacy",
  cookies: "/privacy#cookies",
  terms: "/terms",
  reporting: "/terms#reporting",
  // Official board with the suggestion dialog open.
  ideas: "/@streambullets?intent=suggest",
  ai: "/ai",
  // The chat commands of the character playground, for viewers.
  commands: "/commands",
  streamer: (handle: string): string => `/@${handle}`,
} as const;

/**
 * The sections of Streamer tools. A section is listed when its work has shipped. The first section has the studio
 * and the OBS links, which the old Overlay section had: an old address with `view=overlay` opens it.
 */
export const toolsViews = ["live", "channels", "review", "reports", "blocked"] as const;
export type ToolsView = (typeof toolsViews)[number];

export function toolsView(value: string | null | undefined): ToolsView {
  return toolsViews.find((view: ToolsView): boolean => view === value) ?? "live";
}

export function toolsPath(view: ToolsView): string {
  return `${paths.tools}?view=${view}`;
}

/** The print page of one stream report: the owner saves it as a PDF (docs/stream-reports.md#pdf). */
export function reportPrintPath(id: string): string {
  return `${paths.tools}/reports/${encodeURIComponent(id)}/print`;
}

/** The channel cards of Streamer tools, for links from the overlay studio. */
/** The admin review of the held posts of the official Ideas board. */
export const adminReviewPath = "/admin?view=review";
export const channelsSectionPath: string = `${toolsPath("channels")}#channels-title`;

// Validate ?next= as a same-origin path. Reject external URLs, backslashes, control characters, and absent values.
export function localPath(value: string | null | undefined): string | null {
  if (
    !value?.startsWith("/") ||
    value.startsWith("//") ||
    [...value].some(
      (char: string): boolean => char === "\\" || char.codePointAt(0)! < 32 || char.codePointAt(0) === 127,
    )
  )
    return null;
  const base = "https://local.invalid";
  const url = new URL(value, base);
  return url.origin === base ? `${url.pathname}${url.search}${url.hash}` : null;
}

// Replace only the complete /@from segment; /@abcd must not match abc. Return null for other pages.
export function renamedPath(pathname: string, from: string, to: string): string | null {
  const old = `/@${from}`;
  if (pathname !== old && !pathname.startsWith(`${old}/`)) return null;
  return `/@${to}${pathname.slice(old.length)}`;
}

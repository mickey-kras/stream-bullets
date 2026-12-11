// A readable form of a channel link from a streamer application: the platform, a handle or channel name without
// percent-encoding, and the full address for the link target and its tooltip.

export type ChannelPlatform = "youtube" | "twitch" | "kick" | "instagram" | "tiktok" | "other";

export interface ChannelLink {
  platform: ChannelPlatform;
  // The brand name of the platform, or the host name for another site.
  platformName: string;
  // The host name without "www." or "m.". Empty for a value that is not a URL.
  host: string;
  // The handle or channel name, for example "@name". For another site: the host and the decoded path.
  handle: string;
  // The decoded full address, for a tooltip.
  title: string;
  // The link target. Null for a value that is not an http or https URL.
  href: string | null;
}

const PLATFORMS: readonly (readonly [ChannelPlatform, string, readonly string[]])[] = [
  ["youtube", "YouTube", ["youtube.com", "youtu.be"]],
  ["twitch", "Twitch", ["twitch.tv"]],
  ["kick", "Kick", ["kick.com"]],
  ["instagram", "Instagram", ["instagram.com"]],
  ["tiktok", "TikTok", ["tiktok.com"]],
];

/** Decodes percent-encoding. A malformed sequence keeps the text as it is. */
export function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function platformOf(host: string): readonly [ChannelPlatform, string] {
  for (const [platform, name, hosts] of PLATFORMS)
    if (hosts.some((known: string) => host === known || host.endsWith(`.${known}`))) return [platform, name];
  return ["other", host];
}

function withAt(name: string): string {
  return name.startsWith("@") ? name : `@${name}`;
}

// The handle of a known platform from the decoded path segments, or null when the path names no channel.
function platformHandle(platform: ChannelPlatform, segments: readonly string[]): string | null {
  const [first, second] = segments;
  if (first === undefined) return null;
  switch (platform) {
    case "youtube":
      if (first.startsWith("@")) return first;
      if ((first === "channel" || first === "c" || first === "user") && second) return second;
      return null;
    case "tiktok":
    case "instagram":
      return first.startsWith("@") || platform === "instagram" ? withAt(first) : null;
    case "twitch":
    case "kick":
      return first;
    case "other":
      return null;
  }
}

// The handle when the path names no channel: the address without its scheme for another site, else the path.
function fallbackHandle(platform: ChannelPlatform, host: string, path: string, query: string): string {
  if (platform !== "other") return `${path}${query}` || host;
  if (path === "") return `${host}${query}`;
  return `${host}/${path}${query}`;
}

/** Formats a channel link for display. It never throws. */
export function formatChannelLink(link: string): ChannelLink {
  const raw: string = link.trim();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    const text: string = safeDecode(raw);
    return { platform: "other", platformName: "", host: "", handle: text, title: text, href: null };
  }
  const web: boolean = url.protocol === "https:" || url.protocol === "http:";
  const host: string = url.hostname.replace(/^(?:www|m)\./u, "");
  const [platform, platformName] = web ? platformOf(host) : (["other", host] as const);
  const segments: string[] = url.pathname
    .split("/")
    .filter((segment: string) => segment !== "")
    .map(safeDecode);
  const path: string = segments.join("/");
  const query: string = safeDecode(url.search);
  const title: string = safeDecode(url.href);
  const handle: string = platformHandle(platform, segments) ?? fallbackHandle(platform, host, path, query);
  return { platform, platformName, host, handle, title, href: web ? url.href : null };
}

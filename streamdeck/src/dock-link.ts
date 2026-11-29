/**
 * The dock link that the owner makes in Streamer tools: `https://<origin>/@<handle>/dock?key=<key>`. The plugin keeps
 * it in the global settings of Stream Deck and sends the key in the `X-SB-Dock-Key` header, never in a URL.
 */
export interface DockLink {
  origin: string;
  handle: string;
  key: string;
}

/** Local addresses for a development server, which may use plain HTTP. */
const LOCAL_HOSTS: ReadonlySet<string> = new Set<string>(["localhost", "127.0.0.1"]);

/** The parts of a dock link, or null for a text that is not one. Only HTTPS, or HTTP on a local address. */
export function parseDockLink(text: string): DockLink | null {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  const secure: boolean = url.protocol === "https:" || (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname));
  const handle: string | undefined = /^\/@([a-z0-9_]{3,30})\/dock\/?$/.exec(url.pathname)?.[1];
  const key: string | null = url.searchParams.get("key");
  if (!secure || handle === undefined || !key) return null;
  return { origin: url.origin, handle, key };
}

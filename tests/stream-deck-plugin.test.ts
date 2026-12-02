import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { sendDeckAction } from "../streamdeck/src/deck-client";
import { type DockLink, parseDockLink } from "../streamdeck/src/dock-link";

/** The Stream Deck plugin (issue #1037): the dock link it reads and the call of one key. */

const link: DockLink = { origin: "https://streambullets.com", handle: "key_page", key: "secret-key" };

describe("the dock link of the plugin", (): void => {
  it("reads the origin, the handle and the key of a dock link", (): void => {
    expect(parseDockLink(" https://streambullets.com/@key_page/dock?key=secret-key ")).toEqual(link);
    expect(parseDockLink("http://localhost:5173/@key_page/dock/?key=k")).toEqual({
      origin: "http://localhost:5173",
      handle: "key_page",
      key: "k",
    });
  });

  it("refuses a text that is not a dock link, and plain HTTP to a remote server", (): void => {
    for (const text of [
      "",
      "secret-key",
      "http://streambullets.com/@key_page/dock?key=k",
      "https://streambullets.com/@key_page/dock",
      "https://streambullets.com/@key_page/overlay?key=k",
      "https://streambullets.com/@Key-Page/dock?key=k",
      "ftp://localhost/@key_page/dock?key=k",
    ])
      expect(parseDockLink(text), text).toBeNull();
  });
});

describe("the call of a key", (): void => {
  const reply = (status: number, body: unknown): typeof fetch =>
    vi.fn<typeof fetch>((): Promise<Response> => Promise.resolve(Response.json(body, { status })));

  it("posts the action with the dock key in a header, never in the URL, and reads the state", async (): Promise<void> => {
    const fetcher = reply(200, { results: true, muted: null });
    expect(await sendDeckAction(link, { action: "offAir", layer: "topic" }, fetcher)).toEqual({
      ok: true,
      state: { results: true, muted: null },
    });
    const [url, init] = vi.mocked(fetcher).mock.calls[0];
    expect(url).toBe("https://streambullets.com/api/dock/key_page/deck");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("X-SB-Dock-Key")).toBe("secret-key");
    expect(init?.body).toBe('{"action":"offAir","layer":"topic"}');
  });

  it("tells an old dock link from a refusal of the action", async (): Promise<void> => {
    expect(await sendDeckAction(link, { action: "state" }, reply(403, { error: "x", code: "dock_key" }))).toEqual({
      ok: false,
      reason: "key",
    });
    expect(await sendDeckAction(link, { action: "nextTopic" }, reply(409, { code: "deck_no_topic" }))).toEqual({
      ok: false,
      reason: "refused",
      status: 409,
      code: "deck_no_topic",
    });
    expect(await sendDeckAction(link, { action: "mute" }, reply(503, null))).toEqual({
      ok: false,
      reason: "refused",
      status: 503,
      code: null,
    });
  });

  it("calls a failed request or an unknown answer a network failure", async (): Promise<void> => {
    const offline = vi.fn<typeof fetch>((): Promise<Response> => Promise.reject(new TypeError("fetch failed")));
    expect(await sendDeckAction(link, { action: "state" }, offline)).toEqual({ ok: false, reason: "network" });
    expect(await sendDeckAction(link, { action: "state" }, reply(200, { results: "yes" }))).toEqual({
      ok: false,
      reason: "network",
    });
  });
});

/**
 * The tags of an SVG file, in order. Each entry is the name, with "/" in front for an end tag and after for an
 * empty one.
 */
function svgTags(text: string): string[] {
  // One pass: a comment or a declaration is a token of its own and is skipped, so its text is never read as tags.
  const tags: string[] = [];
  const token: RegExp = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([A-Za-z][\w:.-]*)[^>]*?(\/?)>/g;
  for (const [, end, name, empty] of text.matchAll(token)) if (name !== undefined) tags.push(`${end}${name}${empty}`);
  return tags;
}

describe("the images of the plugin", (): void => {
  it("are well-formed SVG files with one root element, so Stream Deck can draw them", (): void => {
    const root = "streamdeck/com.streambullets.deck.sdPlugin/imgs";
    const files: string[] = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file: string): boolean =>
      file.endsWith(".svg"),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text: string = readFileSync(`${root}/${file}`, "utf8");
      const open: string[] = [];
      let roots = 0;
      for (const tag of svgTags(text)) {
        if (tag.endsWith("/")) {
          if (open.length === 0) roots += 1;
        } else if (tag.startsWith("/")) {
          expect(open.pop(), `${file}: ${tag}`).toBe(tag.slice(1));
        } else {
          if (open.length === 0) roots += 1;
          open.push(tag);
        }
      }
      expect(open, file).toEqual([]);
      expect(roots, file).toBe(1);
      expect(svgTags(text)[0], file).toBe("svg");
    }
  });
});

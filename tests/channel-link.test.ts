import { describe, expect, it } from "vitest";
import { formatChannelLink, safeDecode } from "../app/lib/channel-link";

describe("formatChannelLink", () => {
  it("decodes a Cyrillic YouTube handle and keeps the full address as the target", () => {
    const link = "https://www.youtube.com/@%D0%A1%D0%B2%D0%BE%D0%B9%D0%9A%D0%B0%D0%BD%D0%B0%D0%BB";
    const channel = formatChannelLink(link);
    expect(channel).toMatchObject({
      platform: "youtube",
      platformName: "YouTube",
      host: "youtube.com",
      handle: "@СвойКанал",
      title: "https://www.youtube.com/@СвойКанал",
      href: link,
    });
  });

  it("reads a raw Cyrillic path the same way as an encoded one", () => {
    expect(formatChannelLink("https://youtube.com/@СвойКанал").handle).toBe("@СвойКанал");
  });

  it.each([
    ["https://www.youtube.com/channel/UC123abc", "youtube", "UC123abc"],
    ["https://youtube.com/c/SomeName", "youtube", "SomeName"],
    ["https://m.youtube.com/user/legacy", "youtube", "legacy"],
    ["https://youtu.be/dQw4w9WgXcQ", "youtube", "dQw4w9WgXcQ"],
    ["https://www.twitch.tv/new_host", "twitch", "new_host"],
    ["https://kick.com/streamer", "kick", "streamer"],
    ["https://www.instagram.com/name/", "instagram", "@name"],
    ["https://www.tiktok.com/@dancer", "tiktok", "@dancer"],
  ])("extracts the channel of %s", (link: string, platform: string, handle: string) => {
    expect(formatChannelLink(link)).toMatchObject({ platform, handle });
  });

  it("ignores the query of a known channel address, but keeps it for a page that names no channel", () => {
    expect(formatChannelLink("https://www.twitch.tv/new_host?ref=home").handle).toBe("new_host");
    expect(formatChannelLink("https://www.youtube.com/watch?v=abc&t=10").handle).toBe("watch?v=abc&t=10");
    expect(formatChannelLink("https://www.tiktok.com/discover/streams").handle).toBe("discover/streams");
    expect(formatChannelLink("https://www.youtube.com/").handle).toBe("youtube.com");
  });

  it.each([
    ["https://www.youtube.com/?feature=share", "?feature=share"],
    ["https://www.twitch.tv/", "twitch.tv"],
    ["https://example.com", "example.com"],
    ["https://example.com/?ref=home", "example.com?ref=home"],
    ["https://example.com/live/now", "example.com/live/now"],
    ["ftp://files.example.com/pub?x=1", "files.example.com/pub?x=1"],
  ])("falls back to the address of %s when its path names no channel", (link: string, handle: string) => {
    expect(formatChannelLink(link).handle).toBe(handle);
  });

  it("shows another site as its host and decoded path, with the decoded query", () => {
    const channel = formatChannelLink("https://blog.example.com/%D0%BC%D0%BE%D0%B9/stream/?lang=%D1%80%D1%83");
    expect(channel).toMatchObject({
      platform: "other",
      platformName: "blog.example.com",
      host: "blog.example.com",
      handle: "blog.example.com/мой/stream?lang=ру",
    });
    expect(channel.href).toBe("https://blog.example.com/%D0%BC%D0%BE%D0%B9/stream/?lang=%D1%80%D1%83");
  });

  it("keeps a malformed percent sequence as it is, without an error", () => {
    const channel = formatChannelLink("https://www.youtube.com/@bad%E0%A4%A");
    expect(channel.handle).toBe("@bad%E0%A4%A");
    expect(channel.title).toBe("https://www.youtube.com/@bad%E0%A4%A");
  });

  it("does not match a host that only ends with the name of a platform", () => {
    expect(formatChannelLink("https://nottwitch.tv/x").platform).toBe("other");
    expect(formatChannelLink("https://clips.twitch.tv/x").platform).toBe("twitch");
  });

  it("gives no link target for text that is not a web address", () => {
    expect(formatChannelLink("not a url")).toEqual({
      platform: "other",
      platformName: "",
      host: "",
      handle: "not a url",
      title: "not a url",
      href: null,
    });
    expect(formatChannelLink("javascript:alert(1)").href).toBeNull();
    expect(formatChannelLink("  %D0%9C%D0%B8%D1%88%D0%B0  ").handle).toBe("Миша");
  });
});

describe("safeDecode", () => {
  it("decodes valid sequences and keeps invalid ones", () => {
    expect(safeDecode("%D0%9C")).toBe("М");
    expect(safeDecode("100%")).toBe("100%");
  });
});

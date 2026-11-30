import { describe, expect, it } from "vitest";
import { parseCommentMarkdown } from "../app/lib/comment-markdown";
import { markdownLinks, textLinks, youtubeEmbedUrl, youtubeVideo, youtubeVideos } from "../app/lib/youtube";

const id = "dQw4w9WgXcQ";

describe("YouTube links", (): void => {
  it("reads the video and its start from each YouTube address form", (): void => {
    for (const link of [
      `https://www.youtube.com/watch?v=${id}`,
      `https://youtube.com/watch?v=${id}&list=PL1`,
      `https://m.youtube.com/watch?v=${id}`,
      `https://music.youtube.com/watch?v=${id}`,
      `https://youtu.be/${id}`,
      `https://www.youtube.com/shorts/${id}`,
      `https://www.youtube.com/live/${id}`,
      `https://www.youtube.com/embed/${id}`,
      `http://www.youtube.com/watch?v=${id}`,
    ])
      expect(youtubeVideo(link), link).toEqual({ id, start: 0 });
    expect(youtubeVideo(`https://youtu.be/${id}?t=90`)).toEqual({ id, start: 90 });
    expect(youtubeVideo(`https://www.youtube.com/watch?v=${id}&t=1h2m3s`)).toEqual({ id, start: 3723 });
    expect(youtubeVideo(`https://www.youtube.com/watch?v=${id}&start=42`)).toEqual({ id, start: 42 });
    expect(youtubeVideo(`https://www.youtube.com/watch?v=${id}&t=soon`)).toEqual({ id, start: 0 });
  });

  it("ignores other addresses and malformed video ids", (): void => {
    for (const link of [
      `https://youtube.com.evil.test/watch?v=${id}`,
      `https://evil.test/watch?v=${id}`,
      "https://www.youtube.com/watch?v=short",
      `https://www.youtube.com/watch?v=${id}"onload=x`,
      "https://www.youtube.com/@channel",
      `javascript:alert(1)//youtu.be/${id}`,
      "not a url",
    ])
      expect(youtubeVideo(link), link).toBeNull();
  });

  it("keeps the first different videos up to the limit", (): void => {
    const links = ["a", "b", "c", "d"].map((letter: string) => `https://youtu.be/${letter.repeat(11)}`);
    expect(youtubeVideos([links[0], links[0], ...links]).map((video) => video.id)).toEqual([
      "a".repeat(11),
      "b".repeat(11),
      "c".repeat(11),
    ]);
  });

  it("plays the video in privacy-enhanced mode, from its start", (): void => {
    expect(youtubeEmbedUrl({ id, start: 0 })).toBe(`https://www.youtube-nocookie.com/embed/${id}`);
    expect(youtubeEmbedUrl({ id, start: 90 })).toBe(`https://www.youtube-nocookie.com/embed/${id}?start=90`);
  });

  it("finds addresses in plain text without the punctuation after them", (): void => {
    expect(textLinks(`Watch https://youtu.be/${id}. Or (https://www.youtube.com/watch?v=${id}), ok?`)).toEqual([
      `https://youtu.be/${id}`,
      `https://www.youtube.com/watch?v=${id}`,
    ]);
    expect(textLinks("No link here")).toEqual([]);
  });

  it("finds the links of a comment, also bare addresses, in quotes and lists", (): void => {
    const blocks = parseCommentMarkdown(
      `[clip](https://youtu.be/${id})\n\n> https://example.test/a\n\n- **https://example.test/b**\n\n\`https://example.test/code\``,
    );
    expect(markdownLinks(blocks)).toEqual([
      `https://youtu.be/${id}`,
      "https://example.test/a",
      "https://example.test/b",
    ]);
  });
});

import type { MarkdownBlock, MarkdownInline } from "./comment-markdown";

/** A YouTube video that a link names, and the second it starts at. */
export interface YoutubeVideo {
  id: string;
  start: number;
}

/** The most players under one comment or topic. */
export const MAX_YOUTUBE_EMBEDS = 3;

const VIDEO_ID = /^[\w-]{11}$/;
const YOUTUBE_HOSTS: ReadonlySet<string> = new Set<string>(["youtube.com", "m.youtube.com", "music.youtube.com"]);
const VIDEO_PATH = /^\/(?:shorts|live|embed)\/([\w-]{11})\/?$/;
// `t` and `start` take seconds ("90", "90s") or the YouTube form "1h2m3s".
const TIME = /^(?:(\d{1,2})h)?(?:(\d{1,4})m)?(?:(\d{1,6})s?)?$/;
// An address in plain text ends at white space or at a character that cannot be part of it.
const TEXT_LINK = /https?:\/\/[^\s<>"'`]+/g;
// Punctuation right after an address usually belongs to the sentence.
const TRAILING_PUNCTUATION: ReadonlySet<string> = new Set<string>([".", ",", ";", ":", "!", "?", ")", "]"]);

function startSeconds(value: string | null): number {
  const match: RegExpExecArray | null = value ? TIME.exec(value) : null;
  if (!match) return 0;
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
}

/** The video of a YouTube watch, short, live, embed or youtu.be address; null for any other address. */
export function youtubeVideo(href: string): YoutubeVideo | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host: string = url.hostname.toLowerCase().replace(/^www\./, "");
  let id: string | null = null;
  if (host === "youtu.be") id = url.pathname.slice(1).replace(/\/$/, "");
  else if (YOUTUBE_HOSTS.has(host))
    id = url.pathname === "/watch" ? url.searchParams.get("v") : (VIDEO_PATH.exec(url.pathname)?.[1] ?? null);
  if (!id || !VIDEO_ID.test(id)) return null;
  return { id, start: startSeconds(url.searchParams.get("t") ?? url.searchParams.get("start")) };
}

/** The first different videos among `links`, in their order. */
export function youtubeVideos(links: readonly string[], limit: number = MAX_YOUTUBE_EMBEDS): YoutubeVideo[] {
  const videos: YoutubeVideo[] = [];
  for (const link of links) {
    const video: YoutubeVideo | null = youtubeVideo(link);
    if (video && !videos.some((seen: YoutubeVideo): boolean => seen.id === video.id)) videos.push(video);
    if (videos.length === limit) break;
  }
  return videos;
}

/** The privacy-enhanced player address of a video. */
export function youtubeEmbedUrl(video: YoutubeVideo): string {
  const start: string = video.start > 0 ? `?start=${video.start}` : "";
  return `https://www.youtube-nocookie.com/embed/${video.id}${start}`;
}

/** The address without the sentence punctuation right after it. */
function withoutTrailingPunctuation(link: string): string {
  let end: number = link.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(link[end - 1])) end -= 1;
  return link.slice(0, end);
}

/** The addresses in plain text, such as the description of a topic. */
export function textLinks(text: string): string[] {
  return (text.match(TEXT_LINK) ?? []).map(withoutTrailingPunctuation);
}

function inlineLinks(nodes: readonly MarkdownInline[]): string[] {
  return nodes.flatMap((node: MarkdownInline): string[] => {
    if (node.kind === "link") return [node.href];
    return "children" in node ? inlineLinks(node.children) : [];
  });
}

/** The link targets of a parsed comment, in their order. */
export function markdownLinks(blocks: readonly MarkdownBlock[]): string[] {
  return blocks.flatMap((block: MarkdownBlock): string[] => {
    if (block.kind === "paragraph" || block.kind === "inline") return inlineLinks(block.children);
    if (block.kind === "quote") return markdownLinks(block.children);
    if (block.kind === "list") return block.items.flatMap((item: MarkdownBlock[]): string[] => markdownLinks(item));
    return [];
  });
}

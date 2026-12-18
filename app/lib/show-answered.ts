import { useSyncExternalStore } from "react";
import type { OverlayComment, OverlayData } from "../types";

type Topic = OverlayData["topics"][number];

/** Where this browser keeps "Show answered" of the topic layer. */
const KEY = "sb.studio.showAnswered";
// The setting for when storage is blocked, and for each control of the page at once.
let inMemory: boolean | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

function stored(): boolean {
  if (inMemory !== null) return inMemory;
  try {
    return globalThis.localStorage?.getItem(KEY) === "1";
  } catch {
    // Storage is blocked: answered topics and comments stay hidden.
    return false;
  }
}

export function setShowAnswered(show: boolean): void {
  inMemory = show;
  try {
    globalThis.localStorage?.setItem(KEY, show ? "1" : "0");
  } catch {
    // Storage is blocked: the setting holds until the page closes.
  }
  for (const listener of listeners) listener();
}

/** "Show answered", kept in this browser. Off on the server and at the start, then as stored. */
export function useShowAnswered(): boolean {
  return useSyncExternalStore(subscribe, stored, (): boolean => false);
}

/** A topic with comments that all have an answer. A topic without comments has nothing answered. */
export function topicAnswered(topic: Topic): boolean {
  const onStream = topic.onStream;
  return onStream !== undefined && onStream.total > 0 && onStream.answered === onStream.total;
}

/** The topics to pick from: without the answered ones, unless `show`. The topic `keep` always stays. */
export function pickableTopics(topics: readonly Topic[], show: boolean, keep: string | null): Topic[] {
  return show ? [...topics] : topics.filter((topic: Topic): boolean => topic.id === keep || !topicAnswered(topic));
}

/** The comments to step through: without the answered ones, unless `show`. The comment `keep` always stays. */
export function steppableComments(
  comments: readonly OverlayComment[],
  show: boolean,
  keep: string | null,
): OverlayComment[] {
  if (show) return [...comments];
  return comments.filter((comment: OverlayComment): boolean => comment.id === keep || comment.answered !== true);
}

/** How many comments the steps go through, as `steppableComments` keeps them, also past the listed ones. */
export function steppableTotal(
  comments: Readonly<{ items: readonly OverlayComment[]; total: number; answered: number }>,
  show: boolean,
  keep: string | null,
): number {
  if (show) return comments.total;
  const kept: boolean = comments.items.some(
    (comment: OverlayComment): boolean => comment.id === keep && comment.answered === true,
  );
  return comments.total - comments.answered + (kept ? 1 : 0);
}

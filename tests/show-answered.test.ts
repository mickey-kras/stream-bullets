import { describe, expect, it } from "vitest";
import { allAnswered, nextStep, pickableTopics, previousStep, topicAnswered } from "../app/lib/show-answered";
import type { OverlayComment, OverlayData } from "../app/types";

type Topic = OverlayData["topics"][number];

function topic(id: string, counts?: { answered: number; total: number }): Topic {
  return {
    id,
    title: id,
    category: "general",
    author: "fan",
    avatar: null,
    avatarPreset: null,
    likes: 0,
    ...(counts ? { onStream: { live: false, ranges: [], ...counts } } : {}),
  };
}

function comment(id: string, answered: boolean): OverlayComment {
  return { id, createdAt: 1, author: "fan", avatar: null, avatarPreset: null, text: id, mentions: [], likes: 0, answered };
}

describe("show answered", (): void => {
  const topics: Topic[] = [
    topic("new"),
    topic("partly", { answered: 1, total: 2 }),
    topic("done", { answered: 2, total: 2 }),
    topic("talked", { answered: 0, total: 0 }),
  ];
  const ids = (list: readonly { id: string }[]): string[] => list.map((item): string => item.id);

  it("takes a topic as answered only when each of its comments has an answer", (): void => {
    expect(topics.map(topicAnswered)).toEqual([false, false, true, false]);
  });

  it("hides answered topics, except the topic on the card, unless shown", (): void => {
    expect(ids(pickableTopics(topics, false, null))).toEqual(["new", "partly", "talked"]);
    expect(ids(pickableTopics(topics, false, "done"))).toEqual(["new", "partly", "done", "talked"]);
    expect(ids(pickableTopics(topics, true, null))).toEqual(["new", "partly", "done", "talked"]);
  });

  it("steps over comments with an answer, unless shown", (): void => {
    const items: OverlayComment[] = [comment("a", true), comment("b", false), comment("c", true), comment("d", false)];
    // From the topic (-1) to the first comment without an answer, and on.
    expect(nextStep(items, -1, false)).toBe(1);
    expect(nextStep(items, 1, false)).toBe(3);
    expect(nextStep(items, 3, false)).toBeNull();
    // Back to the previous comment without an answer, else to the topic.
    expect(previousStep(items, 3, false)).toBe(1);
    expect(previousStep(items, 1, false)).toBe(-1);
    // From an answered comment on the card, both ways.
    expect(nextStep(items, 2, false)).toBe(3);
    expect(previousStep(items, 2, false)).toBe(1);
    // With "Show answered", each comment.
    expect(nextStep(items, -1, true)).toBe(0);
    expect(previousStep(items, 2, true)).toBe(1);
    expect(previousStep(items, 0, true)).toBe(-1);
    expect(nextStep(items, 3, true)).toBeNull();
  });

  it("says when each comment has an answer", (): void => {
    expect(allAnswered({ total: 3, answered: 3 }, false)).toBe(true);
    expect(allAnswered({ total: 3, answered: 3 }, true)).toBe(false);
    expect(allAnswered({ total: 3, answered: 2 }, false)).toBe(false);
    expect(allAnswered({ total: 0, answered: 0 }, false)).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { pickableTopics, steppableComments, steppableTotal, topicAnswered } from "../app/lib/show-answered";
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

  it("steps through comments without an answer and the comment on the card, and counts them", (): void => {
    const items: OverlayComment[] = [comment("a", true), comment("b", false), comment("c", true)];
    expect(ids(steppableComments(items, false, null))).toEqual(["b"]);
    expect(ids(steppableComments(items, false, "c"))).toEqual(["b", "c"]);
    expect(ids(steppableComments(items, true, null))).toEqual(["a", "b", "c"]);
    const comments = { items, total: 70, answered: 30 };
    expect(steppableTotal(comments, false, null)).toBe(40);
    expect(steppableTotal(comments, false, "c")).toBe(41);
    expect(steppableTotal(comments, false, "b")).toBe(40);
    expect(steppableTotal(comments, true, null)).toBe(70);
  });
});

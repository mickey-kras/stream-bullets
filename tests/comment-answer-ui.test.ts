import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CommentAnswerLine, lengthText, parseClock } from "../app/components/comment-answer";
import type { AnswerRange, CommentAnswer } from "../app/types";

// The answer card of a comment: the time on stream as hours, minutes and seconds, and the controls of the owner.

const T0 = Date.UTC(2026, 11, 11, 18, 0, 0);

function range(id: string, start: number, end: number | null): AnswerRange {
  return {
    id,
    startedAt: T0 + start * 1000,
    endedAt: end === null ? null : T0 + end * 1000,
    source: "auto",
    stream: { title: "Friday's talk", startedAt: T0 },
    links: [
      {
        platform: "youtube",
        url: `https://www.youtube.com/watch?v=abc&t=${start}s`,
        offsetSeconds: start,
        endOffsetSeconds: end,
      },
      { platform: "twitch", url: "https://www.twitch.tv/videos/1", offsetSeconds: start, endOffsetSeconds: end },
    ],
  };
}

const answer = (...ranges: AnswerRange[]): CommentAnswer => ({
  replying: ranges.some((item: AnswerRange): boolean => item.endedAt === null),
  ranges,
});

const html = (initial: CommentAnswer | undefined, owner: boolean): string =>
  renderToStaticMarkup(createElement(CommentAnswerLine, { commentId: "c1", initial, owner }));

describe("a typed time code", (): void => {
  it("takes h:mm:ss, m:ss and seconds alone", (): void => {
    expect(parseClock("1:24:19")).toBe(5059);
    expect(parseClock(" 24:19 ")).toBe(1459);
    expect(parseClock("90")).toBe(90);
    expect(parseClock("0:00:00")).toBe(0);
  });

  it("refuses other text, a minute or second past 59, and a time past 48 hours", (): void => {
    expect(parseClock("")).toBeNull();
    expect(parseClock("1:2:3:4")).toBeNull();
    expect(parseClock("-5")).toBeNull();
    expect(parseClock("1:24:60")).toBeNull();
    expect(parseClock("1:60:00")).toBeNull();
    expect(parseClock("1.5")).toBeNull();
    expect(parseClock("48:00:00")).toBe(172_800);
    expect(parseClock("48:00:01")).toBeNull();
  });
});

describe("the length of a range", (): void => {
  it("says seconds, minutes with seconds, or hours with minutes", (): void => {
    expect(lengthText(45)).toBe("45 s");
    expect(lengthText(68)).toBe("1 min 8 s");
    expect(lengthText(3720)).toBe("1 h 2 min");
  });
});

describe("the answer rows of a comment", (): void => {
  const date: string = new Date(T0).toLocaleDateString("en-US", { dateStyle: "medium" });

  it("shows a reader the stream, the time range with its length, and a button for each platform", (): void => {
    const out: string = html(answer(range("r1", 5059, 5127)), false);
    expect(out).toContain('<section class="answer-row" aria-label="Answered on stream">');
    // One line: the stream, its date, the time range, and its length.
    expect(out).toContain(
      `<span class="answer-row-meta"><span class="answer-row-stream">Friday&#x27;s talk</span><span>${date}</span><span class="answer-row-time" data-answer-range="true">1:24:19–1:25:27</span><span>1 min 8 s</span></span>`,
    );
    expect(out).toContain('aria-label="Watch on YouTube from 1:24:19" data-answer-watch="youtube"');
    expect(out).toContain('aria-label="Watch on Twitch from 1:24:19" data-answer-watch="twitch"');
    expect(out).not.toContain("Answer actions");
    expect(out).not.toContain("Start replying");
    expect(html(undefined, false)).toBe('<div class="comment-answer"></div>');
  });

  it("gives the owner a menu for an answered range, and the buttons to end a reply in progress", (): void => {
    const done: string = html(answer(range("r1", 5059, 5127)), true);
    expect(done).toContain('aria-label="Answer actions"');
    expect(done).toContain('aria-haspopup="menu"');
    expect(done).not.toContain("End replying");

    const open: string = html(answer(range("r1", 5059, null)), true);
    expect(open).toContain('aria-label="Replying now" data-replying="true"');
    expect(open).toContain("from 1:24:19");
    expect(open).toContain("End replying");
    expect(open).toContain("Cancel replying");
    expect(open).not.toContain('aria-label="Answer actions"');

    expect(html(undefined, true)).toContain("Start replying</button>");
  });
});

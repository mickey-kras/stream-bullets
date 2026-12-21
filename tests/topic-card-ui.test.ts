import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { TopicOnStreamLine } from "../app/components/comment-answer";
import { OverlayStage, cardSlide, type CardStep, type OverlayScene } from "../app/components/overlay/overlay-stage";
import type { ControlAction } from "../app/components/overlay/use-overlay-state";
import { LiveTopicCard, elapsed, replyState } from "../app/components/tools/live-topic-card";
import { LiveTopics } from "../app/components/tools/live-topics";
import { DEFAULT_LOCALE, loadCatalog, setLocaleSource, type Locale } from "../app/i18n";
import {
  DEFAULT_LAYERS,
  emptyCells,
  mergeLayers,
  placedContent,
  type ContentSource,
  type OverlayLayers,
  type TopicItem,
} from "../app/lib/overlay-layers";
import type { AnswerRange, OverlayComment, OverlayData, OverlayState, TopicOnStream } from "../app/types";

// The topic card with a comment: on the overlay, in the controls of the owner, and the line of a topic that was
// on stream.

const T0 = Date.UTC(2026, 11, 4, 18, 0, 0);

function comment(n: number, more: Partial<OverlayComment> = {}): OverlayComment {
  return {
    id: `c${n}`,
    createdAt: T0 + n * 1000,
    author: `Viewer ${n}`,
    avatar: null,
    avatarPreset: null,
    text: `Question ${n}`,
    mentions: [],
    likes: n,
    ...more,
  };
}

function range(id: string, startedAt: number, endedAt: number | null, more: Partial<AnswerRange> = {}): AnswerRange {
  const offset: number = Math.floor((startedAt - T0) / 1000);
  return {
    id,
    startedAt,
    endedAt,
    source: "auto",
    stream: { title: "Friday stream", startedAt: T0 },
    links: [
      {
        platform: "youtube",
        url: `https://www.youtube.com/watch?v=abc&t=${offset}s`,
        offsetSeconds: offset,
        endOffsetSeconds: endedAt === null ? null : Math.floor((endedAt - T0) / 1000),
      },
      { platform: "twitch", url: "https://www.twitch.tv/host", offsetSeconds: offset, endOffsetSeconds: null },
    ],
    ...more,
  };
}

const topic: OverlayData["topics"][number] = {
  id: "t1",
  title: "Friday's stream",
  category: "",
  author: "Misha",
  avatar: null,
  avatarPreset: null,
  likes: 8,
};

const data: OverlayData = { polls: [], topics: [topic], cards: [], next: null, support: null, topicComment: null };

function sceneOf(more: Partial<OverlayData> = {}): OverlayScene {
  return {
    name: "Host",
    handle: "host",
    host: "stream.example.test",
    origin: "https://stream.example.test",
    overlay: { showResults: false, message: "", messageStyle: "info", messageUntil: 0 },
    polls: [],
    data: { ...data, ...more },
    now: T0 + 50 * 60_000,
  };
}

afterEach((): void => {
  setLocaleSource((): Locale => DEFAULT_LOCALE);
});

describe("the comment on the topic card of the overlay", (): void => {
  const stage = (source: ContentSource, topicComment: OverlayComment | null, qr: boolean = false): string =>
    renderToStaticMarkup(createElement(OverlayStage, { scene: sceneOf({ topicComment }), source, qr }));

  it("gives the comment and its text to the source of the topic layer", (): void => {
    const layers = (item: Partial<TopicItem>): OverlayLayers =>
      mergeLayers(DEFAULT_LAYERS, {
        items: { topic: { ref: "t1", ...item } },
        cells: { horizontal: { topic: { c: 0, r: 0, w: 8, h: 4 } } },
      });
    expect(placedContent(layers({})).map((placed) => placed.source)).toEqual([{ type: "topic", ref: "t1" }]);
    expect(placedContent(layers({ comment: "c1" }))[0].source).toEqual({
      type: "topic",
      ref: "t1",
      comment: { id: "c1", text: "original" },
    });
    expect(placedContent(layers({ comment: "c1", commentText: "translated" }))[0].source.comment).toEqual({
      id: "c1",
      text: "translated",
    });
    // The comment is of the topic layer only.
    const poll: OverlayLayers = {
      ...layers({ comment: "c1" }),
      cells: { horizontal: { ...emptyCells(), poll: { c: 0, r: 0, w: 8, h: 4 } }, vertical: emptyCells() },
    };
    expect(placedContent(poll).map((placed) => placed.source)).toEqual([{ type: "auto", ref: null }]);
  });

  it("shows the topic without a comment", (): void => {
    const html: string = stage({ type: "topic", ref: "t1" }, null);
    expect(html).toContain("<h1>Friday&#x27;s stream</h1>");
    expect(html).toContain("Topic spotlight");
    expect(html).not.toContain("data-overlay-comment");
  });

  it("shows the comment in place of the topic, with the title of the topic as the small line", (): void => {
    const html: string = stage({ type: "topic", ref: "t1", comment: { id: "c3", text: "original" } }, comment(3));
    expect(html).toContain('class="ov-card ov-comment" data-overlay-source="topic" data-overlay-comment="c3"');
    expect(html).toContain("Friday&#x27;s stream</span>");
    expect(html).toContain('<div class="comment-text ov-comment-text" data-comment-text="original"><p>Question 3</p>');
    expect(html).toContain("<strong>Viewer 3</strong>");
    // The comment is not a title: the card has no heading.
    expect(html).not.toContain("<h1");
    expect(html).not.toContain("Topic spotlight");
  });

  it("shows a comment of the loaded list at once, before the page loads it as the card comment", (): void => {
    const source: ContentSource = { type: "topic", ref: "t1", comment: { id: "c4", text: "original" } };
    const scene: OverlayScene = sceneOf({ topicComment: comment(3), topicCards: [comment(3), comment(4)] });
    const html: string = renderToStaticMarkup(createElement(OverlayStage, { scene, source, qr: false }));
    expect(html).toContain('data-overlay-comment="c4"');
    expect(html).toContain("<p>Question 4</p>");
  });

  it("shows the translation only when the owner selected it and the page has one", (): void => {
    const translated: OverlayComment = comment(3, { translation: { text: "Вопрос 3", mentions: [], from: "en" } });
    const as = (text: "original" | "translated", shown: OverlayComment): string =>
      stage({ type: "topic", ref: "t1", comment: { id: "c3", text } }, shown);
    expect(as("translated", translated)).toContain('data-comment-text="translated"><p>Вопрос 3</p>');
    expect(as("original", translated)).toContain('data-comment-text="original"><p>Question 3</p>');
    // No translation is ready, or the comment needs none: the original shows.
    expect(as("translated", comment(3))).toContain('data-comment-text="original"><p>Question 3</p>');
    expect(as("translated", comment(3, { translation: null }))).toContain('data-comment-text="original"');
  });

  it("shows the topic while the data of the page has another comment, or none", (): void => {
    const source: ContentSource = { type: "topic", ref: "t1", comment: { id: "c3", text: "original" } };
    expect(stage(source, comment(2))).toContain("<h1>Friday&#x27;s stream</h1>");
    expect(stage(source, null)).toContain("<h1>Friday&#x27;s stream</h1>");
    // A comment in the data that the layers do not ask for does not show.
    expect(stage({ type: "topic", ref: "t1" }, comment(3))).not.toContain("data-overlay-comment");
    // A topic that is gone shows nothing.
    expect(stage({ type: "topic", ref: "gone", comment: { id: "c3", text: "original" } }, comment(3))).not.toContain(
      "ov-card",
    );
  });

  it("slides a new card in from the side of the step: next for a later comment, previous for an earlier one", (): void => {
    const topic: CardStep = { topic: "t1", id: "t1", createdAt: 0 };
    const first: CardStep = { topic: "t1", id: "c1", createdAt: 1000 };
    const second: CardStep = { topic: "t1", id: "c2", createdAt: 2000 };
    expect(cardSlide(topic, first)).toBe("next");
    expect(cardSlide(first, second)).toBe("next");
    expect(cardSlide(second, first)).toBe("previous");
    expect(cardSlide(second, topic)).toBe("previous");
    // Comments of one time go in the order of their ids, as in the list of the owner.
    expect(cardSlide(first, { ...first, id: "c9" })).toBe("next");
    expect(cardSlide({ ...first, id: "c9" }, first)).toBe("previous");
    // A different topic is a step on.
    expect(cardSlide(second, { topic: "t2", id: "t2", createdAt: 0 })).toBe("next");
    // A card that comes on stream did no step, so it does not slide.
    const html: string = stage({ type: "topic", ref: "t1", comment: { id: "c3", text: "original" } }, comment(3));
    expect(html).not.toContain("data-slide");
    expect(stage({ type: "topic", ref: "t1" }, null)).not.toContain("data-slide");
  });

  it("keeps the QR code of the topic beside the comment", (): void => {
    const html: string = stage({ type: "topic", ref: "t1", comment: { id: "c3", text: "original" } }, comment(3), true);
    expect(html).toContain("ov-qr-row");
  });
});

describe("the controls of the topic card in Live Studio", (): void => {
  const run = (_action: ControlAction): void => undefined;
  const items: OverlayComment[] = [1, 2, 3].map((n: number): OverlayComment => comment(n));
  const item = (more: Partial<TopicItem> = {}): TopicItem => ({ ...DEFAULT_LAYERS.items.topic, ref: "t1", ...more });
  const open: AnswerRange = range("r1", T0 + 2_835_000, null);
  const done: AnswerRange = range("r1", T0 + 2_855_000, T0 + 3_058_000);
  const card = (
    shown: TopicItem,
    reply: AnswerRange | null,
    list: OverlayComment[] = items,
    total: number = 42,
    busy: boolean = false,
  ): string =>
    renderToStaticMarkup(
      createElement(LiveTopicCard, {
        item: shown,
        comments: { items: list, total, answered: 0, reply },
        now: T0 + 2_835_000 + 203_000,
        busy,
        run,
      }),
    );

  it("tells the time of a reply as minutes and seconds, and with the hours from one hour", (): void => {
    expect(elapsed(0)).toBe("0:00");
    expect(elapsed(203_000)).toBe("3:23");
    expect(elapsed(59 * 60_000 + 59_999)).toBe("59:59");
    expect(elapsed(3_600_000)).toBe("1:00:00");
    expect(elapsed(-5)).toBe("0:00");
  });

  it("reads the state of the reply from the card and its newest range", (): void => {
    expect(replyState({ replying: true }, open)).toBe("replying");
    expect(replyState({ replying: true }, null)).toBe("notLive");
    // A range of an earlier stream that ended: no stream is live now.
    expect(replyState({ replying: true }, done)).toBe("notLive");
    expect(replyState({ replying: false }, done)).toBe("answered");
    expect(replyState({ replying: false }, null)).toBe("stopped");
  });

  it("shows the reply in progress with its time, and 'Stop replying'", (): void => {
    const html: string = card(item({ comment: "c3" }), open);
    expect(html).toContain('<section class="tl-now" aria-label="Topic card on stream" data-live-card="replying"');
    expect(html).toContain('<span class="tl-state" data-on-air="true">On air</span>');
    expect(html).toContain('<strong data-card-title="true">Comment 3 of 42</strong>');
    expect(html).toContain("Replying · 3:23");
    expect(html).toContain(">Stop replying</button>");
    expect(html).toContain('data-card-comment="c3"');
    expect(html).toContain("From Viewer 3");
    expect(html).toContain("<p>Question 3</p>");
    expect(html).toContain("The time starts by itself");
  });

  it("shows the time range after 'Stop replying', and 'Start replying again'", (): void => {
    const html: string = card(item({ comment: "c3", replying: false }), done);
    expect(html).toContain('data-live-card="answered"');
    expect(html).toContain("Answered · 0:47:35–0:50:58");
    expect(html).toContain(">Start replying again</button>");
    // A range without a link has no time codes.
    const bare: string = card(item({ comment: "c3", replying: false }), { ...done, links: [] });
    expect(bare).toContain('data-card-reply="answered"');
    expect(bare).toContain("Answered</span>");
    // No range at all: the stream was not live when the owner stopped.
    const never: string = card(item({ comment: "c3", replying: false }), null);
    expect(never).toContain('data-live-card="stopped"');
    expect(never).toContain(">Start replying</button>");
    expect(never).not.toContain("data-card-reply=");
  });

  it("says that no time is recorded while the stream is not live", (): void => {
    const html: string = card(item({ comment: "c3" }), null);
    expect(html).toContain('data-live-card="notLive"');
    expect(html).toContain('<span class="tl-state">Not live</span>');
    expect(html).toContain("The stream is not live: the card shows on the overlay, and no time is recorded.");
    expect(html).not.toContain("data-card-reply-switch");
  });

  it("steps from the topic through the comments, the oldest first", (): void => {
    const step = (html: string, name: string): boolean =>
      new RegExp(`<button type="button" class="small-button" disabled="" data-card-step="${name}"`).test(html);
    // The card shows the topic: only "Next comment" works.
    const onTopic: string = card(item(), open);
    expect(onTopic).toContain('<strong data-card-title="true">Topic</strong>');
    expect(onTopic).not.toContain("data-card-comment");
    expect([step(onTopic, "previous"), step(onTopic, "next"), step(onTopic, "topic")]).toEqual([true, false, true]);
    const first: string = card(item({ comment: "c1" }), open);
    expect([step(first, "previous"), step(first, "next"), step(first, "topic")]).toEqual([true, false, false]);
    const last: string = card(item({ comment: "c3" }), open);
    expect([step(last, "previous"), step(last, "next"), step(last, "topic")]).toEqual([false, true, false]);
    // While a change saves, no control works.
    expect(card(item({ comment: "c2" }), open, items, 42, true).match(/disabled=""/g)).toHaveLength(6);
  });

  it("skips the comments with an answer, and says when all of them have one", (): void => {
    const step = (html: string, name: string): boolean =>
      new RegExp(`<button type="button" class="small-button" disabled="" data-card-step="${name}"`).test(html);
    const marked: OverlayComment[] = [comment(1, { answered: true }), comment(2), comment(3, { answered: true })];
    const list = (shown: TopicItem, all: OverlayComment[] = marked, answered: number = 2): string =>
      renderToStaticMarkup(
        createElement(LiveTopicCard, {
          item: shown,
          comments: { items: all, total: all.length, answered, reply: open },
          now: T0,
          busy: false,
          run,
        }),
      );
    // From the topic, "Next comment" goes to the second comment; from there no step is left.
    expect([step(list(item()), "previous"), step(list(item()), "next")]).toEqual([true, false]);
    const second: string = list(item({ comment: "c2" }));
    expect(second).toContain('<strong data-card-title="true">Comment 2 of 3</strong>');
    expect([step(second, "previous"), step(second, "next")]).toEqual([true, true]);
    expect(second).not.toContain("data-card-all-answered");
    const all: OverlayComment[] = [comment(1, { answered: true }), comment(2, { answered: true })];
    const done: string = list(item(), all, 2);
    expect(done).toContain("All comments of this topic are answered.");
    expect(step(done, "next")).toBe(true);
  });

  it("marks the text of the comment on stream, and has no steps for a topic without comments", (): void => {
    const original: string = card(item({ comment: "c1" }), open);
    expect(original).toContain('aria-pressed="true" data-card-text="original">Original</button>');
    expect(original).toContain('aria-pressed="false" data-card-text="translated">Translated</button>');
    const translated: string = card(item({ comment: "c1", commentText: "translated", commentLocale: "ru" }), open);
    expect(translated).toContain('aria-pressed="true" data-card-text="translated"');
    const none: string = card(item(), open, [], 0);
    expect(none).toContain("This topic has no comments.");
    expect(none).not.toContain("data-card-step");
    expect(none).not.toContain("data-card-text");
  });

  it("names a comment that is not among the listed ones", (): void => {
    const html: string = card(item({ comment: "c77" }), open);
    expect(html).toContain('<strong data-card-title="true">A comment</strong>');
    expect(html).not.toContain("data-card-comment");
    expect(html).toContain('disabled="" data-card-step="previous"');
  });

  it("shows the comment in the language of the owner, with the control for the original", (): void => {
    const list: OverlayComment[] = [comment(1, { translation: { text: "Вопрос 1", mentions: [], from: "en" } })];
    const html: string = card(item({ comment: "c1" }), open, list, 1);
    expect(html).toContain("<p>Вопрос 1</p>");
    expect(html).toContain("Show original");
    expect(html).toContain("Comment 1 of 1");
  });

  it("shows in the topics part only for a topic on stream, for a page with the comments of the owner", (): void => {
    const onGrid: OverlayLayers = mergeLayers(DEFAULT_LAYERS, {
      items: { topic: { ref: "t1", comment: "c2" } },
      cells: { horizontal: { topic: { c: 0, r: 0, w: 8, h: 4 } } },
    });
    const state = (layers: OverlayLayers): OverlayState => ({
      showResults: false,
      message: "",
      messageStyle: "info",
      messageHideAfter: 0,
      messageUntil: 0,
      layers,
      chatTestUntil: 0,
      revision: 1,
    });
    const part = (layers: OverlayLayers, more: Partial<OverlayData>): string =>
      renderToStaticMarkup(createElement(LiveTopics, { scene: sceneOf(more), state: state(layers), busy: false, run }));
    const comments = { items, total: 3, answered: 0, reply: open };
    const html: string = part(onGrid, { topicComments: comments });
    expect(html).toContain('data-live-card="replying"');
    expect(html).toContain("Comment 2 of 3");
    // The card is before the list of the topics.
    expect(html.indexOf("data-live-card")).toBeLessThan(html.indexOf("data-live-topics"));
    // Off air, and without the comments of the owner, the part has no card controls.
    const off: OverlayLayers = mergeLayers(onGrid, { items: { topic: { enabled: false } } });
    expect(part(off, { topicComments: comments })).not.toContain("data-live-card");
    expect(part(onGrid, {})).not.toContain("data-live-card");
  });

  it("has each text in Russian", async (): Promise<void> => {
    await loadCatalog("ru");
    setLocaleSource((): Locale => "ru");
    const html: string = card(item({ comment: "c3" }), open);
    expect(html).toContain("Комментарий 3 из 42");
    expect(html).toContain("Идёт ответ · 3:23");
    expect(html).toContain("Остановить ответ");
  });
});

describe("the line of a topic that was on stream", (): void => {
  const line = (onStream: TopicOnStream): string =>
    renderToStaticMarkup(createElement(TopicOnStreamLine, { onStream }));
  const date: string = new Date(T0).toLocaleDateString("en-US", { dateStyle: "medium" });

  it("tells that the topic is on stream now, from which time, with a button for each platform", (): void => {
    const html: string = line({ live: true, ranges: [range("r1", T0 + 2_530_000, null)], answered: 0, total: 42 });
    expect(html).toContain('class="comment-answer topic-on-stream" data-topic-on-stream="live"');
    expect(html).toContain('<section class="answer-row" aria-label="On stream now" data-replying="true">');
    expect(html).toContain(
      `<span class="answer-row-stream">Friday stream</span><span>${date}</span><span class="answer-row-time" data-answer-range="true">from 0:42:10</span></span>`,
    );
    expect(html).toContain('aria-label="Watch on YouTube from 0:42:10" data-answer-watch="youtube">');
    expect(html.indexOf('data-answer-watch="youtube"')).toBeLessThan(html.indexOf('data-answer-watch="twitch"'));
    // A reader has no menu of the page owner.
    expect(html).not.toContain("Answer actions");
    expect(html).not.toContain("data-topic-answered");
  });

  it("tells when the topic was on stream, the time range with its length, and how many comments have an answer", (): void => {
    const html: string = line({
      live: false,
      ranges: [range("r1", T0 + 2_530_000, T0 + 3_932_000)],
      answered: 3,
      total: 42,
    });
    expect(html).toContain('data-topic-on-stream="done"');
    expect(html).toContain('<section class="answer-row" aria-label="Discussed on stream">');
    expect(html).toContain(`<span class="answer-row-stream">Friday stream</span><span>${date}</span>`);
    expect(html).toContain('data-answer-range="true">0:42:10–1:05:32</span><span>23 min 22 s</span>');
    expect(html).toContain('<p class="comment-answer-line" data-topic-answered="true">3 of 42 comments answered</p>');
  });

  it("gives each range its own line, also a range without a stream", (): void => {
    const html: string = line({
      live: false,
      ranges: [
        range("r1", T0 + 60_000, T0 + 120_000),
        range("r2", T0 + 180_000, T0 + 240_000),
        range("r3", T0 + 86_400_000, T0 + 86_460_000, { stream: null, links: [] }),
      ],
      answered: 1,
      total: 1,
    });
    expect(html.match(/<section class="answer-row"/g)).toHaveLength(3);
    expect(html.match(/<span class="answer-row-stream">Friday stream<\/span>/g)).toHaveLength(2);
    expect(html).toContain('data-answer-range="true">0:01:00–0:02:00</span><span>1 min 0 s</span>');
    expect(html).toContain('data-answer-range="true">0:03:00–0:04:00</span><span>1 min 0 s</span>');
    expect(html).toContain("1 of 1 comment answered");
  });

  it("tells only the answered comments for a topic whose card has no range of its own", (): void => {
    const html: string = line({ live: false, ranges: [], answered: 2, total: 5 });
    expect(html).toBe(
      '<div class="comment-answer topic-on-stream" data-topic-on-stream="done">' +
        '<p class="comment-answer-line" data-topic-answered="true">2 of 5 comments answered</p></div>',
    );
    // The topic has a range only on a reply to a comment: it shows no line.
    expect(line({ live: false, ranges: [], answered: 0, total: 5 })).toBe("");
  });

  it("counts the comments with the plural rules of the language", async (): Promise<void> => {
    await loadCatalog("ru");
    setLocaleSource((): Locale => "ru");
    expect(line({ live: false, ranges: [], answered: 1, total: 21 })).toContain("Отвечено на 1 из 21 комментария");
    expect(line({ live: false, ranges: [], answered: 2, total: 5 })).toContain("Отвечено на 2 из 5 комментариев");
    const live: string = line({ live: true, ranges: [range("r1", T0, null)], answered: 0, total: 0 });
    expect(live).toContain('aria-label="Сейчас на стриме"');
    expect(live).toContain("с 0:00:00");
  });
});

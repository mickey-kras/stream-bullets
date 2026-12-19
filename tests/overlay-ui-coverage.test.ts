import { createElement, type ReactNode, type RefObject } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import type { ChannelView } from "../app/components/channels/channel-panel";
import { ChannelsStep } from "../app/components/channels/channels-step";
import { ChatDeliveryContext } from "../app/components/channels/use-live-channels";
import type { CharactersControl } from "../app/components/overlay/characters-controls";
import { ChatLayer, chatStyle, shortName } from "../app/components/overlay/chat-layer";
import { outputSources, type OverlaySources } from "../app/components/live";
import { BAND_LAYERS, LayerPalette } from "../app/components/overlay/layer-palette";
import { LayerProperties, OVERLAY_MESSAGE_MAX } from "../app/components/overlay/layer-properties";
import { GridHelp, LAYER_NAMES, LayoutGrid, type LayoutGridHandle } from "../app/components/overlay/layout-grid";
import { CharactersSlot, OverlayComposition, usesDesignCanvas } from "../app/components/overlay/overlay-composition";
import { controlState } from "../app/components/overlay/use-overlay-state";
import { DockLink } from "../app/components/overlay/dock-link";
import { LayoutPicker, layoutOptions } from "../app/components/overlay/layout-picker";
import { OutputCard, OverlayLink, sourcesText, type OutputKey } from "../app/components/overlay/overlay-link";
import {
  OverlayStage,
  optionColumns,
  overlayPoll,
  qrTarget,
  type OverlayPoll,
  type OverlayScene,
} from "../app/components/overlay/overlay-stage";
import { QR_MIN, QrCode, qrSide } from "../app/components/overlay/qr-code";
import { StudioTest } from "../app/components/overlay/studio-test";
import { LiveSection } from "../app/components/tools/live-section";
import { t } from "../app/i18n";
import type { ChatRow } from "../app/lib/chat-feed";
import {
  DEFAULT_LAYERS,
  GRID_LAYERS,
  emptyCells,
  isContentLayer,
  type ContentSource,
  type GridLayer,
  type Orientation,
  type OverlayLayer,
  type OverlayLayers,
} from "../app/lib/overlay-layers";
import {
  EMPTY_LAYOUTS,
  layoutChoices,
  presetCells,
  selectLayout,
  type OverlayLayouts,
} from "../app/lib/overlay-layouts";
import type { OverlayData, OverlayState } from "../app/types";

const data: OverlayData = { polls: [], topics: [], cards: [], next: null, support: null, topicComment: null };
/** The chat and the poll on the grid. The chat is off stream. */
const placed: OverlayLayers = {
  ...DEFAULT_LAYERS,
  cells: {
    horizontal: { ...emptyCells(), chat: { c: 0, r: 0, w: 10, h: 14 }, poll: { c: 10, r: 0, w: 22, h: 14 } },
    vertical: emptyCells(),
  },
};
const state: OverlayState = {
  showResults: true,
  message: "Draft message",
  messageStyle: "info",
  messageHideAfter: 0,
  messageUntil: 0,
  layers: placed,
  chatTestUntil: 0,
  revision: 1,
};
const scene: OverlayScene = {
  name: "Host",
  handle: "host",
  host: "stream.example.test",
  origin: "https://stream.example.test",
  overlay: state,
  polls: [],
  data,
  now: 1000,
};
const populated: OverlayData = {
  ...data,
  polls: [
    { id: "poll", title: "Poll", mash: false, author: "Host", byOwner: true },
    { id: "battle", title: "Battle", mash: true, author: "Host", byOwner: true },
    { id: "viewer-poll", title: "Viewer poll", mash: false, author: "Viewer", byOwner: false },
  ],
  topics: [{ id: "topic", title: "Topic", category: "", author: "Viewer", avatar: null, avatarPreset: null, likes: 0 }],
  cards: [
    { id: "card", icon: null, title: "First card", body: "", label: null, target: null },
    { id: "card-2", icon: null, title: "Second card", body: "", label: null, target: null },
  ],
};

function stage(source: ContentSource, override: Partial<OverlayScene> = {}, qr: boolean = false): string {
  return renderToStaticMarkup(createElement(OverlayStage, { scene: { ...scene, ...override }, source, qr }));
}

function poll(id: string, override: Partial<OverlayPoll> = {}): OverlayPoll {
  return {
    id,
    title: id,
    kind: "choice",
    options: ["Tea", "Coffee"],
    endsAt: null,
    revealed: false,
    counts: [0, 0],
    total: 0,
    mash: null,
    byOwner: true,
    ...override,
  };
}

function nothing(): void {
  // A handler that a static render never calls.
}

/** The character playground as the editor reads it. No request runs in a static render. */
function playground(override: Partial<CharactersControl> = {}): CharactersControl {
  return {
    feed: null,
    enabled: false,
    roster: [],
    off: false,
    statusError: null,
    busy: false,
    paused: false,
    round: null,
    testLeft: 0,
    testRunning: false,
    news: "",
    setNews: nothing,
    send: (): Promise<void> => Promise.resolve(),
    ...override,
  };
}

const NO_LINKS: Readonly<Record<Orientation, boolean>> = { horizontal: false, vertical: false };

/** The merged screen of Streamer tools, as a static render: no layer is selected and "OBS setup" is closed. */
function studio(initial: OverlayState = state, more: { connected?: boolean } = {}): string {
  return renderToStaticMarkup(
    createElement(LiveSection, {
      initial,
      scene,
      channels: [],
      hasOverlayKey: NO_LINKS,
      hasDockKey: false,
      layouts: EMPTY_LAYOUTS,
      ...more,
    }),
  );
}
/** The link panel saves nothing in a static render. */
const LINK_SAVES = { busy: false, hasDock: false, onTwitchOnly: (): void => undefined };

/** Each icon button in `html`: its accessible name, its tooltip, the other attributes, and its content. */
function iconButtons(html: string): { name: string; title: string; more: string; content: string }[] {
  const pattern =
    /<button type="button" class="icon-button" aria-label="([^"]*)" title="([^"]*)"([^>]*)>(.*?)<\/button>/;
  return [...html.matchAll(new RegExp(pattern, "gs"))].map((match: RegExpMatchArray) => ({
    name: match[1],
    title: match[2],
    more: match[3],
    content: match[4],
  }));
}

describe("toolbar and layout list of the studio", () => {
  const act = (): Promise<boolean> => Promise.resolve(true);
  const labels = (layouts: OverlayLayouts, layers: OverlayLayers): string[] =>
    layoutOptions(layoutChoices(layouts, layers, "horizontal")).map((option): string => option.label);
  const picker = (layouts: OverlayLayouts, layers: OverlayLayers, busy: boolean = false): string =>
    renderToStaticMarkup(createElement(LayoutPicker, { output: "horizontal", layers, layouts, busy, act }));

  it("is one line: the output tabs, the layout list, and the icon buttons with the lock and the preview background", () => {
    const html: string = studio();
    const bar: string = html.slice(html.indexOf("data-comp-toolbar"), html.indexOf("data-comp-palette="));
    // The tabs name the output only: no aspect ratio and no grid size.
    const tabs: string[] = [...bar.matchAll(/data-comp-orientation="[a-z]+">([^<]*)</g)].map(
      (match: RegExpMatchArray): string => match[1],
    );
    expect(tabs).toEqual(["Horizontal", "Vertical"]);
    // The tab sequence. In the line, the note shows before the icon buttons: they are at the end of the line.
    const marks: number[] = [
      "data-comp-orientation",
      'data-layout-picker="horizontal"',
      "data-comp-tools",
      "data-comp-lock",
      "data-comp-background",
      "data-comp-live-note",
    ].map((mark: string): number => bar.indexOf(mark));
    expect(marks.every((at: number): boolean => at > 0)).toBe(true);
    expect([...marks].sort((a: number, b: number): number => a - b)).toEqual(marks);
    expect(bar).toContain(">Layout</span>");
    expect(bar).toContain('role="combobox"');
    // Each tool of the toolbar shows an icon only. Its name is also the start of its tooltip.
    const buttons = iconButtons(bar);
    expect(buttons.map((button): string => button.name)).toEqual([
      "Save as a new layout",
      "Start test",
      "Lock the layout",
      "Sample game background",
    ]);
    for (const button of buttons) {
      expect(button.title.startsWith(button.name), button.name).toBe(true);
      expect(button.content, button.name).toMatch(/^<svg[^>]*aria-hidden="true"[^>]*>.*<\/svg>$/s);
    }
    expect(buttons[0].content).toContain("icon-save");
    expect(buttons[1].content).toContain("icon-play");
    // The lock and the preview background are toggles, and their tooltips tell what they do. The layout starts open
    // for changes, and the preview starts transparent.
    expect(buttons[2].content).toContain("icon-lock-open");
    expect(buttons[2].title).toBe(
      "Lock the layout\nA locked layout takes no move, resize, add or remove. The layer settings still work.",
    );
    expect(buttons[2].more).toContain('aria-pressed="false"');
    expect(buttons[2].more).toContain('data-comp-lock="true"');
    expect(buttons[3].content).toContain("icon-picture");
    expect(buttons[3].title).toBe(
      "Sample game background\nShows a sample game behind the layers in this preview. OBS stays transparent.",
    );
    expect(buttons[3].more).toContain('aria-pressed="false"');
    expect(buttons[3].more).toContain('data-comp-background="checker"');
    // The toolbar has no other button.
    expect(bar.match(/<button/g)).toHaveLength(tabs.length + 1 + buttons.length);
    expect(bar).toContain("Changes go live right away");
    // The text about the two outputs does not show. It is the description of each output tab.
    expect(bar).toMatch(/<p class="sr-only" id="([^"]+)" data-comp-orientation-note="true">Choose the output to edit\./);
    const noteId: string = /<p class="sr-only" id="([^"]+)" data-comp-orientation-note/.exec(bar)?.[1] ?? "none";
    expect(bar.split(`aria-describedby="${noteId}"`)).toHaveLength(3);
    // The desk has the grid and the details panel. Tab goes from the toolbar to the band, the grid and the panel.
    const desk: string = html.slice(html.indexOf('class="ov-desk"'), html.indexOf("data-comp-help"));
    expect(desk).toContain("data-comp-props");
    expect(desk).not.toContain("data-comp-background");
  });

  it("shows the layout on stream that is not saved yet, and offers a copy of it", () => {
    const html: string = picker(EMPTY_LAYOUTS, placed);
    expect(html).toContain(">Layout</span>");
    expect(iconButtons(html)).toEqual([
      {
        name: "Save as a new layout",
        title: "Save as a new layout",
        more: ' data-layout-save-as="true"',
        content: expect.stringContaining("icon-save") as string,
      },
    ]);
    // The list: the presets of the output, the layout on stream, and the entry for a new layout.
    expect(labels(EMPTY_LAYOUTS, placed)).toEqual([
      "Just chatting · preset",
      "Gameplay · preset",
      "Your layout · not saved yet",
      "New layout…",
    ]);
    // No layout of the streamer yet, and no preset on stream.
    expect(html).not.toContain("data-layout-reset");
  });

  it("names the preset on stream, and offers the reset only after a change", () => {
    const picked = selectLayout({ layouts: EMPTY_LAYOUTS, layers: placed }, "horizontal", "preset:gameplay", {
      id: "kept",
      name: "My layout",
    });
    expect(picked.layers.cells.horizontal).toEqual(presetCells("gameplay"));
    const same: string = picker(picked.layouts, picked.layers);
    // The layout that the page had is a layout of the streamer now: the last entry of the list gives it a name or
    // deletes it.
    expect(labels(picked.layouts, picked.layers)).toEqual([
      "Just chatting · preset",
      "Gameplay · preset",
      "My layout",
      "New layout…",
      "Rename or delete layouts…",
    ]);
    expect(same).not.toContain("data-layout-reset");
    expect(iconButtons(same).map((button): string => button.name)).toEqual(["Save as a new layout"]);
    const moved: OverlayLayers = {
      ...picked.layers,
      cells: { ...picked.layers.cells, horizontal: { ...picked.layers.cells.horizontal, poll: null } },
    };
    const changed = iconButtons(picker(picked.layouts, moved));
    expect(labels(picked.layouts, moved)[1]).toBe("Gameplay · preset, changed by you");
    expect(changed.map((button): string => button.name)).toEqual(["Save as a new layout", "Reset to the preset"]);
    expect(changed[1]).toMatchObject({ title: "Reset to the preset", more: ' data-layout-reset="true"' });
    expect(changed[1].content).toContain("icon-reset");
    // No action during a save: the list and the two buttons.
    const busy: string = picker(picked.layouts, moved, true);
    expect(iconButtons(busy).map((button): string => button.more)).toEqual([
      ' disabled="" data-layout-save-as="true"',
      ' disabled="" data-layout-reset="true"',
    ]);
    expect(busy).toMatch(/<button[^>]*role="combobox"[^>]* disabled=""/);
  });

  it("puts more tools of the toolbar after the layout buttons", () => {
    const html: string = renderToStaticMarkup(
      createElement(
        LayoutPicker,
        { output: "vertical", layers: placed, layouts: EMPTY_LAYOUTS, busy: false, act },
        createElement("button", { type: "button" }, "More"),
      ),
    );
    expect(html).toContain('data-layout-picker="vertical"');
    expect(html).toMatch(/data-layout-save-as="true">.*<\/button><button type="button">More<\/button><\/div>/s);
  });
});

describe("the studio screen", () => {
  it("has the status line with the closed OBS setup, then the studio, then the chat and the activity", () => {
    const html: string = studio();
    const parts: number[] = [
      'data-live-part="status"',
      "data-obs-panel",
      "data-composition-editor",
      'data-live-part="chat"',
      'data-live-part="activity"',
    ].map((mark: string): number => html.indexOf(mark));
    expect(parts.every((at: number): boolean => at > 0)).toBe(true);
    expect([...parts].sort((a: number, b: number): number => a - b)).toEqual(parts);
    // "OBS setup" is closed at the start. The links are in the page, and they do not show.
    const panel: string | undefined = /<div class="tl-obs" id="([^"]+)" hidden="" data-obs-panel="true">/.exec(
      html,
    )?.[1];
    expect(panel).toBeDefined();
    expect(html).toMatch(
      new RegExp(`class="small-button tl-obs-toggle" aria-expanded="false" aria-controls="${panel}"`),
    );
    expect(html).toMatch(/data-obs-setup="true"><svg[^>]*icon-link[^>]*>.*?<\/svg>OBS setup<svg/s);
    expect(html).toMatch(/<h3 class="ov-obs-title" id="[^"]+">Add to OBS<\/h3>/);
    // The studio has a title and no step number. The numbers are those of the three links for OBS.
    expect(html).toMatch(/<h2 class="ov-step-title" id="[^"]+">On stream<\/h2>/);
    expect(html).not.toContain("Build your overlay");
    expect(html.match(/class="ov-step-num"/g)).toHaveLength(3);
    // The route gives the page its head and its section links.
    expect(html).not.toContain("<h1");
    expect(html).toContain("Changes go live right away");
    for (const gone of ["data-ov-monitor", "data-ov-take", "ov-take-dock", "ov-sources", "<kbd", "Instant switch"])
      expect(html, gone).not.toContain(gone);
    for (const text of ["Preview:", "Position", "Shortcuts", "On-air content", ">Auto<", ">Hidden<"])
      expect(html, text).not.toContain(text);
    // One preview only: the picture of the studio.
    expect(html).not.toContain('data-live-part="preview"');
    expect(html.match(/data-comp-grid="true"/g)).toHaveLength(1);
  });

  it("shows the OBS connection of a page that has an overlay link", () => {
    const html = (hasKey: boolean, count: number): string =>
      renderToStaticMarkup(
        createElement(LiveSection, {
          initial: state,
          scene,
          channels: [],
          hasOverlayKey: { horizontal: hasKey, vertical: false },
          hasDockKey: false,
          layouts: EMPTY_LAYOUTS,
          sources: { count, seenAt: null },
        }),
      );
    // A room from before the two outputs sends no number for each output: its sources are horizontal.
    expect(html(true, 2)).toContain('data-ov-sources="2"');
    expect(html(true, 2)).toContain("OBS is connected: 2 sources.");
    expect(html(true, 0)).toContain("OBS did not connect yet.");
    expect(html(false, 2)).not.toContain("data-ov-sources");
    expect(sourcesText({ count: 1, seenAt: 0 }, 0)).toBe("OBS is connected: 1 source.");
    expect(sourcesText({ count: 0, seenAt: 1000 }, 181_000)).toBe("OBS is not connected. Last seen 3 minutes ago.");
    expect(sourcesText({ count: 0, seenAt: 1000 }, 1000)).toBe("OBS is not connected. Last seen just now.");
  });

  /** The title row of the OBS panel, with its buttons. */
  const linkHead = (markup: string): string =>
    markup.slice(markup.indexOf('class="ov-step-head"'), markup.indexOf('class="ov-url"'));
  /** The cards of the outputs: they come before the closed sections. */
  const linkCards = (markup: string): string[] =>
    markup.slice(0, markup.indexOf("<details")).split('<section class="ov-url-output"').slice(1);

  it("has the link buttons in the title row of the panel, and one numbered card for each output", () => {
    const html = (hasKey: Readonly<Record<Orientation, boolean>>): string =>
      renderToStaticMarkup(
        createElement(OverlayLink, { hasKey, layers: placed, sources: null, now: 1000, ...LINK_SAVES }),
      );
    const none: string = html(NO_LINKS);
    // The panel is a region with its title. A page without a link has one button: it makes the links.
    expect(none).toMatch(/^<section class="ov-obs" aria-labelledby="([^"]+)" data-step="obs">/);
    expect(linkHead(none)).toMatch(/<h3 class="ov-obs-title" id="[^"]+">Add to OBS<\/h3>/);
    expect(linkHead(none)).not.toContain("ov-step-num");
    expect(linkHead(none).match(/<button/g)).toHaveLength(1);
    expect(linkHead(none)).toMatch(
      /<button type="button" class="gold" aria-disabled="false" data-ov-links="hidden"><svg[^>]*icon-key.*?<\/svg>Create links</,
    );
    // One sentence for the two links, before the cards.
    expect(none.match(/Each output has its own private link for OBS\. Use one link or both\./g)).toHaveLength(1);
    expect(none.indexOf("Each output has its own private link")).toBeLessThan(none.indexOf("ov-url-output"));
    const [horizontal, vertical] = linkCards(none);
    expect(linkCards(none)).toHaveLength(2);
    expect(horizontal).toContain('data-ov-output="horizontal"');
    expect(vertical).toContain('data-ov-output="vertical"');
    // Each card is a region with the name of its output. It has no button and no link of its own.
    for (const [card, step, name] of [
      [horizontal, 1, "Horizontal output"],
      [vertical, 2, "Vertical output"],
    ] as const) {
      const id: string | undefined = /aria-labelledby="([^"]+)"/.exec(card)?.[1];
      expect(id).toBeDefined();
      expect(card).toContain(
        `<h4 class="ov-url-name" id="${id}"><span class="ov-step-num">${step}</span> ${name}</h4>`,
      );
      expect(card).not.toContain("<button");
      expect(card).not.toContain("<input");
      expect(card).not.toContain("data-ov-sources");
    }
    expect(horizontal).toContain("Add a Browser source in OBS: width 1920, height 1080.");
    expect(vertical).toContain("Add a Browser source in OBS: width 1080, height 1920.");
    // A page with a link: the first button shows the links, and the second makes new links.
    const made: string = html({ horizontal: false, vertical: true });
    expect(linkHead(made).match(/<button/g)).toHaveLength(2);
    expect(linkHead(made)).toMatch(
      /<button type="button" class="gold" aria-disabled="false" data-ov-links="hidden"><svg[^>]*icon-eye".*?<\/svg>Show links</,
    );
    expect(linkHead(made)).toMatch(
      /<button type="button" data-ov-regenerate="true"><svg[^>]*icon-refresh[^>]*>.*?<\/svg>Regenerate links<\/button>/,
    );
    // Until the owner shows the links, the page has no link, and no text about hidden links or about privacy.
    for (const markup of [none, made]) {
      expect(markup).not.toContain("data-ov-url");
      expect(markup).not.toContain("data-ov-private");
      expect(markup).not.toContain("is hidden");
      expect(markup).not.toContain("?key=");
    }
  });

  it("shows the link of an output with a copy button in its card while the links show", () => {
    const card = (link: OutputKey, visible: boolean = true, output: Orientation = "horizontal"): string =>
      renderToStaticMarkup(
        createElement(OutputCard, { step: 1, output, link, visible, sources: { count: 1, seenAt: 900 }, now: 1000 }),
      );
    const url = "https://stream.example.test/@host/overlay?key=abc";
    const shown: string = card({ made: true, url, kept: true });
    // The sequence in the card: the number and the name, the size, the state in OBS, the link.
    expect(shown).toContain('<span class="ov-step-num">1</span> Horizontal output</h4>');
    expect(shown.indexOf("Horizontal output")).toBeLessThan(shown.indexOf("Add a Browser source in OBS"));
    expect(shown.indexOf("Add a Browser source in OBS")).toBeLessThan(shown.indexOf("OBS is connected: 1 source."));
    expect(shown.indexOf("OBS is connected: 1 source.")).toBeLessThan(shown.indexOf("data-ov-url"));
    const field: string | undefined = /<input[^>]*>/.exec(shown)?.[0];
    expect(field).toContain('readOnly="" aria-label="Overlay URL: Horizontal output"');
    expect(field).toContain(`data-ov-url="" value="${url}"/>`);
    expect(iconButtons(shown)).toEqual([
      {
        name: "Copy overlay URL: Horizontal output",
        title: "Copy overlay URL: Horizontal output",
        more: "",
        content: expect.stringContaining("icon-copy") as string,
      },
    ]);
    expect(card({ made: true, url, kept: true }, true, "vertical")).toContain(
      'aria-label="Overlay URL: Vertical output"',
    );
    // Hidden links, before and after the page read them: the card keeps its name, its state and its size.
    for (const hidden of [card({ made: true, url: null, kept: true }), card({ made: true, url, kept: true }, false)]) {
      expect(hidden).not.toContain("<input");
      expect(hidden).not.toContain("<button");
      expect(hidden).not.toContain("?key=");
      expect(hidden).toContain("OBS is connected: 1 source.");
      expect(hidden).not.toContain("data-ov-not-kept");
    }
    // A link that the server cannot give again: the card tells how to get a link that shows.
    const lost: string = card({ made: true, url: null, kept: false });
    expect(lost).toContain("This link cannot be shown again.");
    expect(lost).not.toContain("<input");
    // The page still has the link that it made: the link shows, without that text.
    const inMemory: string = card({ made: true, url, kept: false });
    expect(inMemory).toContain("data-ov-url");
    expect(inMemory).not.toContain("data-ov-not-kept");
    // An output without a link has no state in OBS.
    expect(card({ made: false, url: null, kept: true })).not.toContain("data-ov-sources");
  });

  it("shows no link for each layer and no hint about the layer parameter", () => {
    const panel: string = renderToStaticMarkup(
      createElement(OverlayLink, {
        hasKey: { horizontal: true, vertical: true },
        layers: placed,
        sources: null,
        now: 1000,
        ...LINK_SAVES,
      }),
    );
    const card: string = renderToStaticMarkup(
      createElement(OutputCard, {
        step: 1,
        output: "horizontal",
        link: { made: true, url: "https://stream.example.test/@host/overlay?key=abc", kept: true },
        visible: true,
        sources: null,
        now: 1000,
      }),
    );
    for (const markup of [panel, card]) {
      expect(markup).not.toContain("layer=");
      expect(markup).not.toContain("data-ov-layer");
      expect(markup).not.toContain("Layer URLs");
    }
    expect(card.match(/<input/g)).toHaveLength(1);
  });

  it("has a closed guide for a first use of OBS, in three groups of numbered steps", () => {
    const html: string = renderToStaticMarkup(
      createElement(OverlayLink, { hasKey: NO_LINKS, layers: placed, sources: null, now: 1000, ...LINK_SAVES }),
    );
    // The guide is the closed section after the dock.
    const guide: string = html.slice(
      html.indexOf("<details", html.indexOf("data-ov-dock")),
      html.indexOf("data-ov-twitch"),
    );
    expect(guide).toMatch(/^<details class="[^"]*" data-ov-guide="true">/);
    expect(guide).not.toMatch(/^<details[^>]* open/);
    expect(guide).toContain("<summary>First time in OBS? Set it up step by step</summary>");
    // The guide is after the two cards and before the Twitch section.
    expect(html.indexOf("data-ov-guide")).toBeGreaterThan(html.lastIndexOf('<section class="ov-url-output"'));
    expect(html.indexOf("data-ov-guide")).toBeLessThan(html.indexOf("data-ov-twitch"));
    const groups: string[] = guide.split("<section").slice(1);
    expect(groups.map((group: string): string => /<strong>([^<]+)<\/strong>/.exec(group)?.[1] ?? "")).toEqual([
      "Add the overlay",
      "Add the vertical output",
      "Choose which platforms get each output",
    ]);
    expect(groups.map((group: string): number => group.match(/<li>/g)?.length ?? 0)).toEqual([6, 4, 4]);
    // Each output has its own source size, and the steps name the controls of this page.
    expect(groups[0]).toContain("Set Width to 1920 and Height to 1080.");
    expect(groups[1]).toContain("Set Width to 1080 and Height to 1920.");
    expect(groups[0]).toContain("select “Start test” in “On stream”");
    expect(groups[2]).toContain("In “Channels”, check that each channel shows as connected.");
    // The plugins are examples, and the Twitch rule and the dock are not in the guide.
    expect(guide).toContain("for example Aitum Vertical");
    expect(guide).toContain("for example Aitum Multistream");
    expect(guide).not.toContain("Twitch chat only");
    expect(guide).not.toContain("{");
  });

  it("has a closed section for the OBS dock that tells the owner to keep the dock off screen", () => {
    const html = (hasKey: boolean): string => renderToStaticMarkup(createElement(DockLink, { step: 3, hasKey }));
    const none: string = html(false);
    expect(none).toMatch(/^<details class="[^"]*" data-ov-dock="true">/);
    expect(none).not.toMatch(/^<details[^>]* open/);
    expect(none).toContain(
      '<summary><span class="ov-step-num">3</span> Control your stream from inside OBS</summary>',
    );
    expect(none).toContain("Keep the dock off screen: do not capture it in a scene, and do not share the link.");
    expect(none).toContain(">Create dock link</button>");
    // The link shows one time, when the owner makes it: a page with a link shows no link.
    const made: string = html(true);
    expect(made).toContain(">Regenerate dock link</button>");
    expect(made).toContain("Your dock link is hidden.");
    expect(made).not.toContain("data-ov-dock-url");
    expect(made).not.toContain("dock?key=");
    // The dock is the third link: after the two outputs, before the guide and the Twitch switches.
    const panel: string = renderToStaticMarkup(
      createElement(OverlayLink, { hasKey: NO_LINKS, layers: placed, sources: null, now: 1000, ...LINK_SAVES }),
    );
    expect(panel.indexOf("data-ov-dock")).toBeGreaterThan(panel.lastIndexOf('<section class="ov-url-output"'));
    expect(panel.indexOf("data-ov-dock")).toBeLessThan(panel.indexOf("data-ov-guide"));
    expect(panel.indexOf("data-ov-guide")).toBeLessThan(panel.indexOf("data-ov-twitch"));
  });

  it("has a closed section with one Twitch switch for each output, after the links", () => {
    // The Twitch section is the last closed section: the OBS guide is before it.
    const html = (layers: OverlayLayers, busy: boolean = false): string =>
      renderToStaticMarkup(
        createElement(OverlayLink, { hasKey: NO_LINKS, layers, sources: null, now: 1000, ...LINK_SAVES, busy }),
      );
    const off: string = html(placed);
    const section: string = off.slice(off.lastIndexOf("<details"));
    // The section is closed until the owner opens it, and comes after the two links.
    expect(section).toMatch(/^<details class="[^"]*" data-ov-twitch="true">/);
    expect(section).not.toMatch(/^<details[^>]* open/);
    expect(off.lastIndexOf("<details")).toBeGreaterThan(off.lastIndexOf('<section class="ov-url-output"'));
    expect(section).toContain("<summary>Streaming to Twitch and other platforms at once?</summary>");
    expect(section).toContain("The Twitch rules for simulcasts do not allow chat from other platforms");
    expect(section).toContain("Show Twitch chat only on the horizontal output");
    expect(section).toContain("Show Twitch chat only on the vertical output");
    expect(section.match(/type="checkbox"/g)).toHaveLength(2);
    expect(section).not.toContain("checked");
    // Each switch shows the state of its own output.
    const vertical: string = html({ ...placed, twitchOnly: { horizontal: false, vertical: true } });
    expect(vertical).toMatch(/<input type="checkbox" data-ov-twitch-only="vertical" checked=""\/>/);
    expect(vertical).toMatch(/<input type="checkbox" data-ov-twitch-only="horizontal"\/>/);
    // No change during a save.
    expect(html(placed, true).match(/type="checkbox" disabled=""/g)).toHaveLength(2);
  });

  it("shows the OBS connection of each output beside the link of that output", () => {
    const sources: OverlaySources = {
      count: 2,
      seenAt: 900,
      outputs: { horizontal: { count: 2, seenAt: 900 }, vertical: { count: 0, seenAt: 1000 - 180_000 } },
    };
    const html = (hasKey: Readonly<Record<Orientation, boolean>>, given: OverlaySources | null = sources): string =>
      renderToStaticMarkup(
        createElement(OverlayLink, { hasKey, layers: placed, sources: given, now: 1000, ...LINK_SAVES }),
      );
    const [horizontal, vertical] = linkCards(html({ horizontal: true, vertical: true }));
    expect(horizontal).toContain('data-ov-sources="2"');
    expect(horizontal).toContain("OBS is connected: 2 sources.");
    expect(vertical).toContain('data-ov-sources="0"');
    expect(vertical).toContain("OBS is not connected. Last seen 3 minutes ago.");
    // An output without a link shows no connection, and nothing shows before the live room tells.
    const [, noLink] = linkCards(html({ horizontal: true, vertical: false }));
    expect(noLink).not.toContain("data-ov-sources");
    expect(html({ horizontal: true, vertical: true }, null)).not.toContain("data-ov-sources");
    // A vertical output that OBS never opened.
    const never: OverlaySources = {
      ...sources,
      outputs: { horizontal: { count: 2, seenAt: 900 }, vertical: { count: 0, seenAt: null } },
    };
    expect(linkCards(html({ horizontal: true, vertical: true }, never))[1]).toContain("OBS did not connect yet.");
  });

  it("reads the sources of each output, and all sources as horizontal from a room without them", () => {
    const each: OverlaySources = {
      count: 3,
      seenAt: 9,
      outputs: { horizontal: { count: 1, seenAt: 4 }, vertical: { count: 2, seenAt: 9 } },
    };
    expect(outputSources(each, "horizontal")).toEqual({ count: 1, seenAt: 4 });
    expect(outputSources(each, "vertical")).toEqual({ count: 2, seenAt: 9 });
    // A live room from before the two outputs sends only the numbers of the page.
    const old: OverlaySources = { count: 3, seenAt: 9 };
    expect(outputSources(old, "horizontal")).toEqual({ count: 3, seenAt: 9 });
    expect(outputSources(old, "vertical")).toEqual({ count: 0, seenAt: null });
  });

  it("offers each layer one time in the layer band, and marks the layers on the grid", () => {
    const html: string = studio();
    const chips: string[] = [...html.matchAll(/<button type="button" class="ov-palette-chip"[^>]*>/g)].map(
      (match: RegExpMatchArray): string => match[0],
    );
    const order: (string | undefined)[] = chips.map(
      (chip: string): string | undefined => /data-comp-layer="([a-z]+)"/.exec(chip)?.[1],
    );
    expect(order).toEqual(BAND_LAYERS);
    // The band is between the toolbar and the grid.
    expect(html.indexOf("data-comp-toolbar")).toBeLessThan(html.indexOf("data-comp-palette="));
    expect(html.indexOf("data-comp-palette=")).toBeLessThan(html.indexOf("data-comp-grid="));
    expect(html).not.toContain("data-comp-group");
    const marked: boolean[] = chips.map((chip: string): boolean => chip.includes('data-placed="true"'));
    expect(marked).toEqual([true, false, false, false, false, true, false, false, false, false, false]);
    for (const name of ["Chat", "Characters", "Alerts", "Goal", "Poll", "Topic", "Up next", "Message banner"])
      expect(html).toContain(`<span class="ov-palette-name">${name}</span>`);
    expect(html).toContain('<span class="ov-palette-name">Support banner</span>');
    expect(html).toContain('<span class="ov-palette-name">Camera frame</span>');
    expect(html.match(/<span class="sr-only">Placed<\/span>/g)).toHaveLength(2);
    // A placed chip is a toggle for the selection. A chip of a layer off the grid adds the layer.
    expect(chips[0]).toContain('aria-pressed="false"');
    expect(chips[1]).not.toContain("aria-pressed");
    // The layout starts open for changes: each chip is available.
    for (const chip of chips) expect(chip).not.toContain("disabled");
  });

  it("has the details panel beside the grid in one desk, and the closed help for the grid after them", () => {
    const desk = (orientation: Orientation): string => {
      const html: string = studio({ ...state, layers: { ...placed, orientation } });
      return html.slice(html.indexOf('class="ov-desk"'));
    };
    for (const orientation of ["horizontal", "vertical"] as const) {
      const html: string = desk(orientation);
      expect(html.startsWith(`class="ov-desk" data-orientation="${orientation}"`), orientation).toBe(true);
      const grid: number = html.indexOf("data-comp-grid=");
      const settings: number = html.indexOf("data-comp-props");
      const help: number = html.indexOf("data-comp-help");
      expect(grid, orientation).toBeGreaterThan(0);
      expect(settings, orientation).toBeGreaterThan(grid);
      expect(help, orientation).toBeGreaterThan(settings);
    }
    expect(desk("horizontal")).toContain("Set the OBS browser source to 1920 × 1080 for this orientation.");
    expect(desk("vertical")).toContain("Set the OBS browser source to 1080 × 1920 for this orientation.");
  });

  it("starts with no layer selected, and the test is available for the poll on stream", () => {
    const html: string = studio();
    expect(html).toContain('data-comp-props=""');
    expect(html).toContain("No layer selected");
    expect(html).toContain("Select a layer on the grid to change it.");
    expect(html).not.toContain("data-props-remove");
    const [test] = iconButtons(html).filter((button): boolean => button.more.includes("data-test-toggle"));
    expect(test.name).toBe("Start test");
    expect(test.title).toMatch(/^Start test\nShows sample data in each layer on stream for 60 seconds in OBS\./);
    expect(test.more).toMatch(/^ aria-disabled="false" aria-describedby="[^"]+" data-test-toggle="true"$/);
    expect(html).toMatch(/<p class="sr-only" id="[^"]+" data-test-status="true">Shows sample data in each layer/);
    // The chat is on the grid and off stream: its box is dimmed and the preview has no chat.
    expect(html).toMatch(/data-grid-box="chat"[^>]* data-off="true"/);
    expect(html).not.toMatch(/data-grid-box="poll"[^>]* data-off/);
    expect(html).not.toContain('class="ov-layer" data-layer="chat"');
    expect(html).toContain('class="ov-layer" data-layer="poll"');
    expect(html).not.toContain("data-comp-sample");
  });

  it("makes the test available and shows the chat of the page, not sample chat, while the chat is on stream", () => {
    const on: OverlayLayers = { ...placed, chat: { ...placed.chat, enabled: true } };
    const html: string = studio({ ...state, layers: on });
    const [test] = iconButtons(html).filter((button): boolean => button.more.includes("data-test-toggle"));
    expect(test.name).toBe("Start test");
    expect(test.title).toMatch(/^Start test\nShows sample data in each layer on stream for 60 seconds/);
    expect(test.more).toMatch(/^ aria-disabled="false" aria-describedby="[^"]+" data-test-toggle="true"$/);
    expect(html).not.toContain("data-comp-sample");
    expect(html).not.toContain("The preview shows sample messages");
    expect(html).toContain('class="ov-layer" data-layer="chat"');
  });

  it("tells a disconnected owner that the overlay retries, without a reconnect button", () => {
    const html: string = studio(state, { connected: false });
    expect(html).toContain("Overlay disconnected, retrying");
    expect(html).not.toContain(">Reconnect</button>");
    expect(studio()).not.toContain("Overlay disconnected");
  });

  it("keeps the message draft when newer public state arrives and ignores stale updates", () => {
    const loaded: OverlayState = { ...state, revision: 2, message: "Unsaved banner" };
    const live: OverlayState = { ...state, revision: 3, message: "", showResults: false, chatTestUntil: 5 };
    expect(controlState(state, loaded, live)).toEqual({ ...live, message: "Unsaved banner" });
    expect(controlState(loaded, state, state)).toBe(loaded);
    expect(controlState(state, loaded, null)).toBe(loaded);
    const cells = { ...placed.cells, horizontal: { ...placed.cells.horizontal, message: { c: 0, r: 14, w: 8, h: 4 } } };
    const onStream: OverlayState = { ...live, layers: { ...placed, cells }, message: "On stream" };
    expect(controlState(state, loaded, onStream).message).toBe("On stream");
  });
});

describe("settings of the selected layer", () => {
  /** `layers` with `layer` on the horizontal grid: the panel shows the settings of a placed layer only. */
  function onGrid(layers: OverlayLayers, layer: GridLayer | null): OverlayLayers {
    if (layer === null || layers.cells.horizontal[layer] !== null) return layers;
    const horizontal = { ...layers.cells.horizontal, [layer]: { c: 0, r: 0, w: 10, h: 14 } };
    return { ...layers, cells: { ...layers.cells, horizontal } };
  }

  function settings(
    layer: GridLayer | null,
    options: {
      layers?: OverlayLayers;
      data?: OverlayData;
      characters?: CharactersControl;
      live?: ReactNode;
    } = {},
  ): string {
    return renderToStaticMarkup(
      createElement(LayerProperties, {
        layer,
        live: options.live ?? null,
        layers: onGrid(options.layers ?? placed, layer),
        data: options.data ?? populated,
        change: nothing,
        characters: options.characters ?? playground(),
        feed: null,
      }),
    );
  }
  const withItem = (layer: "poll" | "topic" | "card" | "message" | "next", item: object): OverlayLayers => ({
    ...placed,
    items: { ...placed.items, [layer]: { ...placed.items[layer], ...item } },
  });

  it("shows a hint without a layer", () => {
    const html: string = settings(null);
    expect(html).toContain('data-comp-props=""');
    expect(html).toContain("No layer selected");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("<button");
  });

  it.each(GRID_LAYERS)("names the %s layer, with the eye that shows it on stream and no other control", (layer: GridLayer) => {
    const cells = { ...placed.cells, horizontal: { ...emptyCells(), [layer]: { c: 0, r: 0, w: 10, h: 14 } } };
    const html: string = settings(layer, { layers: { ...placed, cells } });
    expect(html).toContain(`data-comp-props="${layer}"`);
    const head: string = html.slice(html.indexOf('class="ov-props-head"'), html.indexOf('class="ov-props-body"'));
    expect(head).toMatch(new RegExp(`<h3 class="ov-props-name" id="[^"]+">${t(LAYER_NAMES[layer])}</h3>`));
    expect(head.match(/<button/g)).toHaveLength(1);
    expect(head).toMatch(/<button type="button" class="icon-button ov-props-eye" aria-label="Show on stream"[^>]*data-props-show="true">/);
    // No size, no Remove (the grid has it on the selected layer) and no help text in the panel.
    for (const gone of ["data-props-size", "data-props-remove", "data-props-air", "600 × 840", "ov-props-more"])
      expect(html, gone).not.toContain(gone);
    // Only the chat and the content layers have a background. Only the content layers but the message banner have
    // a QR code switch.
    const plain: boolean = layer !== "chat" && !isContentLayer(layer);
    expect(html.includes("data-props-background")).toBe(!plain);
    expect(html.includes("data-props-qr")).toBe(isContentLayer(layer) && layer !== "message");
    expect(html.includes("put your camera under the overlay source")).toBe(false);
  });

  it("warns in the chat settings when the chat is on stream and no channel delivers chat", () => {
    const chatSettings = (enabled: boolean, delivers: boolean): string =>
      renderToStaticMarkup(
        createElement(
          ChatDeliveryContext.Provider,
          { value: delivers },
          createElement(LayerProperties, {
            layer: "chat",
            layers: { ...placed, chat: { ...placed.chat, enabled } },
            live: null,
            data: populated,
            change: nothing,
            characters: playground(),
            feed: null,
          }),
        ),
      );
    const warning: string = chatSettings(true, false);
    expect(warning).toMatch(
      /<p class="ch-problem ov-comp-note" data-comp-chat-down="true"><svg[^>]*icon-warning[^>]*>.*?<\/svg><span>No channel delivers chat right now\. See <a class="text-link" href="\/tools\?view=channels#channels-title">Channels<\/a>\.<\/span><\/p>/,
    );
    // Off stream, with a healthy channel, or without live channel data, the line does not show.
    expect(chatSettings(false, false)).not.toContain("data-comp-chat-down");
    expect(chatSettings(true, true)).not.toContain("data-comp-chat-down");
    expect(settings("chat", { layers: { ...placed, chat: { ...placed.chat, enabled: true } } })).not.toContain(
      "data-comp-chat-down",
    );
  });

  it("reads the state on stream from the layer: an open eye that is pressed, or a closed eye", () => {
    const shown = (html: string): boolean => {
      const eye: string = /<button[^>]*data-props-show="true">.*?<\/button>/.exec(html)?.[0] ?? "";
      const on: boolean = eye.includes('aria-pressed="true"');
      expect(eye).toContain(on ? 'title="On stream"' : 'title="Hidden on stream"');
      expect(eye).toMatch(on ? /icon-eye(?!-)/ : /icon-eye-off/);
      return on;
    };
    expect(shown(settings("chat"))).toBe(false);
    expect(shown(settings("chat", { layers: { ...placed, chat: { ...placed.chat, enabled: true } } }))).toBe(true);
    expect(shown(settings("characters"))).toBe(false);
    expect(shown(settings("card"))).toBe(true);
    expect(shown(settings("card", { layers: withItem("card", { enabled: false }) }))).toBe(false);
  });

  it("offers the latest active poll and the polls of the page", () => {
    // The picker shows the icon of its value. A static render has no value text.
    const icon = (html: string): string | undefined =>
      /class="cselect-icon"[^>]*><svg[^>]*class="[^"]*icon-20 (icon-[a-z-]+)/.exec(html)?.[1];
    const html: string = settings("poll");
    expect(html).toContain('role="combobox"');
    expect(html).toMatch(/<span class="field-label" id="[^"]+">Poll<\/span>/);
    // Without a ref the layer shows the latest active poll.
    expect(icon(html)).toBe("icon-polls");
    expect(icon(settings("poll", { layers: withItem("poll", { ref: "poll" }) }))).toBe("icon-poll-choice");
    expect(icon(settings("poll", { layers: withItem("poll", { ref: "battle" }) }))).toBe("icon-zap");
    // A poll that the page no longer has shows no value.
    expect(icon(settings("poll", { layers: withItem("poll", { ref: "gone" }) }))).toBeUndefined();
    // A page without polls keeps the automatic choice and says how to get a poll.
    const empty: string = settings("poll", { data });
    expect(icon(empty)).toBe("icon-polls");
    expect(empty).toContain("Create a poll or Mash Battle on your page first.");
    expect(html).not.toContain("Create a poll or Mash Battle on your page first.");
  });

  it.each([
    ["topic", "No topics yet."],
    ["card", "Add Community cards from Edit your page first."],
  ] as const)("explains an empty %s picker", (layer, message) => {
    const html: string = settings(layer, { data });
    expect(html).toContain(message);
    expect(html).not.toContain('role="combobox"');
    expect(settings(layer)).toContain('role="combobox"');
    expect(settings(layer)).not.toContain(message);
  });

  it("leaves topics whose comments all have an answer out of the picker, with the switch that shows them", () => {
    const answered: OverlayData = {
      ...populated,
      topics: [{ ...populated.topics[0], onStream: { live: false, ranges: [], answered: 2, total: 2 } }],
    };
    const html: string = settings("topic", { data: answered });
    expect(html).toContain("All topics are answered.");
    expect(html).not.toContain('role="combobox"');
    expect(html).toContain(
      '<input type="checkbox" data-props-show-answered="true"/><span>Show answered topics and comments</span>',
    );
    // The topic on the card stays in the picker.
    const onCard: string = settings("topic", { data: answered, layers: withItem("topic", { ref: "topic" }) });
    expect(onCard).toContain('role="combobox"');
    // A page without topics has no switch.
    expect(settings("topic", { data })).not.toContain("data-props-show-answered");
  });

  it("shows the icon of the picked topic, and no value for a topic layer without a topic", () => {
    expect(settings("topic")).not.toContain("cselect-icon");
    expect(settings("topic", { layers: withItem("topic", { ref: "topic" }) })).toContain("icon-topics");
    expect(settings("card")).toMatch(/<span class="field-label" id="[^"]+">Community card<\/span>/);
  });

  it("leaves the text of the message banner and the results of the poll to the live controls", () => {
    const html: string = settings("message");
    expect(OVERLAY_MESSAGE_MAX).toBe(120);
    expect(html).not.toContain("data-ov-message");
    expect(html).not.toContain('type="submit"');
    // The banner keeps its background.
    expect(html.match(/<input/g)).toHaveLength(1);
    expect(html).toContain("data-props-background");
    expect(settings("poll")).not.toContain("data-props-results");
  });

  it("puts the live controls of the layer first in the body, before its settings", () => {
    const html: string = settings("poll", { live: createElement("p", { "data-live-stub": true }, "Live") });
    const body: string = html.slice(html.indexOf('class="ov-props-body"'));
    // The picker of the poll, then the live controls, then the settings of the layer.
    expect(body).toMatch(/^class="ov-props-body"><div class="[^"]*"/);
    expect(html.indexOf('role="combobox"')).toBeLessThan(html.indexOf("data-live-stub"));
    expect(html.indexOf("data-props-show")).toBeLessThan(html.indexOf("data-live-stub"));
    expect(html.indexOf("data-live-stub")).toBeLessThan(html.indexOf("data-props-background"));
  });

  it("gives Up next and the support banner no settings of their own", () => {
    for (const layer of ["next", "support"] as const) {
      const html: string = settings(layer);
      expect(html).not.toContain('role="combobox"');
      // The background. The QR code and the state on stream are buttons.
      expect(html.match(/<input/g)).toHaveLength(1);
      expect(html).toContain("data-props-show");
      expect(html).toContain("data-props-qr");
    }
  });

  it("offers the QR code toggle on each content layer with a page, with the saved value", () => {
    const next: string = settings("next", { layers: withItem("next", { qr: true }) });
    expect(next).toMatch(
      /<button type="button" class="icon-button" aria-label="Show QR code" title="Show QR code" aria-pressed="true" data-props-qr="true">/,
    );
    expect(next).not.toContain("Viewers scan it with a phone");
    for (const layer of ["poll", "topic", "next", "card", "support"] as const)
      expect(settings(layer), layer).toMatch(/aria-pressed="(?:true|false)" data-props-qr="true"/);
    // No page to open: the message banner, the chat and the characters.
    for (const layer of ["message", "chat", "characters"] as const)
      expect(settings(layer), layer).not.toContain("data-props-qr");
  });

  it("shows the background of a content layer and of the chat as a range with its value", () => {
    const poll: string = settings("poll", { layers: withItem("poll", { backgroundOpacity: 45 }) });
    expect(poll).toMatch(
      /<input id="[^"]+" type="range" min="0" max="100" step="5" aria-valuetext="45%"[^>]* value="45"\/>/,
    );
    expect(poll).toContain(">Background</label>");
    expect(poll).toContain('aria-hidden="true" data-props-range-value="true">45%</span>');
    const chat: string = settings("chat", { layers: { ...placed, chat: { ...placed.chat, backgroundOpacity: 0 } } });
    expect(chat).toContain(">Message background</label>");
    expect(chat).toContain('aria-valuetext="0%"');
  });

  it("keeps the chat settings on the chat layer", () => {
    const html: string = settings("chat");
    expect(html).toContain(
      'data-props-commands="true" checked=""/><span>Hide commands</span><code class="ov-props-chip">!jump</code><code class="ov-props-chip">!dig</code></label>',
    );
    expect(html).not.toContain("Messages that start with !");
    const shown: OverlayLayers = { ...placed, chat: { ...placed.chat, hideCommands: false } };
    expect(settings("chat", { layers: shown })).toContain('data-props-commands="true"/>');
    expect(html).not.toContain("Connect channels");
    expect(settings("poll")).not.toContain("data-props-commands");
  });

  it("keeps the characters settings on the characters layer, without a test button of their own", () => {
    const off: string = settings("characters");
    expect(off).not.toContain("Each viewer who chats gets a character.");
    expect(off).toMatch(/<button type="button" class="small-button ov-props-fill" aria-pressed="false" data-props-fill="true">.*Fill the screen<\/button>/);
    expect(off).toContain("data-characters-timeout");
    expect(off).toMatch(/>Maximum characters on screen<\/label><input id="[^"]+" type="text" inputMode="numeric"/);
    expect(off).toMatch(/aria-describedby="[^"]+" data-characters-max="true" value="40"\/>/);
    expect(off).toContain("A whole number from 5 to 40. Saved when you leave the field or press Enter.");
    const lowered: string = settings("characters", {
      layers: { ...placed, characters: { ...placed.characters, max: 12 } },
    });
    expect(lowered).toMatch(/data-characters-max="true" value="12"\/>/);
    expect(off).toMatch(
      /<button type="button" aria-disabled="true" aria-describedby="[^"]+" data-characters-pause="true">Pause</,
    );
    expect(off).toContain("data-characters-needs-layer");
    expect(off).toContain("Show the layer on stream to see the characters here.");
    expect(off).not.toContain("data-characters-test-toggle");
    expect(off).not.toMatch(/Start (characters )?test/);
    const on: string = settings("characters", { characters: playground({ enabled: true, paused: true }) });
    expect(on).toMatch(/<button type="button" aria-disabled="false" data-characters-pause="true">Resume</);
    expect(on).toContain("data-characters-paused");
    expect(on).not.toContain("data-characters-needs-layer");
    const errors: string = settings("characters", {
      characters: playground({ off: true, statusError: "No answer", busy: true, enabled: true }),
    });
    expect(errors).toContain("Characters are off on this server.");
    expect(errors).toContain("Cannot read the state of the playground: No answer");
    expect(errors).toMatch(/aria-disabled="true" data-characters-reset="true"/);
  });

  it("starts and stops a bridge round, and says how it goes", () => {
    const idle: string = settings("characters", { characters: playground({ enabled: true }) });
    expect(idle).toMatch(
      /<button type="button" aria-disabled="false" data-characters-round="true">Start bridge round</,
    );
    expect(idle).not.toContain("data-characters-round-state");
    const running: string = settings("characters", {
      characters: playground({ enabled: true, round: { laid: 4, need: 13, seconds: 31, result: null } }),
    });
    expect(running).toContain(">Stop bridge round<");
    expect(running).toContain("Bridge round: 4 of 13 planks, 31 s left. Viewers type !build.");
    const won: string = settings("characters", {
      characters: playground({ enabled: true, round: { laid: 13, need: 13, seconds: 12, result: "won" } }),
    });
    expect(won).toContain(">Start bridge round<");
    expect(won).toContain("The viewers built the bridge: 13 of 13 planks.");
    const lost: string = settings("characters", {
      characters: playground({ enabled: true, round: { laid: 2, need: 13, seconds: 0, result: "lost" } }),
    });
    expect(lost).toContain("Time is up: 2 of 13 planks.");
  });
});

describe("the test control", () => {
  function test(options: { layersOn?: boolean; chatUntil?: number; characters?: Partial<CharactersControl> }): string {
    return renderToStaticMarkup(
      createElement(StudioTest, {
        chatUntil: options.chatUntil ?? 0,
        now: 1000,
        layersOn: options.layersOn ?? false,
        characters: playground(options.characters),
        onSaved: nothing,
      }),
    );
  }
  const status = (html: string): string | undefined => /data-test-status="true">([^<]*)</.exec(html)?.[1];
  /** The accessible name of the button. The button shows an icon only. */
  const label = (html: string): string | undefined => iconButtons(html)[0]?.name;
  const unavailable = (html: string): boolean => html.includes('aria-disabled="true"');
  /** The id of the text that describes the button. */
  const described = (html: string): string | undefined =>
    /aria-describedby="([^"]+)"/.exec(iconButtons(html)[0].more)?.[1];
  const HINT =
    "Shows sample data in each layer on stream for 60 seconds in OBS. Nothing goes to your channels. " +
    "Viewers see a TEST badge.";

  it("needs a layer on stream", () => {
    const html: string = test({});
    expect(label(html)).toBe("Start test");
    expect(unavailable(html)).toBe(true);
    expect(status(html)).toBe("Put a layer on stream to start the test.");
    // The button shows the play icon. The text is its description and its tooltip, and it does not show.
    const [button] = iconButtons(html);
    expect(button.content).toContain("icon-play");
    expect(button.title).toBe("Start test\nPut a layer on stream to start the test.");
    expect(button.more).not.toContain("data-running");
    expect(html).toContain(`<p class="sr-only" id="${described(html)}" data-test-status="true">`);
    // The news region is empty until the test starts or stops.
    expect(html).toContain('<p class="sr-only" aria-live="polite" data-test-news="true"></p>');
  });

  it("is available with a layer on stream, and tells what a start does", () => {
    for (const options of [{ layersOn: true }, { characters: { enabled: true } }]) {
      const html: string = test(options);
      expect(label(html)).toBe("Start test");
      expect(unavailable(html)).toBe(false);
      expect(status(html)).toBe(HINT);
    }
    // A paused playground resumes with the test.
    expect(status(test({ characters: { enabled: true, paused: true } }))).toBe(
      `${HINT} Starting the test resumes the playground.`,
    );
    expect(status(test({ layersOn: true, characters: { paused: true } }))).not.toContain("resumes");
  });

  it("ignores presses while a request of the playground runs", () => {
    expect(unavailable(test({ layersOn: true, characters: { busy: true } }))).toBe(true);
  });

  it("offers Stop and shows the time left as the circle of the icon", () => {
    const half: string = test({ layersOn: true, chatUntil: 31_000 });
    expect(label(half)).toBe("Stop test");
    expect(unavailable(half)).toBe(false);
    expect(status(half)).toBe("The test runs in OBS. 30 s left.");
    // A test that runs: the stop icon in the pressed colors and the name of the stop action. No text shows: the
    // circle of the icon is the time left, and half of the 60 seconds is half of the circle.
    const [stop] = iconButtons(half);
    expect(stop.content).toContain("icon-stop");
    expect(stop.title).toBe("Stop test\nThe test runs in OBS. 30 s left.");
    expect(half).toMatch(/data-test-ring="true"><circle[^>]*stroke-dashoffset="50"/);
    expect(test({ layersOn: true })).not.toContain("data-test-ring");
    expect(stop.more).toContain('data-running="true"');
    expect(stop.more).not.toContain("aria-pressed");
    expect(half).toContain(`<p class="sr-only" id="${described(half)}" data-test-status="true">`);
    // The characters test runs for the same time: the longer time left shows, and the circle is never more than full.
    const both: string = test({
      chatUntil: 31_000,
      characters: { enabled: true, testRunning: true, testLeft: 45_500 },
    });
    expect(status(both)).toBe("The test runs in OBS. 46 s left.");
    expect(both).toMatch(/data-test-ring="true"><circle[^>]*stroke-dashoffset="24.1/);
    // A test can stop also after its layer went off stream.
    expect(label(test({ characters: { testRunning: true, testLeft: 9_000 } }))).toBe("Stop test");
    expect(unavailable(test({ characters: { testRunning: true, testLeft: 9_000 } }))).toBe(false);
    // Another tab started the characters test: its end is not known here.
    expect(status(test({ characters: { enabled: true, testRunning: true } }))).toBe("The test runs in OBS.");
  });
});

describe("layer palette and layout grid", () => {
  const grid: RefObject<LayoutGridHandle | null> = { current: null };

  function palette(
    selected: GridLayer | null,
    drop: "ready" | "over" | null = null,
    more: { locked?: boolean; summaries?: Partial<Record<GridLayer, string>> } = {},
  ): string {
    return renderToStaticMarkup(
      createElement(LayerPalette, {
        placed: ["chat", "poll"],
        selected,
        locked: more.locked ?? false,
        summaries: more.summaries ?? {},
        grid,
        onSelect: nothing,
        drop,
      }),
    );
  }

  it("has the layers in one row without groups, each layer of the grid one time", () => {
    const html: string = palette(null);
    expect(html).not.toContain("<details");
    expect(html).not.toContain("data-comp-group");
    const shown: string[] = [...html.matchAll(/data-comp-layer="([a-z]+)"/g)].map(
      (match: RegExpMatchArray): string => match[1],
    );
    expect(shown).toEqual(BAND_LAYERS);
    expect([...BAND_LAYERS].sort()).toEqual([...GRID_LAYERS].sort());
    expect(new Set(BAND_LAYERS).size).toBe(BAND_LAYERS.length);
    // The layers that the owner runs during a stream come first.
    expect(BAND_LAYERS.slice(0, 5)).toEqual(["poll", "topic", "message", "alerts", "goal"]);
    // The band has no visible title: its name is for a screen reader.
    expect(html).toMatch(
      /^<fieldset class="ov-palette" data-comp-palette="true"><legend class="sr-only">Layers · one of each<\/legend>/,
    );
    // The text about the chips does not show. It is the description of each chip for a screen reader.
    const hint: string | undefined = /<p hidden="" id="([^"]+)" data-comp-palette-hint="true">Select a layer to/.exec(
      html,
    )?.[1];
    expect(hint).toBeDefined();
    expect(html.match(new RegExp(`class="ov-palette-chip"[^>]* aria-describedby="${hint}"`, "g"))).toHaveLength(11);
  });

  it("shows a dot and the live state on a placed chip, and a plus sign on a chip that is off the grid", () => {
    const html: string = palette(null, null, { summaries: { poll: "12 votes", topic: "On air" } });
    const chip = (layer: GridLayer): string =>
      new RegExp(`<button[^>]*data-comp-layer="${layer}"[^>]*>.*?</button>`, "s").exec(html)?.[0] ?? "";
    expect(chip("poll")).toContain('<span class="ov-palette-dot" aria-hidden="true"></span>');
    expect(chip("poll")).toContain('<span class="sr-only">Placed</span>');
    expect(chip("poll")).toContain('<span class="ov-palette-summary" data-comp-summary="true">12 votes</span>');
    // A placed layer without a live state shows its name only.
    expect(chip("chat")).toContain("ov-palette-dot");
    expect(chip("chat")).not.toContain("data-comp-summary");
    // A layer that is off the grid shows no state.
    expect(chip("topic")).toContain('<span aria-hidden="true">+</span>');
    expect(chip("topic")).not.toContain("data-comp-summary");
    expect(chip("topic")).not.toContain("Placed");
  });

  it("adds no layer while the layout is locked, and still selects a placed layer", () => {
    const html: string = palette("poll", null, { locked: true });
    const off: string[] = [...html.matchAll(/<button[^>]*data-comp-layer="([a-z]+)"[^>]* disabled=""/g)].map(
      (match: RegExpMatchArray): string => match[1],
    );
    expect(off).toEqual(BAND_LAYERS.filter((layer: GridLayer): boolean => layer !== "chat" && layer !== "poll"));
    expect(html).toMatch(/data-comp-layer="poll" data-placed="true" aria-pressed="true"/);
    expect(palette(null)).not.toContain('disabled=""');
  });

  it("marks the selected chip and shows the drop place while a layer is carried", () => {
    expect(palette(null)).toContain("Layers · one of each");
    expect(palette(null)).not.toContain('aria-pressed="true"');
    const selected: string = palette("poll");
    expect(selected).toMatch(/data-comp-layer="poll" data-placed="true" aria-pressed="true"/);
    expect(selected).toMatch(/data-comp-layer="chat" data-placed="true" aria-pressed="false"/);
    // A selection that is off the grid marks no chip.
    expect(palette("topic")).not.toContain('aria-pressed="true"');
    expect(palette(null)).not.toContain("data-comp-palette-drop");
    expect(palette(null, "ready")).toMatch(/data-drop="ready".*Drop here to remove/);
    expect(palette(null, "over")).toContain('data-drop="over"');
  });

  function layout(layers: OverlayLayers, selected: GridLayer | null, locked: boolean = false): string {
    return renderToStaticMarkup(
      createElement(LayoutGrid, {
        layers,
        scene,
        background: "checker",
        feed: null,
        testUntil: 0,
        serverOffset: 0,
        locked,
        selected,
        onSelect: nothing,
        onPlace: nothing,
        onRemove: nothing,
        removeZone: { current: null },
        onRemoveDrop: nothing,
      }),
    );
  }

  it("shows a locked grid without its lines and without handles, and keeps the selection", () => {
    const open: string = layout(placed, "poll");
    const locked: string = layout(placed, "poll", true);
    expect(open).not.toContain("data-locked");
    expect(locked).toMatch(/^<section class="ov-frame ov-comp-frame"[^>]* data-locked="true"/);
    expect(locked).toMatch(/data-grid-box="poll" data-selected="true"/);
    expect(locked).not.toContain("data-grid-handle");
    // The picture of the stream is the same.
    expect(locked).toContain('class="ov-layer" data-layer="poll"');
    expect(t("overlay.grid.locked")).toBe("The layout is locked. Turn off “Lock the layout” to change it.");
  });

  it("draws a box for each layer on the grid, with handles on the selected one", () => {
    const html: string = layout(placed, "poll");
    expect([...html.matchAll(/data-grid-box="([a-z]+)"/g)].map((match: RegExpMatchArray): string => match[1])).toEqual([
      "chat",
      "poll",
    ]);
    expect(html).toMatch(/data-grid-box="poll" data-selected="true"/);
    expect(html).toContain("Poll · 1320 × 840");
    // Seven handles, and the X that takes the layer off the grid in the eighth corner.
    expect(html.match(/data-grid-handle=/g)).toHaveLength(7);
    expect(html).not.toContain('data-grid-handle="ne"');
    expect(html).toMatch(/<button type="button" class="ov-grid-remove"[^>]*aria-label="Remove Poll from the layout"[^>]*data-grid-remove="poll"/);
    expect(layout(placed, "poll", true)).not.toContain("data-grid-remove");
    expect(layout(placed, null)).not.toContain("data-grid-remove");
    // No selection, or a selected layer that is off this grid: no handles.
    expect(layout(placed, null)).not.toContain("data-grid-handle");
    expect(layout(placed, "topic")).not.toContain("data-selected");
    expect(layout({ ...placed, orientation: "vertical" }, "poll")).not.toContain("data-grid-box");
    expect(layout(placed, "poll")).toContain('data-background="checker"');
    // A low box has its name and size outside, below it: the goal at its minimum size keeps its title in view.
    const goal = {
      ...placed.cells.horizontal,
      goal: { c: 24, r: 14, w: 8, h: 2 },
      alerts: { c: 10, r: 14, w: 8, h: 3 },
    };
    const low: string = layout({ ...placed, cells: { ...placed.cells, horizontal: goal } }, "goal");
    expect(low).toMatch(/data-grid-box="goal" data-selected="true"[^>]* data-tag="below"/);
    expect(low).toMatch(/data-grid-box="alerts"[^>]* style=/);
    expect(low).not.toMatch(/data-grid-box="alerts"[^>]* data-tag=/);
    expect(low).toContain("Goal · 480 × 120");
  });

  it("describes the grid for a screen reader with a hidden text, outside the closed help", () => {
    const html: string = layout(placed, null);
    const id: string | undefined = /data-comp-grid="true"[^>]* aria-describedby="([^"]+)"/.exec(html)?.[1];
    expect(id).toBeDefined();
    // The description is not in a details element, so it does not depend on the state of the help.
    expect(html).not.toContain("<details");
    expect(html).toContain(
      `<p hidden="" id="${id}" data-comp-grid-keys="true">Select a placed layer to show its handles. Drag the layer ` +
        "to move it. Drag a handle to resize it. Drag the layer onto the row of layers to remove it. " +
        "Keyboard: arrow keys move the cursor, Space or Enter picks up and puts down a layer, Shift + arrow moves " +
        "the selected layer one cell, Alt + arrow resizes it one cell from its bottom-right corner, Delete or " +
        "Backspace removes the selected layer, Escape cancels.</p>",
    );
  });

  it("keeps the help for the grid in a closed details element: add, move, resize, remove, keys and sizes", () => {
    const help = (orientation: Orientation): string => renderToStaticMarkup(createElement(GridHelp, { orientation }));
    const html: string = help("horizontal");
    expect(html).toMatch(/^<details class="[^"]*" data-comp-help="true"><summary>How the grid works<\/summary>/);
    expect(html).not.toMatch(/^<details[^>]* open/);
    const texts: string[] = [...html.matchAll(/<p>(.*?)<\/p>/g)].map((match: RegExpMatchArray): string => match[1]);
    expect(texts).toHaveLength(4);
    expect(texts[0]).toBe(
      "In the row of layers above the grid, select a layer to add it at the first free place. Or drag it onto the " +
        "grid.",
    );
    expect(texts[1]).toContain("Drag the layer to move it. Drag a handle to resize it.");
    expect(texts[1]).toContain("to remove it.");
    expect(texts[2]).toMatch(/^Keyboard: arrow keys move the cursor, .* Escape cancels\.$/);
    expect(texts[3]).toBe(
      'A cell is 60 × 60 pixels. <span data-comp-frame-size="true">Set the OBS browser source to 1920 × 1080 for ' +
        "this orientation.</span>",
    );
    expect(help("vertical")).toContain("Set the OBS browser source to 1080 × 1920 for this orientation.");
  });
});

describe("overlay source fallbacks", () => {
  it("uses an explicitly chosen poll, otherwise finds the newest open poll before falling back to a closed one", () => {
    const closed: OverlayPoll = poll("closed", { revealed: true });
    const expired: OverlayPoll = poll("expired", { endsAt: 999 });
    const active: OverlayPoll = poll("active", { endsAt: 1001 });
    expect(overlayPoll({ type: "auto", ref: null }, [closed, expired, active], 1000)).toBe(active);
    expect(overlayPoll({ type: "auto", ref: null }, [closed, expired], 1000)).toBe(closed);
    expect(overlayPoll({ type: "poll", ref: "expired" }, [closed, expired, active], 1000)).toBe(expired);
    expect(overlayPoll({ type: "poll", ref: "deleted" }, [closed], 1000)).toBeUndefined();
    expect(overlayPoll({ type: "message", ref: null }, [active], 1000)).toBeUndefined();
  });

  it("renders deleted references transparently instead of silently selecting another item", () => {
    for (const type of ["topic", "card", "next"] as const) {
      expect(stage({ type, ref: "deleted" })).not.toContain("<article");
    }
    expect(stage({ type: "poll", ref: "deleted" })).toContain("Waiting for the next poll");
    expect(stage({ type: "auto", ref: null })).toContain("Waiting for the next poll");
    // The content of a layer has no position or size class: its cell places it.
    expect(stage({ type: "next", ref: null })).toBe('<div class="ov-stage" data-overlay-type="next"></div>');
  });

  it.each([
    ["tab:topics", "stream.example.test/@host"],
    ["https://discord.gg/host", "discord.gg/host"],
    [null, "Join us"],
  ])("renders a community card target %s", (target: string | null, shown: string) => {
    const card: OverlayData["cards"][number] = {
      id: "card",
      icon: null,
      title: "Community",
      body: "Welcome",
      label: "Join us",
      target,
    };
    const html: string = stage({ type: "card", ref: null }, { data: { ...data, cards: [card] } });
    expect(html).toContain("Community");
    expect(html).toContain(shown);
    expect(stage({ type: "card", ref: "deleted" }, { data: { ...data, cards: [card] } })).not.toContain("<article");
    expect(
      stage({ type: "card", ref: "card" }, { data: { ...data, cards: [{ ...card, label: null }] } }),
    ).not.toContain('class="ov-cta"');
  });

  describe("the QR code", () => {
    const page = "https://stream.example.test/@host";
    const link = { kind: "kofi", label: null, url: "https://ko-fi.com/host" } as const;
    const card: OverlayData["cards"][number] = {
      id: "c1",
      icon: null,
      title: "Rules",
      body: "",
      label: null,
      target: null,
    };
    const full: OverlayScene = {
      ...scene,
      polls: [poll("closed", { revealed: true }), poll("open"), poll("viewer", { byOwner: false })],
      data: { ...populated, cards: [card], next: { title: "Next stream", startsAt: 5000 }, support: link },
    };

    it("links each layer to the public page of its item", () => {
      expect(qrTarget(full, { type: "poll", ref: "viewer" })).toBe(`${page}?view=polls&entry=viewer`);
      // The automatic poll: the poll that the layer shows.
      expect(qrTarget(full, { type: "auto", ref: null })).toBe(`${page}?view=polls&entry=open`);
      expect(qrTarget(full, { type: "topic", ref: "topic" })).toBe(`${page}?view=topics&entry=topic`);
      expect(qrTarget(full, { type: "next", ref: null })).toBe(`${page}?view=schedule`);
      expect(qrTarget(full, { type: "card", ref: null })).toBe(`${page}?view=community`);
      expect(qrTarget(full, { type: "card", ref: "c1" })).toBe(`${page}?view=community`);
      expect(qrTarget(full, { type: "support", ref: null })).toBe("https://ko-fi.com/host");
      // The support banner without a link opens the page.
      expect(qrTarget(scene, { type: "support", ref: null })).toBe(page);
      // The origin comes from the scene, with or without a slash at its end.
      expect(qrTarget({ ...full, origin: "http://localhost:5173/" }, { type: "next", ref: null })).toBe(
        "http://localhost:5173/@host?view=schedule",
      );
    });

    it("has no link for a layer with nothing to show, and never for the message banner", () => {
      expect(qrTarget(scene, { type: "auto", ref: null })).toBeNull();
      expect(qrTarget(full, { type: "poll", ref: "deleted" })).toBeNull();
      expect(qrTarget(full, { type: "topic", ref: "deleted" })).toBeNull();
      expect(qrTarget(full, { type: "topic", ref: null })).toBeNull();
      expect(qrTarget(scene, { type: "next", ref: null })).toBeNull();
      expect(qrTarget(full, { type: "card", ref: "deleted" })).toBeNull();
      expect(qrTarget(scene, { type: "card", ref: null })).toBeNull();
      expect(qrTarget(full, { type: "message", ref: null })).toBeNull();
    });

    it("sizes the code from the card height, inside the limits", () => {
      // 22% of the height, at least the minimum, at most 30% of the width.
      expect(qrSide(1200, 517)).toBe(114);
      expect(qrSide(1200, 200)).toBe(QR_MIN);
      expect(qrSide(480, 2000)).toBe(144);
      // A very narrow card keeps the minimum, so a phone can still read the code.
      expect(qrSide(200, 2000)).toBe(QR_MIN);
    });

    it("draws the code as an SVG picture with a name, the same for the same link", () => {
      const html: string = renderToStaticMarkup(createElement(QrCode, { url: `${page}?view=schedule` }));
      expect(html).toMatch(
        new RegExp(
          `^<img class="ov-qr" src="data:image/svg\\+xml,[^"]+" alt="QR code: open on your phone" ` +
            `style="width:${QR_MIN}px;height:${QR_MIN}px" data-overlay-qr="${page}\\?view=schedule"/>$`,
        ),
      );
      const svg: string = decodeURIComponent(/src="data:image\/svg\+xml,([^"]+)"/.exec(html)?.[1] ?? "");
      // Version 3 (29 modules) with a quiet zone of 2 modules on each side: dark modules on the light plate.
      expect(svg).toMatch(
        /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 33 33"><rect fill="#f7edcf" width="33" height="33"\/><path fill="#0b2228" d="M2,2h1v1h-1z/,
      );
      expect(renderToStaticMarkup(createElement(QrCode, { url: `${page}?view=schedule` }))).toBe(html);
      expect(renderToStaticMarkup(createElement(QrCode, { url: page }))).not.toBe(html);
    });

    it("shows the code inside the card of each layer with the setting on, and not with it off", () => {
      const sources: readonly ContentSource[] = [
        { type: "auto", ref: null },
        { type: "poll", ref: "open" },
        { type: "topic", ref: "topic" },
        { type: "next", ref: null },
        { type: "card", ref: null },
        { type: "support", ref: null },
      ];
      for (const source of sources) {
        const on: string = stage(source, full, true);
        const link: string = (qrTarget(full, source) ?? "").replaceAll("&", "&amp;");
        // The code is the first part of the card, and the text fills the rest. A poll has the code beside its
        // question, in the head of the card.
        if (source.type === "auto" || source.type === "poll") {
          expect(on, source.type).toMatch(/<div class="ov-poll-head"><h1>[^<]+<\/h1><img class="ov-qr"/);
          expect(on, source.type).toContain(`data-overlay-qr="${link}"/></div><div class="poll-choices`);
        } else {
          expect(on, source.type).toMatch(/<article [^>]*><div class="ov-qr-row"><img class="ov-qr"/);
          expect(on, source.type).toContain(`data-overlay-qr="${link}"/><div class="ov-qr-text">`);
        }
        expect(on.match(/class="ov-qr"/g), source.type).toHaveLength(1);
        const off: string = stage(source, full);
        expect(off, source.type).toContain("<article");
        expect(off, source.type).not.toContain("ov-qr");
      }
    });

    it("gives long option names wide bars: a row for each of up to three, else two columns", () => {
      expect(optionColumns(["Yes", "No"])).toBeUndefined();
      expect(optionColumns(["Twelve chars", "No"])).toBeUndefined();
      expect(optionColumns(["Thirteen chars", "No"])).toBe(1);
      expect(optionColumns(["A long option name", "b", "c"])).toBe(1);
      expect(optionColumns(["A long option name", "b", "c", "d"])).toBe(2);
    });

    it("shows no code for the message banner or for a layer with nothing to show", () => {
      expect(stage({ type: "message", ref: null }, full, true)).not.toContain("ov-qr");
      expect(stage({ type: "auto", ref: null }, scene, true)).toBe(
        '<div class="ov-stage" data-overlay-type="auto"><div class="overlay-empty">Waiting for the next poll</div></div>',
      );
      expect(stage({ type: "card", ref: "deleted" }, full, true)).toBe(
        '<div class="ov-stage" data-overlay-type="card"></div>',
      );
      expect(stage({ type: "topic", ref: "deleted" }, full, true)).not.toContain("ov-qr");
      expect(stage({ type: "next", ref: null }, scene, true)).not.toContain("ov-qr");
    });

    it("shows the code on a Mash Battle card", () => {
      const battle: OverlayPoll = poll("battle", {
        kind: "mash",
        mash: {
          durationS: 30,
          phase: "live",
          startsAt: 0,
          endsAt: 30_000,
          winner: null,
          totals: [1, 2],
          players: 2,
          assisted: 0,
        },
      });
      const html: string = stage({ type: "poll", ref: "battle" }, { ...full, polls: [battle] }, true);
      expect(html).toContain('data-overlay-mash="live"><div class="ov-qr-row"><img class="ov-qr"');
      expect(html).toContain(`data-overlay-qr="${page}?view=polls&amp;entry=battle"`);
    });
  });

  it("shows support and message setup hints until content has been saved", () => {
    expect(stage({ type: "support", ref: null })).toContain("<span>add a link</span>");
    const link = { kind: "kofi", label: null, url: "https://ko-fi.com/host" } as const;
    expect(stage({ type: "support", ref: null }, { data: { ...data, support: link } })).toContain(
      "<span>ko-fi.com/host</span>",
    );
    // A banner without a text, or after its time, shows nothing on stream. Only the studio marks its place.
    const empty: Partial<OverlayScene> = { overlay: { ...state, message: "" } };
    const ended: Partial<OverlayScene> = { overlay: { ...state, message: "Back soon", messageUntil: scene.now } };
    for (const override of [empty, ended]) {
      expect(stage({ type: "message", ref: null }, override)).toBe('<div class="ov-stage" data-overlay-type="message"></div>');
      const studio: string = renderToStaticMarkup(
        createElement(OverlayStage, { scene: { ...scene, ...override }, source: { type: "message", ref: null }, qr: false, hints: true }),
      );
      expect(studio).toContain("Message banner: nothing on stream</p>");
      expect(studio).toContain('class="ov-message-off" data-message-off="true"');
      expect(studio).not.toContain("ov-card");
    }
    const running: Partial<OverlayScene> = { overlay: { ...state, message: "Back soon", messageUntil: scene.now + 1 } };
    expect(stage({ type: "message", ref: null }, running)).toContain("Back soon");
    expect(
      stage({ type: "message", ref: null }, { overlay: { ...state, message: "Back soon", messageStyle: "hype" } }),
    ).toContain("style-hype");
  });

  it("renders a transparent characters canvas at the cell's design dimensions before a feed is available", () => {
    const html: string = renderToStaticMarkup(
      createElement(CharactersSlot, {
        feed: null,
        rect: { x: 0, y: 0, w: 720, h: 240 },
      }),
    );
    expect(html).toMatch(/^<div aria-hidden="true"[^>]*><canvas class="characters-layer" width="720" height="240"/);
    // A playground of a different size than the cell stays whole, at the bottom of the cell: the other output.
    expect(html).toContain("object-fit:contain;object-position:50% 100%");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<button");
  });

  it("keeps long chat names intact at grapheme boundaries and renders unsafe emotes as text", () => {
    const family: string = "👨‍👩‍👧‍👦";
    expect(shortName(family.repeat(21))).toBe(`${family.repeat(19)}…`);
    const row: ChatRow = {
      id: "chat-1",
      seq: 1,
      platform: "twitch",
      userId: "viewer",
      name: family.repeat(21),
      badges: [],
      fragments: [
        { type: "emote", id: "unsafe", name: "Unsafe emote", url: "https://untrusted.example.test/emote.png" },
      ],
      truncated: false,
      receivedAt: 1000,
      shownAt: 1000,
      phase: "shown",
      phaseAt: 1000,
      animate: false,
      command: false,
    };
    const html: string = renderToStaticMarkup(
      createElement(ChatLayer, {
        chat: { rows: [row], epoch: 0, at: 1000 },
        className: "editor-chat",
      }),
    );
    expect(html).toContain('class="wl-chat editor-chat"');
    expect(html).toContain(`${family.repeat(19)}…`);
    expect(html).toContain("Unsafe emote");
    expect(html).not.toContain("<img");
    // Without a message background setting the card is as before: full opacity and no text outline.
    expect(html).toContain("--wl-bg:1");
    expect(html).not.toContain("data-outline");
  });

  it("puts the message background on the chat root and outlines the text only below 50 percent", () => {
    const chat = { rows: [], epoch: 0, at: 1000 };
    const render = (backgroundOpacity: number): string =>
      renderToStaticMarkup(createElement(ChatLayer, { chat, backgroundOpacity }));
    expect(chatStyle(60)).toMatchObject({ "--wl-bg": "0.6", "--wl-card": "rgba(8, 43, 46, 0.9)" });
    expect(render(100)).toMatch(/^<ol class="wl-chat" style="[^"]*--wl-bg:1"/);
    expect(render(60)).toContain("--wl-bg:0.6");
    expect(render(50)).not.toContain("data-outline");
    expect(render(45)).toMatch(/--wl-bg:0\.45"[^>]* data-outline="true"/);
    expect(render(0)).toMatch(/--wl-bg:0"[^>]* data-outline="true"/);
  });
});

describe("layers in the composition", () => {
  const layers: OverlayLayers = {
    ...DEFAULT_LAYERS,
    chat: { ...DEFAULT_LAYERS.chat, enabled: true },
    items: {
      ...DEFAULT_LAYERS.items,
      topic: { ...DEFAULT_LAYERS.items.topic, ref: "topic", backgroundOpacity: 40 },
      message: { ...DEFAULT_LAYERS.items.message, backgroundOpacity: 0 },
      support: { ...DEFAULT_LAYERS.items.support, enabled: false },
    },
    cells: {
      horizontal: {
        ...emptyCells(),
        chat: { c: 0, r: 0, w: 10, h: 14 },
        characters: { c: 0, r: 14, w: 32, h: 4 },
        poll: { c: 16, r: 0, w: 16, h: 6 },
        topic: { c: 10, r: 0, w: 6, h: 6 },
        message: { c: 10, r: 6, w: 8, h: 4 },
        support: { c: 18, r: 6, w: 8, h: 4 },
      },
      vertical: emptyCells(),
    },
  };
  const topic: OverlayData["topics"][number] = {
    id: "topic",
    title: "Speedrun night",
    category: "games",
    author: "Viewer",
    avatar: null,
    avatarPreset: null,
    likes: 3,
  };
  const shown: OverlayScene = { ...scene, polls: [poll("Open poll")], data: { ...data, topics: [topic] } };

  function composition(value: OverlayLayers, only: OverlayLayer | null = null): string {
    return renderToStaticMarkup(createElement(OverlayComposition, { scene: shown, layers: value, only, feed: null }));
  }

  function boxes(html: string): string[] {
    return [
      ...html.matchAll(/<div class="ov-layer" data-layer="([a-z]+)"(?: data-alone="true")? style="([^"]*)"/g),
    ].map((match: RegExpMatchArray): string => `${match[1]} ${match[2]}`);
  }

  it("shows each layer on stream in its cell, with its source and its card background", () => {
    const html: string = composition(layers);
    expect(boxes(html)).toEqual([
      "poll left:50%;top:0%;width:50%;height:33.33333333333333%;--ov-bg:1",
      "topic left:31.25%;top:0%;width:18.75%;height:33.33333333333333%;--ov-bg:0.4",
      "message left:31.25%;top:33.33333333333333%;width:25%;height:22.22222222222222%;--ov-bg:0",
      "chat left:0%;top:0%;width:31.25%;height:77.77777777777779%",
    ]);
    // A poll layer without a ref shows the latest active poll. Each cell centres its content.
    expect(html).toContain('<div class="ov-fit"><div class="ov-stage" data-overlay-type="auto">');
    expect(html).toContain('data-overlay-poll="Open poll"');
    expect(html).toContain('data-overlay-type="topic"');
    expect(html).toContain("Speedrun night");
    expect(html).toContain("Draft message");
    // A layer that is off stays out: the support banner and the characters. Nothing shows outside a layer box.
    expect(html).not.toContain('data-layer="support"');
    expect(html).not.toContain('data-layer="characters"');
    expect(html).not.toMatch(/<div class="ov-composition"><div class="ov-stage/);
  });

  it("gives each content layer its QR code setting: the poll by default, never the message banner", () => {
    const codes = (html: string): string[] =>
      [...html.matchAll(/data-overlay-qr="([^"]+)"/g)].map((match: RegExpMatchArray): string => match[1]);
    expect(codes(composition(layers))).toEqual(["https://stream.example.test/@host?view=polls&amp;entry=Open+poll"]);
    const all: OverlayLayers = {
      ...layers,
      items: {
        ...layers.items,
        poll: { ...layers.items.poll, qr: false },
        topic: { ...layers.items.topic, qr: true },
        message: { ...layers.items.message, qr: true },
      },
    };
    expect(codes(composition(all))).toEqual(["https://stream.example.test/@host?view=topics&amp;entry=topic"]);
  });

  it("shows nothing for layers without a cell in the selected orientation", () => {
    expect(composition({ ...layers, orientation: "vertical" })).toBe('<div class="ov-composition"></div>');
    expect(composition(DEFAULT_LAYERS)).toBe('<div class="ov-composition"></div>');
    // On without a cell, and a cell while off, are both off stream.
    const noCell: OverlayLayers = { ...layers, cells: { ...layers.cells, horizontal: emptyCells() } };
    expect(composition(noCell)).toBe('<div class="ov-composition"></div>');
    expect(composition({ ...layers, chat: { ...layers.chat, enabled: false } })).not.toContain('data-layer="chat"');
  });

  it("gives a message banner that shows nothing no box on stream, and its place in the studio", () => {
    const empty: OverlayScene = { ...shown, overlay: { ...shown.overlay, message: "" } };
    const ended: OverlayScene = { ...shown, overlay: { ...shown.overlay, messageUntil: shown.now } };
    for (const scene of [empty, ended]) {
      const stream: string = renderToStaticMarkup(
        createElement(OverlayComposition, { scene, layers, only: null, feed: null }),
      );
      expect(boxes(stream).map((box: string): string => box.split(" ")[0])).not.toContain("message");
      expect(boxes(stream).length).toBe(boxes(composition(layers)).length - 1);
      const studio: string = renderToStaticMarkup(
        createElement(OverlayComposition, { scene, layers, only: null, feed: null, hints: true }),
      );
      expect(boxes(studio).map((box: string): string => box.split(" ")[0])).toContain("message");
      expect(studio).toContain("data-message-off");
    }
  });

  it("shows one part alone for a per-layer source", () => {
    // The content layers stay at their cells in the frame.
    const content: string = composition(layers, "content");
    expect(content).toContain('data-overlay-only="content"');
    expect(boxes(content).map((box: string): string => box.split(" ")[0])).toEqual(["poll", "topic", "message"]);
    expect(boxes(content)[0]).toBe("poll left:50%;top:0%;width:50%;height:33.33333333333333%;--ov-bg:1");
    // The chat alone fills the page.
    expect(boxes(composition(layers, "chat"))).toEqual(["chat left:0;top:0;width:100%;height:100%"]);
    expect(composition(layers, "chat")).toContain('data-alone="true"');
    expect(composition(layers, "characters")).toBe('<div class="ov-composition" data-overlay-only="characters"></div>');
    const characters: OverlayLayers = { ...layers, characters: { ...layers.characters, enabled: true } };
    expect(boxes(composition(characters, "characters"))).toEqual(["characters left:0;top:0;width:100%;height:100%"]);
    expect(boxes(composition(characters))[0]).toMatch(/^characters left:0%;top:77\./);
  });

  it("shows the camera frame with a clear window, and the text of the window only in a preview", () => {
    const framed: OverlayLayers = {
      ...layers,
      camera: { ...DEFAULT_LAYERS.camera, enabled: true },
      cells: { ...layers.cells, horizontal: { ...layers.cells.horizontal, camera: { c: 20, r: 12, w: 12, h: 6 } } },
    };
    const html: string = composition(framed);
    expect(boxes(html).at(-2)).toBe("camera left:62.5%;top:66.66666666666666%;width:37.5%;height:33.33333333333333%");
    // The frame is an empty element: the window has no fill, no picture and no text on the overlay page.
    expect(html).toContain(
      '<div class="ov-camera" data-overlay-camera="plate" style="--ov-camera-border:16px;--ov-camera-radius:44px"></div>',
    );
    // The look, the thickness and the corner radius come from the settings of the frame.
    const glow: string = composition({ ...framed, camera: { enabled: true, style: "glow", border: 4, radius: 0 } });
    expect(glow).toContain('data-overlay-camera="glow" style="--ov-camera-border:4px;--ov-camera-radius:0px"');
    expect(html).not.toContain("Your OBS camera shows here");
    const preview: string = renderToStaticMarkup(
      createElement(OverlayComposition, { scene: shown, layers: framed, only: null, feed: null, hints: true }),
    );
    expect(preview).toContain('<p class="ov-camera-hint" data-camera-hint="true">Your OBS camera shows here</p>');
    // The frame goes with the content layers of a per-layer source, and not with the chat.
    expect(boxes(composition(framed, "content")).map((box: string): string => box.split(" ")[0])).toContain("camera");
    expect(composition(framed, "chat")).not.toContain("ov-camera");
    // Off, or without a cell, the frame does not show.
    expect(composition({ ...framed, camera: { ...DEFAULT_LAYERS.camera, enabled: false } })).not.toContain("ov-camera");
    expect(composition({ ...layers, camera: { ...DEFAULT_LAYERS.camera, enabled: true } })).not.toContain("ov-camera");
  });

  it("uses the design canvas for the composition and for the content layers alone", () => {
    expect(usesDesignCanvas(null)).toBe(true);
    expect(usesDesignCanvas("content")).toBe(true);
    expect(usesDesignCanvas("chat")).toBe(false);
    expect(usesDesignCanvas("characters")).toBe(false);
  });
});

describe("the channel cards", (): void => {
  type Connection = NonNullable<ChannelView["connection"]>;
  const active: Connection = {
    displayName: "Host",
    status: "active",
    code: null,
    connectedAt: 1,
    lastEventAt: null,
    updatedAt: 1,
  };
  const offered: ChannelView[] = [
    { platform: "twitch", available: true, connection: null, support: false, posting: "off", moderation: "off" },
    { platform: "youtube", available: true, connection: null, support: false, posting: "off", moderation: "off" },
    { platform: "kick", available: true, connection: null, support: false, posting: "off", moderation: "off" },
  ];
  /** A connected channel that reads support events, as after a connect of today. */
  function connected(platform: ChannelView["platform"], more: Partial<Connection> = {}): ChannelView {
    return {
      platform,
      available: true,
      connection: { ...active, ...more },
      support: true,
      posting: "off",
      moderation: "off",
    };
  }
  function section(channels: ChannelView[], stale: boolean = false): string {
    const Stub = createRoutesStub([
      {
        path: "/tools",
        Component: () =>
          createElement(ChannelsStep, {
            channels,
            stale,
            providers: ["google"],
            signInProvider: "google",
            result: null,
          }),
      },
    ]);
    return renderToStaticMarkup(createElement(Stub, { initialEntries: ["/tools"] }));
  }
  function cards(channels: ChannelView[]): string[] {
    return section(channels).split('<li class="ch-item"').slice(1);
  }
  /** The parts of a card in the order of the markup. */
  function parts(card: string): string[] {
    return [...card.matchAll(/class="(ch-[a-z]+)[" ]/g)].map((match: RegExpMatchArray): string => match[1]);
  }
  /** The status icon of a card: its state, its icon, whether it turns, and its words. */
  function status(card: string): { state: string; icon: string; turns: boolean; words: string } | null {
    const found: RegExpExecArray | null =
      /<span class="ch-state" data-state="([a-z_]+)" title="([^"]*)"><svg[^>]*class="([^"]*)"[^>]*>.*?<\/svg><span class="sr-only">([^<]*)<\/span><\/span>/.exec(
        card,
      );
    if (!found) return null;
    const [, state, title, classes, label] = found;
    // The tooltip and the text for a screen reader are the same words. The icon itself is hidden from it.
    expect(title).toBe(label);
    expect(classes).not.toBe("");
    expect(card).toMatch(/<span class="ch-state"[^>]*><svg[^>]*aria-hidden="true"/);
    const icon: string = classes.split(" ").find((name: string): boolean => /^icon-[a-z]/.test(name)) ?? "";
    return { state, icon, turns: classes.split(" ").includes("ch-turn"), words: label };
  }

  it("have the heading as the link target, and no disclosure around them", (): void => {
    const markup: string = section([connected("twitch"), ...offered.slice(1)]);
    expect(markup).toContain(
      '<section class="ov-step" aria-labelledby="channels-title" data-step="channels">' +
        '<h2 class="ov-step-title" id="channels-title" tabindex="-1">Connect channels</h2><div class="ch-panel">',
    );
    expect(markup).not.toContain("ch-details");
    expect(markup).not.toContain("data-channels-summary");
    // The only details are the closed notes at the bottom of each card.
    expect(markup.match(/<details/g)).toHaveLength(3);
    expect(markup.match(/<details class="ch-more">/g)).toHaveLength(3);
    expect(markup.match(/<li class="ch-item" data-channel="(twitch|youtube|kick)">/g)).toHaveLength(3);
  });

  it("have the platform and Connect on one line without a connection, then the closed notes", (): void => {
    const [twitch, youtube, kick] = cards(offered);
    for (const [card, name] of [
      [twitch, "Twitch"],
      [youtube, "YouTube"],
      [kick, "Kick"],
    ]) {
      expect(parts(card)).toEqual(["ch-head", "ch-pill", "ch-logo", "ch-more"]);
      expect(card).toMatch(
        new RegExp(
          `<div class="ch-head"><span class="ch-pill"><svg class="ch-logo"[^>]*>.*?</svg>` +
            `<span class="sr-only"> </span>${name}</span>` +
            `<button type="button" class="small-button" data-connect="true" aria-label="Connect ${name}">` +
            `<svg[^>]*icon-link[^>]*>.*?</svg>Connect</button></div>` +
            `<details class="ch-more"><summary>What is read and the limits</summary>`,
        ),
      );
      // Nothing else: no status, no second button, and no text in view.
      expect(card.match(/<button/g)).toHaveLength(1);
      expect(card).not.toContain("ch-state");
      expect(card).not.toMatch(/<p[ >]/);
      expect(card).not.toContain("<details open");
    }
  });

  it("keep what is read, the limits and the gaps in the closed notes, with the support events", (): void => {
    const [twitch, youtube, kick] = cards(offered);
    expect(twitch).toContain(
      "<ul><li>Chat starts as soon as the channel is connected.</li>" +
        "<li>Read: chat messages, message deletions, chat clears, bans and timeouts.</li>" +
        "<li>For alerts and goals: follows, subscriptions, gifted subscriptions, Bits and raids. " +
        "Twitch asks for permission to read your followers, your subscribers and Bits.</li>" +
        "<li>Twitch emotes show as images.</li>" +
        "<li>If Twitch stops sending events, reconnect the channel to resume.</li></ul>",
    );
    expect(youtube).toContain(
      "<ul><li>Chat starts when an overlay with your overlay link is open.</li>" +
        "<li>Read: chat messages, message deletions, bans and timeouts.</li>" +
        "<li>For alerts and goals: Super Chats, Super Stickers, memberships and gifted memberships.</li>" +
        "<li>YouTube emoji and member emoji show as images.</li>" +
        "<li>Each page can show about 5 hours of YouTube chat a day. If the channel data cannot be refreshed " +
        "for 30 days, the connection is removed.</li>" +
        "<li>YouTube does not report chat clears or unbans.</li>",
    );
    expect(kick).toContain(
      "<ul><li>Chat starts as soon as the channel is connected.</li>" +
        "<li>Read: chat messages, bans and timeouts.</li>" +
        "<li>For alerts and goals: follows, subscriptions, gifted subscriptions and KICKs.</li>" +
        "<li>Kick emotes show as their names, not as images.</li>" +
        "<li>Kick does not report message deletions, chat clears or unbans.</li></ul>",
    );
  });

  it("keep the YouTube terms sentence in the closed notes of the YouTube card until it is connected", (): void => {
    const [twitch, youtube, kick] = cards(offered);
    const terms: string =
      '<li><a class="text-link" href="https://www.youtube.com/t/terms">' +
      "By connecting YouTube, you agree to the YouTube Terms of Service.</a></li></ul></details>";
    expect(youtube).toContain(terms);
    expect(youtube.indexOf(terms)).toBeGreaterThan(youtube.indexOf("<details"));
    for (const card of [twitch, kick, ...cards([connected("youtube")])]) expect(card).not.toContain("Terms of Service");
  });

  it("have three lines with a connection: the platform and the account, two equal buttons, the closed notes", (): void => {
    const [twitch, youtube, kick] = cards([connected("twitch"), connected("youtube"), connected("kick")]);
    for (const [card, name] of [
      [twitch, "Twitch"],
      [youtube, "YouTube"],
      [kick, "Kick"],
    ]) {
      expect(parts(card)).toEqual([
        "ch-head",
        "ch-pill",
        "ch-logo",
        "ch-who",
        "ch-state",
        "ch-account",
        "ch-actions",
        "ch-more",
      ]);
      // Line 1: the platform at the left. At the right, the status icon and then the account name.
      expect(card).toMatch(
        new RegExp(
          `<div class="ch-head"><span class="ch-pill"><svg class="ch-logo"[^>]*>.*?</svg>` +
            `<span class="sr-only"> </span>${name}</span>` +
            `<span class="ch-who"><span class="ch-state"[^>]*>.*?</svg><span class="sr-only">[^<]+</span></span>` +
            `<span class="ch-account">Host</span></span></div>`,
        ),
      );
      // Line 2: Reconnect and then Disconnect, with the same text on each card and the platform in the name.
      expect(card).toMatch(
        new RegExp(
          `<div class="ch-actions">` +
            `<button type="button" data-connect="true" aria-label="Reconnect ${name}">` +
            `<svg[^>]*icon-refresh[^>]*>.*?</svg>Reconnect</button>` +
            `<button type="button" class="danger" data-disconnect="true" aria-label="Disconnect ${name}">` +
            `<svg[^>]*icon-close[^>]*>.*?</svg>Disconnect</button></div>` +
            `<details class="ch-more"><summary>What is read and the limits</summary>`,
        ),
      );
      expect(card.match(/<button/g)).toHaveLength(2);
      // The status is the icon alone: no line of text and no alert.
      expect(card).not.toMatch(/<p[ >]/);
      expect(card).not.toContain("<details open");
      expect(card).not.toContain('role="alert"');
      expect(card).not.toContain("Connected as");
    }
    const actions = (card: string, name: string): string =>
      (/<div class="ch-actions">.*?<\/div>/.exec(card)?.[0] ?? "").replaceAll(name, "");
    expect(actions(twitch, "Twitch")).toBe(actions(kick, "Kick"));
    expect(actions(twitch, "Twitch")).toBe(actions(youtube, "YouTube"));
  });

  it("show the status as an icon with a tooltip, and the same words as text for a screen reader", (): void => {
    const [healthy, revoked, refused] = cards([
      connected("twitch"),
      connected("youtube", { status: "needs_reauth", code: "authorization_revoked" }),
      connected("kick", { status: "error", code: "webhooks_rejected" }),
    ]);
    const [failed] = cards([connected("twitch", { status: "error", code: "subscribe_failed" })]);
    expect(status(healthy)).toEqual({
      state: "healthy",
      icon: "icon-success",
      turns: false,
      words: "Healthy. No chat event yet.",
    });
    // A problem that needs the owner.
    expect(status(revoked)).toEqual({
      state: "problem",
      icon: "icon-rejected",
      turns: false,
      words:
        "Access ended. Reconnect to keep receiving chat. Without a reconnect, this connection is removed after 7 days.",
    });
    expect(status(failed)).toEqual({
      state: "problem",
      icon: "icon-rejected",
      turns: false,
      words: "Chat events could not be set up. Reconnect to try again.",
    });
    // A problem that ends without the owner: the icon turns.
    expect(status(refused)).toEqual({
      state: "repairing",
      icon: "icon-sync",
      turns: true,
      words:
        "The feed cannot accept events from the platform right now. It checks again on its own: you do not need to reconnect.",
    });
    // The age of the last chat event waits for the clock of the viewer.
    const [aged] = cards([connected("kick", { lastEventAt: 5 })]);
    expect(status(aged)?.words).toBe("Healthy");
    // A used-up quota names its reset time in the time zone of the viewer, so its words wait too.
    const [quota] = cards([connected("youtube", { status: "error", code: "quota_exhausted" })]);
    expect(status(quota)).toEqual({ state: "repairing", icon: "icon-sync", turns: true, words: "Needs attention" });
  });

  it("ask the owner of a Twitch channel from before the support events to reconnect one time", (): void => {
    const [twitch, kick] = cards([
      { ...connected("twitch"), support: false },
      { ...connected("kick"), support: false },
    ]);
    expect(status(twitch)).toEqual({
      state: "support_missing",
      icon: "icon-rejected",
      turns: false,
      words: "Reconnect Twitch one time so alerts and goals can read follows, subscriptions and Bits.",
    });
    expect(status(kick)).toEqual({
      state: "support_missing",
      icon: "icon-rejected",
      turns: false,
      words: "Kick does not send the events for alerts and goals. Reconnect Kick to try again.",
    });
    // The card keeps its three lines: the state is the icon, and Reconnect is the fix.
    expect(parts(twitch)).toEqual([
      "ch-head",
      "ch-pill",
      "ch-logo",
      "ch-who",
      "ch-state",
      "ch-account",
      "ch-actions",
      "ch-more",
    ]);
    expect(twitch).toContain('aria-label="Reconnect Twitch"');
    expect(twitch).not.toContain('role="alert"');
    // No switch for support events on any card.
    expect(section([{ ...connected("twitch"), support: false }, connected("kick")])).not.toMatch(
      /type="checkbox"|data-support-switch/,
    );
  });

  it("give a platform that the site does not offer no Connect button, no status and no notes", (): void => {
    const [none, old] = cards([
      { platform: "twitch", available: false, connection: null, support: false, posting: "off", moderation: "off" },
      {
        platform: "kick",
        available: false,
        connection: { ...active, status: "error" },
        support: true,
        posting: "off",
        moderation: "off",
      },
    ]);
    for (const card of [none, old]) {
      expect(card).toContain('<p class="muted">This platform is not set up on this site yet.</p>');
      expect(card).not.toContain("<details");
      expect(card).not.toContain("ch-state");
      expect(card).not.toContain("data-connect");
    }
    expect(none).not.toContain("<button");
    // A connection that is left can still go.
    expect(old.match(/<button/g)).toHaveLength(1);
    expect(old).toContain('aria-label="Disconnect Kick"');
  });

  it("say that the status is old only while the reads fail", (): void => {
    expect(section(offered, true)).toContain(
      '<p class="muted" data-channels-stale="true">Status could not be refreshed. Next try in a moment.</p>',
    );
    expect(section(offered, false)).not.toContain("data-channels-stale");
  });
});

import { describe, expect, it } from "vitest";
import { ALERT_RULES, DEFAULT_RULES, type AlertRule, type AlertRules } from "../app/lib/alerts";
import {
  RESIZE_HANDLES,
  diffLayers,
  dropCell,
  firstFreeCell,
  growCell,
  handleAt,
  handleLines,
  isEmptyPatch,
  layerAt,
  layersAction,
  mergePatches,
  moveCell,
  placeProblem,
  resizeCell,
  spanCells,
  withCell,
  withEnabled,
  withItem,
  withPlaced,
  withRemoved,
  withoutSent,
  type Cell,
  type ResizeHandle,
} from "../app/lib/layer-geometry";
import {
  DEFAULT_LAYERS,
  GRID_LAYERS,
  MIN_CELLS,
  START_CELLS,
  emptyCells,
  layerEnabled,
  type CellRect,
  type GridLayer,
  type LayerCells,
  type LayersPatch,
  type OverlayLayers,
} from "../app/lib/overlay-layers";

const write = { writer: "editor-1234", seq: 1 };
const cell: CellRect = { c: 20, r: 0, w: 12, h: 8 };

/** The chat and the characters on the grid of both orientations, both off. No content layer has a cell. */
const LAID: OverlayLayers = {
  ...DEFAULT_LAYERS,
  cells: {
    horizontal: { ...emptyCells(), chat: { c: 0, r: 0, w: 10, h: 14 }, characters: { c: 0, r: 14, w: 32, h: 4 } },
    vertical: { ...emptyCells(), chat: { c: 0, r: 16, w: 18, h: 10 }, characters: { c: 0, r: 26, w: 18, h: 6 } },
  },
};

function layers(): OverlayLayers {
  return structuredClone({ ...LAID, chat: { ...LAID.chat, enabled: true } });
}

describe("grid edits", () => {
  it("spans the rectangle between two cells in either direction", () => {
    expect(spanCells({ c: 2, r: 3 }, { c: 5, r: 4 })).toEqual({ c: 2, r: 3, w: 4, h: 2 });
    expect(spanCells({ c: 5, r: 4 }, { c: 2, r: 3 })).toEqual({ c: 2, r: 3, w: 4, h: 2 });
    expect(spanCells({ c: 1, r: 1 }, { c: 1, r: 1 })).toEqual({ c: 1, r: 1, w: 1, h: 1 });
  });

  it("moves a cell by the grabbed cell and keeps it inside the grid", () => {
    expect(moveCell("horizontal", cell, { c: 2, r: 2 }, { c: 8, r: 6 })).toEqual({ c: 6, r: 4, w: 12, h: 8 });
    expect(moveCell("horizontal", cell, { c: 0, r: 0 }, { c: 30, r: 16 })).toEqual({ c: 20, r: 10, w: 12, h: 8 });
    expect(moveCell("vertical", cell, { c: 0, r: 0 }, { c: 16, r: 30 })).toEqual({ c: 6, r: 24, w: 12, h: 8 });
    expect(moveCell("horizontal", cell, { c: 4, r: 4 }, { c: 0, r: 0 })).toEqual({ c: 0, r: 0, w: 12, h: 8 });
  });

  it("finds the layer at a cell", () => {
    const cells = { ...LAID.cells.horizontal, poll: cell };
    expect(layerAt(cells, { c: 0, r: 0 })).toBe("chat");
    expect(layerAt(cells, { c: 8, r: 12 })).toBe("chat");
    expect(layerAt(cells, { c: 10, r: 12 })).toBeNull();
    expect(layerAt(cells, { c: 30, r: 16 })).toBe("characters");
    expect(layerAt(cells, { c: 24, r: 4 })).toBe("poll");
    expect(layerAt(LAID.cells.horizontal, { c: 24, r: 4 })).toBeNull();
    // A layer over the characters takes the cell: the characters are behind it.
    expect(layerAt({ ...cells, poll: { c: 28, r: 14, w: 4, h: 2 } }, { c: 30, r: 15 })).toBe("poll");
  });

  it("refuses a cell over another layer or below the minimum size, and allows the layer's own place", () => {
    const cells = LAID.cells.horizontal;
    expect(placeProblem("horizontal", cells, "poll", cell)).toBeNull();
    expect(placeProblem("horizontal", cells, "poll", { c: 8, r: 0, w: 8, h: 4 })).toEqual({
      kind: "overlap",
      other: "chat",
    });
    // The characters are behind the other layers: a layer may cover them, and they may cover a layer.
    expect(placeProblem("horizontal", cells, "chat", { c: 0, r: 10, w: 10, h: 6 })).toBeNull();
    expect(placeProblem("horizontal", cells, "characters", { c: 0, r: 0, w: 32, h: 18 })).toBeNull();
    expect(placeProblem("horizontal", cells, "chat", { c: 2, r: 2, w: 10, h: 10 })).toBeNull();
    expect(placeProblem("horizontal", cells, "poll", { c: 20, r: 0, w: 3, h: 2 })).toEqual({ kind: "small" });
    expect(placeProblem("horizontal", cells, "characters", { c: 12, r: 0, w: 5, h: 3 })).toEqual({ kind: "small" });
  });

  it("refuses a cell outside the grid of the orientation", () => {
    const cells = LAID.cells.horizontal;
    // A horizontal cell at column 10 does not fit the 9 columns of the vertical grid.
    expect(placeProblem("vertical", LAID.cells.vertical, "poll", cell)).toEqual({ kind: "outside" });
    expect(placeProblem("horizontal", cells, "poll", { c: 24, r: 0, w: 10, h: 4 })).toEqual({ kind: "outside" });
    expect(placeProblem("horizontal", cells, "poll", { c: 20, r: 10, w: 8, h: 10 })).toEqual({ kind: "outside" });
    expect(placeProblem("horizontal", cells, "poll", { c: -2, r: 0, w: 8, h: 4 })).toEqual({ kind: "outside" });
    expect(placeProblem("horizontal", cells, "poll", { c: 12, r: -2, w: 8, h: 4 })).toEqual({ kind: "outside" });
    expect(placeProblem("horizontal", cells, "poll", { c: 24, r: 0, w: 8, h: 4 })).toBeNull();
  });

  it("replaces one layer's cell in one orientation and removes a cell", () => {
    const placed: OverlayLayers = withCell(layers(), "vertical", "poll", { c: 0, r: 0, w: 18, h: 8 });
    expect(placed.cells.vertical.poll).toEqual({ c: 0, r: 0, w: 18, h: 8 });
    expect(placed.cells.horizontal).toEqual(LAID.cells.horizontal);
    expect(withCell(placed, "vertical", "poll", null).cells.vertical.poll).toBeNull();
    expect(withCell(placed, "horizontal", "chat", cell).cells.horizontal.chat).toEqual(cell);
    const removed: OverlayLayers = withCell(placed, "horizontal", "chat", null);
    expect(removed.cells.horizontal.chat).toBeNull();
    expect(removed.cells.vertical.chat).toEqual(LAID.cells.vertical.chat);
  });
});

describe("field-level patches", () => {
  it("saves and clears the push switch independently of other character settings", () => {
    const before: OverlayLayers = layers();
    const after: OverlayLayers = { ...before, characters: { ...before.characters, pushEnabled: false } };
    const sent: LayersPatch = diffLayers(before, after);
    expect(sent).toEqual({ characters: { pushEnabled: false } });
    expect(withoutSent(sent, sent)).toEqual({});
    expect(withoutSent({ characters: { pushEnabled: true } }, sent)).toEqual({ characters: { pushEnabled: true } });
  });

  it("diffs only the changed fields", () => {
    const before = layers();
    expect(diffLayers(before, layers())).toEqual({});
    const after: OverlayLayers = {
      orientation: "vertical",
      chat: { enabled: false, hideCommands: false, backgroundOpacity: 40 },
      characters: { enabled: true, pushEnabled: false, timeout: 90, max: 12 },
      camera: { ...DEFAULT_LAYERS.camera, enabled: true, radius: 8 },
      alerts: {
        enabled: true,
        rules: {
          ...DEFAULT_RULES,
          follow: { ...DEFAULT_RULES.follow, banner: true },
          bits: { ...DEFAULT_RULES.bits, min: 250, chat: false },
        },
      },
      goal: { enabled: true, title: "New subscribers", counts: "follows", target: 100 },
      items: before.items,
      cells: {
        horizontal: { ...before.cells.horizontal, chat: cell, poll: { c: 10, r: 0, w: 8, h: 4 } },
        vertical: before.cells.vertical,
      },
      twitchOnly: { horizontal: false, vertical: true },
    };
    expect(diffLayers(before, after)).toEqual({
      orientation: "vertical",
      chat: { enabled: false, hideCommands: false, backgroundOpacity: 40 },
      characters: { enabled: true, pushEnabled: false, timeout: 90, max: 12 },
      camera: { enabled: true, radius: 8 },
      alerts: { enabled: true, rules: { follow: { banner: true }, bits: { min: 250, chat: false } } },
      goal: { enabled: true, title: "New subscribers", counts: "follows", target: 100 },
      twitchOnly: { vertical: true },
      cells: { horizontal: { chat: cell, poll: { c: 10, r: 0, w: 8, h: 4 } } },
    });
    // The Twitch switch of one output is one field: the other output is not in the patch.
    expect(diffLayers(after, { ...after, twitchOnly: { horizontal: true, vertical: true } })).toEqual({
      twitchOnly: { horizontal: true },
    });
    expect(
      mergePatches({ twitchOnly: { horizontal: true } }, { twitchOnly: { vertical: true, horizontal: false } }),
    ).toEqual({ twitchOnly: { horizontal: false, vertical: true } });
    expect(
      withoutSent({ twitchOnly: { horizontal: true, vertical: true } }, { twitchOnly: { vertical: true } }),
    ).toEqual({ twitchOnly: { horizontal: true } });
    expect(withoutSent({ twitchOnly: { vertical: true } }, { twitchOnly: { vertical: true } })).toEqual({});
    expect(
      diffLayers(after, {
        ...after,
        cells: { ...after.cells, horizontal: { ...after.cells.horizontal, poll: null } },
      }),
    ).toEqual({
      cells: { horizontal: { poll: null } },
    });
    expect(diffLayers(before, { ...before, characters: { ...before.characters, max: 5 } })).toEqual({
      characters: { max: 5 },
    });
    expect(diffLayers(before, { ...before, chat: { ...before.chat, hideCommands: false } })).toEqual({
      chat: { hideCommands: false },
    });
    expect(diffLayers(before, { ...before, chat: { ...before.chat, backgroundOpacity: 0 } })).toEqual({
      chat: { backgroundOpacity: 0 },
    });
  });

  it("merges patches with the newer field winning, and checks emptiness", () => {
    const merged = mergePatches(
      { chat: { enabled: true, hideCommands: true }, cells: { horizontal: { chat: cell, poll: null } } },
      { chat: { enabled: false }, orientation: "vertical", cells: { horizontal: { poll: cell } } },
    );
    expect(merged).toEqual({
      orientation: "vertical",
      chat: { enabled: false, hideCommands: true },
      cells: { horizontal: { chat: cell, poll: cell } },
    });
    expect(mergePatches({ orientation: "vertical" }, {})).toEqual({ orientation: "vertical" });
    // Each step of the message background slider replaces the step before it.
    expect(
      mergePatches({ chat: { enabled: true, backgroundOpacity: 60 } }, { chat: { backgroundOpacity: 55 } }),
    ).toEqual({
      chat: { enabled: true, backgroundOpacity: 55 },
    });
    expect(mergePatches({}, { characters: { enabled: true } })).toEqual({ characters: { enabled: true } });
    expect(mergePatches({}, {})).toEqual({});
    expect(isEmptyPatch({})).toBe(true);
    expect(isEmptyPatch({ chat: {}, cells: { vertical: {} } })).toBe(true);
    expect(isEmptyPatch({ chat: { enabled: true } })).toBe(false);
    expect(isEmptyPatch({ orientation: "horizontal" })).toBe(false);
    expect(isEmptyPatch({ cells: { vertical: { poll: null } } })).toBe(false);
  });

  it("drops the sent fields that still hold the sent value and keeps later edits", () => {
    const sent: LayersPatch = {
      orientation: "vertical",
      chat: { enabled: true, hideCommands: false },
      characters: { enabled: true },
      cells: { horizontal: { chat: cell, poll: null } },
    };
    expect(withoutSent(sent, sent)).toEqual({});
    const later: LayersPatch = {
      orientation: "horizontal",
      chat: { enabled: true, hideCommands: true },
      characters: { enabled: false },
      cells: { horizontal: { chat: { ...cell, c: 9 }, poll: null }, vertical: { poll: cell } },
    };
    expect(withoutSent(later, sent)).toEqual({
      orientation: "horizontal",
      chat: { hideCommands: true },
      characters: { enabled: false },
      cells: { horizontal: { chat: { ...cell, c: 9 } }, vertical: { poll: cell } },
    });
    expect(withoutSent({ chat: { hideCommands: true } }, {})).toEqual({ chat: { hideCommands: true } });
    const faint: LayersPatch = { chat: { backgroundOpacity: 20 } };
    expect(withoutSent(faint, faint)).toEqual({});
    expect(withoutSent({ chat: { backgroundOpacity: 15 } }, faint)).toEqual({ chat: { backgroundOpacity: 15 } });
    expect(withoutSent({}, sent)).toEqual({});
    // The draft itself does not change.
    expect(later.cells?.horizontal?.poll).toBeNull();
  });

  it("drops a field edited back to its in-flight value, and the unsent patch still saves that value", () => {
    const inFlight: LayersPatch = { cells: { horizontal: { chat: cell } } };
    // While the request runs, the field is edited away and back.
    let draft: LayersPatch = mergePatches(inFlight, { cells: { horizontal: { chat: { ...cell, c: 9 } } } });
    let unsent: LayersPatch = { cells: { horizontal: { chat: { ...cell, c: 9 } } } };
    draft = mergePatches(draft, { cells: { horizontal: { chat: { ...cell } } } });
    unsent = mergePatches(unsent, { cells: { horizontal: { chat: { ...cell } } } });
    expect(draft).toEqual(inFlight);
    // The answer leaves no draft for the field: it shows the saved value. The next request sends it again.
    expect(withoutSent(draft, inFlight)).toEqual({});
    expect(layersAction(unsent, write)).toEqual({ action: "layers", write, cells: { horizontal: { chat: cell } } });
  });

  it("builds a request with only the patch fields, the write order and copied cells", () => {
    const patch: LayersPatch = { cells: { vertical: { characters: cell } }, chat: { enabled: true } };
    const action = layersAction(patch, write);
    expect(action).toEqual({
      action: "layers",
      write,
      chat: { enabled: true },
      cells: { vertical: { characters: cell } },
    });
    expect(action.cells?.vertical?.characters).not.toBe(cell);
    expect(action.write).not.toBe(write);
    expect(layersAction({}, write)).toEqual({ action: "layers", write });
  });
});

describe("resize by a handle", () => {
  // A content cell in the middle of the horizontal grid: columns 10 to 21, rows 4 to 11.
  const box: CellRect = { c: 10, r: 4, w: 12, h: 8 };

  it("moves only the edges of each handle to the grid lines of the pointer", () => {
    // Two columns in from the left and the right, two rows in from the top and the bottom.
    const to: Readonly<Record<"x" | "y", Readonly<Record<-1 | 1, number>>>> = {
      x: { [-1]: 12, 1: 20 },
      y: { [-1]: 6, 1: 10 },
    };
    const expected: Readonly<Record<ResizeHandle, CellRect>> = {
      nw: { c: 12, r: 6, w: 10, h: 6 },
      n: { c: 10, r: 6, w: 12, h: 6 },
      ne: { c: 10, r: 6, w: 10, h: 6 },
      e: { c: 10, r: 4, w: 10, h: 8 },
      se: { c: 10, r: 4, w: 10, h: 6 },
      s: { c: 10, r: 4, w: 12, h: 6 },
      sw: { c: 12, r: 4, w: 10, h: 6 },
      w: { c: 12, r: 4, w: 10, h: 8 },
    };
    for (const handle of RESIZE_HANDLES) {
      const line: Cell = { c: to.x[handle.includes("w") ? -1 : 1], r: to.y[handle.includes("n") ? -1 : 1] };
      expect(resizeCell("horizontal", "poll", box, handle, line), handle).toEqual({
        rect: expected[handle],
        min: false,
      });
    }
  });

  it("starts each handle on its own grid lines, so a press without a move changes nothing", () => {
    expect(handleLines(box, "nw")).toEqual({ c: 10, r: 4 });
    expect(handleLines(box, "se")).toEqual({ c: 22, r: 12 });
    expect(handleLines(box, "ne")).toEqual({ c: 22, r: 4 });
    for (const handle of RESIZE_HANDLES)
      expect(resizeCell("horizontal", "poll", box, handle, handleLines(box, handle)), handle).toEqual({
        rect: box,
        min: false,
      });
  });

  it("grows a layer in each direction", () => {
    expect(resizeCell("horizontal", "poll", box, "se", { c: 28, r: 16 }).rect).toEqual({ c: 10, r: 4, w: 18, h: 12 });
    expect(resizeCell("horizontal", "poll", box, "nw", { c: 4, r: 2 }).rect).toEqual({ c: 4, r: 2, w: 18, h: 10 });
    expect(resizeCell("horizontal", "poll", box, "n", { c: 0, r: 0 }).rect).toEqual({ c: 10, r: 0, w: 12, h: 12 });
    expect(resizeCell("horizontal", "poll", box, "w", { c: 0, r: 0 }).rect).toEqual({ c: 0, r: 4, w: 22, h: 8 });
  });

  it("stops at the minimum size of the layer and says so", () => {
    for (const layer of GRID_LAYERS) {
      const least = MIN_CELLS[layer];
      const wide: CellRect = { c: 4, r: 4, w: 16, h: 10 };
      // The bottom-right corner goes past the top-left corner: the top-left corner stays.
      expect(resizeCell("horizontal", layer, wide, "se", { c: 0, r: 0 }), layer).toEqual({
        rect: { c: 4, r: 4, w: least.w, h: least.h },
        min: true,
      });
      // The top-left corner goes past the bottom-right corner: the bottom-right corner stays.
      expect(resizeCell("horizontal", layer, wide, "nw", { c: 32, r: 18 }), layer).toEqual({
        rect: { c: 20 - least.w, r: 14 - least.h, w: least.w, h: least.h },
        min: true,
      });
    }
    // Exactly the minimum is not below it.
    expect(resizeCell("horizontal", "poll", box, "e", { c: 14, r: 0 })).toEqual({
      rect: { c: 10, r: 4, w: 4, h: 8 },
      min: false,
    });
    expect(resizeCell("horizontal", "poll", box, "e", { c: 13, r: 0 }).min).toBe(true);
    expect(resizeCell("horizontal", "poll", box, "s", { c: 0, r: 5 }).min).toBe(true);
  });

  it("stops at the edges of the grid in both orientations", () => {
    expect(resizeCell("horizontal", "poll", box, "se", { c: 80, r: 80 })).toEqual({
      rect: { c: 10, r: 4, w: 22, h: 14 },
      min: false,
    });
    expect(resizeCell("horizontal", "poll", box, "nw", { c: -6, r: -6 })).toEqual({
      rect: { c: 0, r: 0, w: 22, h: 12 },
      min: false,
    });
    const tall: CellRect = { c: 4, r: 8, w: 8, h: 6 };
    expect(resizeCell("vertical", "poll", tall, "se", { c: 80, r: 80 }).rect).toEqual({ c: 4, r: 8, w: 14, h: 24 });
    for (const handle of RESIZE_HANDLES)
      for (const to of [
        { c: -18, r: -18 },
        { c: 198, r: 198 },
        { c: 198, r: -18 },
      ])
        expect(
          placeProblem(
            "vertical",
            { ...LAID.cells.vertical, chat: tall },
            "poll",
            resizeCell("vertical", "poll", tall, handle, to).rect,
          )?.kind,
          handle,
        ).not.toBe("outside");
  });

  it("leaves the overlap rule to placeProblem, which refuses a resize onto another layer as it refuses a move", () => {
    const cells: LayerCells = LAID.cells.horizontal;
    const chat: CellRect = { c: 0, r: 0, w: 10, h: 14 };
    expect(cells.chat).toEqual(chat);
    // The chat (10 x 14 at the top-left) grows two rows down, over the characters: they are behind it.
    const down: CellRect = resizeCell("horizontal", "chat", chat, "s", { c: 0, r: 16 }).rect;
    expect(down).toEqual({ c: 0, r: 0, w: 10, h: 16 });
    expect(placeProblem("horizontal", cells, "chat", down)).toBeNull();
    // To the right the cells are free.
    const right: CellRect = resizeCell("horizontal", "chat", chat, "e", { c: 18, r: 0 }).rect;
    expect(placeProblem("horizontal", cells, "chat", right)).toBeNull();
    // A shared edge is not an overlap.
    const poll: CellRect = { c: 18, r: 0, w: 8, h: 4 };
    expect(placeProblem("horizontal", { ...cells, poll }, "chat", right)).toBeNull();
    const over: CellRect = resizeCell("horizontal", "chat", chat, "e", { c: 20, r: 0 }).rect;
    expect(placeProblem("horizontal", { ...cells, poll }, "chat", over)).toEqual({
      kind: "overlap",
      other: "poll",
    });
  });

  it("resizes by one cell from the bottom-right corner for the keyboard", () => {
    expect(growCell("horizontal", "poll", box, { c: 1, r: 0 })).toEqual({ rect: { ...box, w: 13 }, min: false });
    expect(growCell("horizontal", "poll", box, { c: -1, r: 0 })).toEqual({ rect: { ...box, w: 11 }, min: false });
    expect(growCell("horizontal", "poll", box, { c: 0, r: 1 })).toEqual({ rect: { ...box, h: 9 }, min: false });
    expect(growCell("horizontal", "poll", box, { c: 0, r: -1 })).toEqual({ rect: { ...box, h: 7 }, min: false });
    // At the minimum size a smaller step changes nothing and reports the minimum.
    const least: CellRect = { c: 10, r: 4, w: 4, h: 2 };
    expect(growCell("horizontal", "poll", least, { c: -1, r: 0 })).toEqual({ rect: least, min: true });
    expect(growCell("horizontal", "poll", least, { c: 0, r: -1 })).toEqual({ rect: least, min: true });
    // At the edge of the grid a larger step changes nothing and does not report the minimum.
    const edge: CellRect = { c: 20, r: 10, w: 12, h: 8 };
    expect(growCell("horizontal", "poll", edge, { c: 1, r: 0 })).toEqual({ rect: edge, min: false });
    expect(growCell("horizontal", "poll", edge, { c: 0, r: 1 })).toEqual({ rect: edge, min: false });
  });

  it("finds the handle under a pointer: a band along each edge, a corner where two bands meet", () => {
    const reach = { x: 0.25, y: 0.25 };
    const at = (x: number, y: number): ResizeHandle | null => handleAt(box, { x, y }, reach);
    expect(at(10, 4)).toBe("nw");
    expect(at(16, 4)).toBe("n");
    expect(at(22, 4)).toBe("ne");
    expect(at(22, 8)).toBe("e");
    expect(at(22, 12)).toBe("se");
    expect(at(16, 12)).toBe("s");
    expect(at(10, 12)).toBe("sw");
    expect(at(10, 8)).toBe("w");
    // The band reaches to both sides of the edge.
    expect(at(9.8, 8)).toBe("w");
    expect(at(10.2, 8)).toBe("w");
    expect(at(22.2, 12.2)).toBe("se");
    // The middle moves the layer, and a point away from the layer is not a handle.
    expect(at(16, 8)).toBeNull();
    expect(at(10.3, 8)).toBeNull();
    expect(at(9.7, 8)).toBeNull();
    expect(at(16, 12.3)).toBeNull();
    expect(at(22.3, 2)).toBeNull();
  });

  it("keeps the middle of a small layer free of handles when the bands are wide", () => {
    // On a phone a band can be wider than a cell. Inside the layer it takes at most a quarter of the side.
    const small: CellRect = { c: 0, r: 0, w: 6, h: 4 };
    const reach = { x: 1.4, y: 1.4 };
    expect(handleAt(small, { x: 3, y: 2 }, reach)).toBeNull();
    expect(handleAt(small, { x: 3, y: 0.8 }, reach)).toBe("n");
    expect(handleAt(small, { x: 3, y: 1.2 }, reach)).toBeNull();
    expect(handleAt(small, { x: 7.2, y: 5.2 }, reach)).toBe("se");
    expect(handleAt(small, { x: 4.6, y: 2 }, reach)).toBe("e");
  });
});

describe("layer palette", () => {
  it("adds a layer at the first free place that fits its start size, row by row", () => {
    // The default layout: chat 10 x 14 at the top-left, characters along the bottom.
    const cells: LayerCells = LAID.cells.horizontal;
    expect(START_CELLS.poll).toEqual({ w: 8, h: 4 });
    expect(firstFreeCell("horizontal", cells, "poll")).toEqual({ c: 10, r: 0, w: 8, h: 4 });
    // A chat across the top rows moves the first place below it.
    const top: LayerCells = { ...cells, chat: { c: 0, r: 0, w: 28, h: 6 } };
    expect(firstFreeCell("horizontal", top, "poll")).toEqual({ c: 0, r: 6, w: 8, h: 4 });
    // Six free columns at the right are too narrow for the start size: the place is in the first row that has eight.
    const narrow: LayerCells = { ...cells, chat: { c: 0, r: 0, w: 26, h: 4 } };
    expect(firstFreeCell("horizontal", narrow, "poll")).toEqual({ c: 0, r: 4, w: 8, h: 4 });
    expect(firstFreeCell("vertical", LAID.cells.vertical, "poll")).toEqual({ c: 0, r: 0, w: 8, h: 4 });
    // Without room for the start size, the layer takes its minimum size.
    const tight: LayerCells = { ...cells, chat: { c: 0, r: 0, w: 32, h: 16 } };
    expect(firstFreeCell("horizontal", tight, "poll")).toEqual({ c: 0, r: 16, w: 4, h: 2 });
  });

  it("finds a place that passes the placement rules for each layer", () => {
    for (const layer of GRID_LAYERS) {
      const cells: LayerCells = { ...LAID.cells.horizontal, [layer]: null, topic: { c: 10, r: 0, w: 8, h: 4 } };
      const rect: CellRect | null = firstFreeCell("horizontal", cells, layer);
      expect(rect && placeProblem("horizontal", cells, layer, rect), layer).toBeNull();
    }
  });

  it("gives no place when the grid is full", () => {
    // The characters are behind the other layers, so only the chat fills the grid.
    const full: LayerCells = { ...LAID.cells.horizontal, chat: { c: 0, r: 0, w: 32, h: 18 } };
    expect(firstFreeCell("horizontal", full, "poll")).toBeNull();
    // One free row is not enough for two rows.
    const row: LayerCells = { ...full, chat: { c: 0, r: 0, w: 32, h: 17 } };
    expect(firstFreeCell("horizontal", row, "poll")).toBeNull();
    expect(firstFreeCell("horizontal", row, "goal")).toEqual({ c: 0, r: 17, w: 4, h: 1 });
    // The characters go to empty space when the grid has some, else over the other layers.
    expect(firstFreeCell("horizontal", { ...LAID.cells.horizontal, characters: null }, "characters")).toEqual({
      c: 10,
      r: 0,
      w: 12,
      h: 4,
    });
    expect(firstFreeCell("horizontal", full, "characters")).toEqual({ c: 0, r: 0, w: 12, h: 4 });
    // A new layer goes to empty space before it goes over the characters.
    const low: LayerCells = { ...LAID.cells.horizontal, characters: { c: 10, r: 0, w: 22, h: 14 } };
    expect(firstFreeCell("horizontal", low, "poll")).toEqual({ c: 0, r: 14, w: 8, h: 4 });
  });

  it("drops a layer at its start size around the pointed cell, inside the grid", () => {
    const drops: readonly (readonly [GridLayer, Cell, CellRect])[] = [
      ["poll", { c: 16, r: 8 }, { c: 12, r: 6, w: 8, h: 4 }],
      ["poll", { c: 0, r: 0 }, { c: 0, r: 0, w: 8, h: 4 }],
      ["poll", { c: 30, r: 16 }, { c: 24, r: 14, w: 8, h: 4 }],
      ["characters", { c: 30, r: 0 }, { c: 20, r: 0, w: 12, h: 4 }],
      ["chat", { c: 2, r: 16 }, { c: 0, r: 14, w: 6, h: 4 }],
    ];
    for (const [layer, at, rect] of drops) expect(dropCell("horizontal", layer, at), layer).toEqual(rect);
    expect(dropCell("vertical", "poll", { c: 16, r: 30 })).toEqual({ c: 10, r: 28, w: 8, h: 4 });
  });

  it("finds a free place of a given size", () => {
    const cells: LayerCells = LAID.cells.horizontal;
    expect(firstFreeCell("horizontal", cells, "poll", { w: 22, h: 14 })).toEqual({ c: 10, r: 0, w: 22, h: 14 });
    expect(firstFreeCell("horizontal", cells, "poll", { w: 24, h: 14 })).toBeNull();
  });
});

describe("layers on and off the grid", () => {
  const allOn = (): OverlayLayers => ({
    ...structuredClone(LAID),
    chat: { ...LAID.chat, enabled: true },
    characters: { ...LAID.characters, enabled: true },
  });

  it("takes a layer off the grid of one orientation and keeps its settings and its other cell", () => {
    const start: OverlayLayers = withCell(allOn(), "horizontal", "poll", cell);
    const noCharacters: OverlayLayers = withRemoved(start, "horizontal", "characters");
    expect(noCharacters.cells.horizontal.characters).toBeNull();
    expect(noCharacters.cells.vertical).toEqual(start.cells.vertical);
    expect(noCharacters.characters).toEqual(start.characters);
    expect(diffLayers(start, noCharacters)).toEqual({ cells: { horizontal: { characters: null } } });
    expect(diffLayers(start, withRemoved(start, "vertical", "chat"))).toEqual({ cells: { vertical: { chat: null } } });
    const noPoll: OverlayLayers = withRemoved(start, "horizontal", "poll");
    expect(noPoll.cells.horizontal.poll).toBeNull();
    expect(noPoll.items).toEqual(start.items);
    expect(diffLayers(start, noPoll)).toEqual({ cells: { horizontal: { poll: null } } });
    expect(start.cells.horizontal.characters).toEqual(LAID.cells.horizontal.characters);
  });

  it("puts a layer on the grid at a cell and turns it on", () => {
    const rect: CellRect = { c: 16, r: 0, w: 6, h: 4 };
    const placed: OverlayLayers | null = withPlaced(DEFAULT_LAYERS, "horizontal", "chat", rect);
    expect(placed?.chat.enabled).toBe(true);
    expect(placed?.characters.enabled).toBe(false);
    expect(placed?.cells.horizontal.chat).toEqual(rect);
    expect(placed?.cells.vertical).toEqual(emptyCells());
    expect(diffLayers(DEFAULT_LAYERS, placed ?? DEFAULT_LAYERS)).toEqual({
      chat: { enabled: true },
      cells: { horizontal: { chat: rect } },
    });
    // A content layer that was hidden and off the grid shows again.
    const hidden: OverlayLayers = withEnabled(DEFAULT_LAYERS, "card", false);
    const card: OverlayLayers | null = withPlaced(hidden, "vertical", "card", { c: 0, r: 0, w: 8, h: 4 });
    expect(card?.items.card.enabled).toBe(true);
    expect(card?.cells.vertical.card).toEqual({ c: 0, r: 0, w: 8, h: 4 });
    expect(card?.chat.enabled).toBe(false);
  });

  it("moves a placed layer and keeps its Show on stream setting", () => {
    // The chat of LAID has a cell and is off.
    const moved: OverlayLayers | null = withPlaced(LAID, "horizontal", "chat", { c: 12, r: 0, w: 10, h: 14 });
    expect(moved?.chat.enabled).toBe(false);
    expect(diffLayers(LAID, moved ?? LAID)).toEqual({ cells: { horizontal: { chat: { c: 12, r: 0, w: 10, h: 14 } } } });
    const hidden: OverlayLayers = withEnabled(withCell(LAID, "horizontal", "poll", cell), "poll", false);
    expect(withPlaced(hidden, "horizontal", "poll", { ...cell, r: 1 })?.items.poll.enabled).toBe(false);
  });

  it("refuses a cell over a placed layer, also over one that is off stream, and a cell outside the grid", () => {
    // The chat of LAID is off stream, and its cell still takes its place.
    const rect: CellRect = { c: 4, r: 0, w: 8, h: 4 };
    expect(placeProblem("horizontal", LAID.cells.horizontal, "poll", rect)).toEqual({
      kind: "overlap",
      other: "chat",
    });
    expect(withPlaced(LAID, "horizontal", "poll", rect)).toBeNull();
    expect(withPlaced(LAID, "horizontal", "poll", { c: 28, r: 0, w: 8, h: 4 })).toBeNull();
    // Off the grid, the chat leaves the place free.
    const free: OverlayLayers = withRemoved(LAID, "horizontal", "chat");
    expect(withPlaced(free, "horizontal", "poll", rect)?.cells.horizontal.poll).toEqual(rect);
  });

  it("sets Show on stream for each layer and changes nothing else", () => {
    for (const layer of GRID_LAYERS) {
      const flipped: boolean = !layerEnabled(LAID, layer);
      const next: OverlayLayers = withEnabled(LAID, layer, flipped);
      expect(layerEnabled(next, layer), layer).toBe(flipped);
      expect(next.cells).toEqual(LAID.cells);
      const others: GridLayer[] = GRID_LAYERS.filter((other: GridLayer): boolean => other !== layer);
      for (const other of others) expect(layerEnabled(next, other), other).toBe(layerEnabled(LAID, other));
    }
    expect(diffLayers(LAID, withEnabled(LAID, "characters", true))).toEqual({ characters: { enabled: true } });
    expect(diffLayers(LAID, withEnabled(LAID, "support", false))).toEqual({ items: { support: { enabled: false } } });
    expect(diffLayers(LAID, withEnabled(LAID, "alerts", true))).toEqual({ alerts: { enabled: true } });
    expect(diffLayers(LAID, withEnabled(LAID, "goal", true))).toEqual({ goal: { enabled: true } });
    // The other settings of the layer stay.
    expect(withEnabled(LAID, "alerts", true).alerts.rules).toBe(LAID.alerts.rules);
    expect(withEnabled(LAID, "goal", true).goal).toEqual({ ...LAID.goal, enabled: true });
  });

  it("replaces some settings of a content layer and keeps the others", () => {
    const picked: OverlayLayers = withItem(LAID, "topic", { ref: "t1", backgroundOpacity: 40 });
    expect(picked.items.topic).toEqual({ ...LAID.items.topic, ref: "t1", backgroundOpacity: 40 });
    expect(picked.items.poll).toEqual(LAID.items.poll);
    expect(LAID.items.topic.ref).toBeNull();
    expect(diffLayers(LAID, picked)).toEqual({ items: { topic: { ref: "t1", backgroundOpacity: 40 } } });
    expect(diffLayers(picked, withItem(picked, "topic", { ref: null }))).toEqual({ items: { topic: { ref: null } } });
    expect(diffLayers(LAID, withItem(LAID, "poll", { qr: false }))).toEqual({ items: { poll: { qr: false } } });
  });
});

describe("content layer patches", () => {
  it("merges the settings of each content layer with the newer field winning", () => {
    expect(
      mergePatches(
        { items: { poll: { ref: "p1", enabled: false }, card: { backgroundOpacity: 60 } } },
        { items: { poll: { ref: null }, card: { backgroundOpacity: 55 }, next: { enabled: false } } },
      ),
    ).toEqual({
      items: { poll: { ref: null, enabled: false }, card: { backgroundOpacity: 55 }, next: { enabled: false } },
    });
    expect(isEmptyPatch({ items: {} })).toBe(true);
    expect(isEmptyPatch({ items: { poll: {} } })).toBe(true);
    expect(isEmptyPatch({ items: { poll: { ref: null } } })).toBe(false);
  });

  it("drops the sent settings that still hold the sent value and keeps later edits", () => {
    const sent: LayersPatch = {
      items: { poll: { ref: "p1", enabled: false }, message: { backgroundOpacity: 20, qr: true } },
      cells: { vertical: { poll: cell, chat: null } },
    };
    expect(withoutSent(sent, sent)).toEqual({});
    const later: LayersPatch = {
      items: { poll: { ref: null, enabled: false }, message: { backgroundOpacity: 15, qr: true }, card: { ref: "c1" } },
      cells: { vertical: { poll: null, chat: null } },
    };
    expect(withoutSent(later, sent)).toEqual({
      items: { poll: { ref: null }, message: { backgroundOpacity: 15 }, card: { ref: "c1" } },
      cells: { vertical: { poll: null } },
    });
  });

  it("builds a request with the content layer settings and a removed cell", () => {
    const patch: LayersPatch = { items: { topic: { ref: "t1" } }, cells: { horizontal: { topic: cell, chat: null } } };
    const action = layersAction(patch, write);
    expect(action).toEqual({ action: "layers", write, ...patch });
    expect(action.items?.topic).not.toBe(patch.items?.topic);
    expect(action.cells?.horizontal?.topic).not.toBe(cell);
  });
});

describe("alerts and goal patches", () => {
  /** LAID with one rule changed. */
  function withRule(layers: OverlayLayers, rule: "bits" | "follow", change: Partial<AlertRule>): OverlayLayers {
    const rules: AlertRules = { ...layers.alerts.rules, [rule]: { ...layers.alerts.rules[rule], ...change } };
    return { ...layers, alerts: { ...layers.alerts, rules } };
  }

  it("diffs each field of each rule and each field of the goal as one field", () => {
    expect(diffLayers(LAID, withRule(LAID, "bits", { min: 250 }))).toEqual({
      alerts: { rules: { bits: { min: 250 } } },
    });
    const two: OverlayLayers = withRule(withRule(LAID, "bits", { chat: false }), "follow", { banner: true });
    expect(diffLayers(LAID, two)).toEqual({ alerts: { rules: { bits: { chat: false }, follow: { banner: true } } } });
    // Back to the value before: the patch names the field again.
    expect(diffLayers(two, LAID)).toEqual({ alerts: { rules: { bits: { chat: true }, follow: { banner: false } } } });
    expect(diffLayers(two, two)).toEqual({});
    const goal: OverlayLayers = { ...LAID, goal: { ...LAID.goal, title: "New subscribers", target: 100 } };
    expect(diffLayers(LAID, goal)).toEqual({ goal: { title: "New subscribers", target: 100 } });
    expect(diffLayers(goal, { ...goal, goal: { ...goal.goal, counts: "bits" } })).toEqual({ goal: { counts: "bits" } });
    // An empty title is a change.
    expect(diffLayers(goal, { ...goal, goal: { ...goal.goal, title: "" } })).toEqual({ goal: { title: "" } });
    // The cells of the two layers are fields of the grid.
    const placed: OverlayLayers = withCell(LAID, "horizontal", "goal", { c: 24, r: 0, w: 8, h: 2 });
    expect(diffLayers(LAID, placed)).toEqual({ cells: { horizontal: { goal: { c: 24, r: 0, w: 8, h: 2 } } } });
  });

  it("merges patches with the newer field winning, for each rule", () => {
    expect(
      mergePatches(
        { alerts: { enabled: true, rules: { bits: { min: 250, chat: false }, raid: { min: 10 } } } },
        { alerts: { rules: { bits: { min: 300 }, follow: { banner: true } } } },
      ),
    ).toEqual({
      alerts: {
        enabled: true,
        rules: { bits: { min: 300, chat: false }, raid: { min: 10 }, follow: { banner: true } },
      },
    });
    expect(mergePatches({ alerts: { enabled: true } }, { alerts: { enabled: false } })).toEqual({
      alerts: { enabled: false },
    });
    expect(mergePatches({ alerts: { rules: { bits: { min: 5 } } } }, {})).toEqual({
      alerts: { rules: { bits: { min: 5 } } },
    });
    expect(
      mergePatches({ goal: { title: "New", target: 50 } }, { goal: { title: "New subscribers", counts: "follows" } }),
    ).toEqual({ goal: { title: "New subscribers", target: 50, counts: "follows" } });
    expect(mergePatches({ goal: { title: "New" } }, { goal: { title: "" } })).toEqual({ goal: { title: "" } });
    expect(isEmptyPatch({ alerts: {}, goal: {} })).toBe(true);
    expect(isEmptyPatch({ alerts: { rules: {} } })).toBe(true);
    expect(isEmptyPatch({ alerts: { rules: { bits: {} } } })).toBe(true);
    expect(isEmptyPatch({ alerts: { rules: { bits: { chat: true } } } })).toBe(false);
    expect(isEmptyPatch({ alerts: { enabled: false } })).toBe(false);
    expect(isEmptyPatch({ goal: { title: "" } })).toBe(false);
  });

  it("drops the sent fields that still hold the sent value and keeps later edits", () => {
    const sent: LayersPatch = {
      alerts: { enabled: true, rules: { bits: { min: 250, chat: false }, follow: { banner: true } } },
      goal: { enabled: true, title: "New", counts: "bits", target: 50 },
    };
    expect(withoutSent(sent, sent)).toEqual({});
    // The owner typed more of the title and changed one rule while the request ran.
    const later: LayersPatch = {
      alerts: { enabled: true, rules: { bits: { min: 300, chat: false }, follow: { banner: true }, raid: { min: 9 } } },
      goal: { enabled: true, title: "New subscribers", counts: "bits", target: 50 },
    };
    expect(withoutSent(later, sent)).toEqual({
      alerts: { rules: { bits: { min: 300 }, raid: { min: 9 } } },
      goal: { title: "New subscribers" },
    });
    expect(withoutSent({ alerts: { enabled: false } }, sent)).toEqual({ alerts: { enabled: false } });
    expect(withoutSent({ goal: { target: 50 } }, {})).toEqual({ goal: { target: 50 } });
    expect(withoutSent({}, sent)).toEqual({});
    // The draft itself does not change.
    expect(later.alerts?.rules?.follow).toEqual({ banner: true });
    expect(later.goal?.target).toBe(50);
  });

  it("builds a request with only the changed fields, each rule copied", () => {
    const patch: LayersPatch = { alerts: { rules: { bits: { min: 250 } } }, goal: { target: 100 } };
    const action = layersAction(patch, write);
    expect(action).toEqual({ action: "layers", write, ...patch });
    expect(action.alerts?.rules?.bits).not.toBe(patch.alerts?.rules?.bits);
    expect(action.goal).not.toBe(patch.goal);
    // Each rule can be in a patch.
    for (const rule of ALERT_RULES)
      expect(layersAction({ alerts: { rules: { [rule]: { banner: false } } } }, write).alerts?.rules?.[rule]).toEqual({
        banner: false,
      });
    expect(DEFAULT_RULES.bits.min).toBe(100);
  });
});

import { createHash } from "node:crypto";
import { expect, type Locator, type WebSocketRoute } from "@playwright/test";
import type { Page } from "./coverage";
import type { CellRect, GridLayer, LayersPatch, OverlayLayers } from "../../app/lib/overlay-layers";

/** Helpers for the specs of the studio "On stream" in Streamer tools. */

export const FEATURE_HOST = "(SELECT id FROM streamers WHERE handle='feature_host')";

/**
 * SQL that saves layers for the feature host, as the current version stores them. Each layer that `layers` does not
 * name is off the grid and has its default settings. The page then has no saved layout. The new revision makes the
 * live room read the row again.
 */
export function layersSql(layers: LayersPatch = {}): string {
  const text: string = JSON.stringify({ v: 3, ...layers }).replaceAll("'", "''");
  return `UPDATE overlay_state SET layers='${text}', layouts='{}', chat_test_until=0, revision=revision+1 WHERE streamer_id=${FEATURE_HOST};`;
}

/** A key of the vertical output for a spec. It has the form of a real key: 43 characters. */
export const VERTICAL_KEY: string = "V".repeat(43);

/**
 * SQL that gives the feature host the vertical key VERTICAL_KEY. A horizontal key of the page stays: the vertical
 * key then goes to the second slot of the row.
 */
export function verticalKeySql(): string {
  const hash: string = createHash("sha256").update(VERTICAL_KEY).digest("hex");
  return `INSERT INTO overlay_keys (streamer_id, output, key_hash, created_at) VALUES (${FEATURE_HOST}, 'vertical', '${hash}', 0)
    ON CONFLICT(streamer_id) DO UPDATE SET other_key_hash=excluded.key_hash, other_created_at=0;`;
}

/** SQL that takes each overlay key of the feature host away. Other specs start without a key. */
export const noKeysSql: string = `DELETE FROM overlay_keys WHERE streamer_id=${FEATURE_HOST};`;

/** A key of the horizontal output for the OBS pages of a spec. It has the form of a real key: 43 characters. */
export const OBS_KEY: string = "O".repeat(43);

/**
 * SQL that gives the feature host only the horizontal key OBS_KEY. A link with a wrong key shows only a notice, so
 * an OBS page of a spec needs a real key. A vertical key that verticalKeySql adds after it goes to the second slot.
 */
export const obsKeySql: string = `${noKeysSql}
INSERT INTO overlay_keys (streamer_id, output, key_hash, created_at) VALUES (${FEATURE_HOST}, 'horizontal', '${createHash("sha256").update(OBS_KEY).digest("hex")}', 0);`;

/**
 * SQL that starts the quota of the feature owner for link requests again. The server takes 6 of these requests each
 * minute, and the link buttons of the Overlay section send one for each output.
 */
export const noLinkQuotaSql: string =
  "DELETE FROM app_rate_limits WHERE key='content:'||(SELECT id FROM user WHERE name='featureowner');";

/** No layer on the grid, and the chat and the characters off. */
export const resetLayers: string = layersSql();

/** The old default cells of the chat and the characters: the chat at the top left, the characters along the bottom. */
export const CHAT_CELL: CellRect = { c: 0, r: 0, w: 10, h: 14 };
export const CHARACTERS_CELL: CellRect = { c: 0, r: 14, w: 32, h: 4 };
/** The space beside CHAT_CELL and above CHARACTERS_CELL. */
export const POLL_CELL: CellRect = { c: 10, r: 0, w: 22, h: 14 };

/**
 * The overlay of a page that the owner did not change: the poll layer shows the latest active poll. A spec that
 * changes the layers of the feature host restores this when it ends, for the specs after it.
 */
export const defaultLayers: string = layersSql({
  cells: { horizontal: { poll: POLL_CELL }, vertical: { poll: { c: 0, r: 0, w: 18, h: 16 } } },
});

export function saved(page: Page): Promise<unknown> {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/overlay" && response.ok(),
  );
}

/** The saved layers, read through the API with the page's session. */
export async function storedLayers(page: Page): Promise<OverlayLayers> {
  const response = await page.request.get("/api/overlay");
  return ((await response.json()) as { overlay: { layers: OverlayLayers } }).overlay.layers;
}

/** The grid button inside the application region that carries the grid name. */
export function gridButton(editor: Locator, name: string | RegExp): Locator {
  return editor.getByRole("application", { name }).getByRole("button");
}

/** Pointer helpers for the grid: the centre of a cell in screen pixels. */
export async function gridCells(
  grid: Locator,
  cols: number,
  rows: number,
): Promise<(c: number, r: number) => { x: number; y: number }> {
  const box = await grid.boundingBox();
  if (!box) throw new Error("No grid.");
  return (c: number, r: number) => ({
    x: Math.round(box.x + ((c + 0.5) * box.width) / cols),
    y: Math.round(box.y + ((r + 0.5) * box.height) / rows),
  });
}

/** Pointer helpers for the grid: the crossing of a column line and a row line in screen pixels, inside the grid. */
export async function gridLines(
  grid: Locator,
  cols: number,
  rows: number,
): Promise<(c: number, r: number) => { x: number; y: number }> {
  const box = await grid.boundingBox();
  if (!box) throw new Error("No grid.");
  const inside = (value: number, start: number, size: number): number =>
    Math.round(Math.min(start + size - 2, Math.max(start + 2, value)));
  return (c: number, r: number) => ({
    x: inside(box.x + (c * box.width) / cols, box.x, box.width),
    y: inside(box.y + (r * box.height) / rows, box.y, box.height),
  });
}

/** The chip of a layer in the palette. A chip of a layer on the grid has `data-placed`. */
export function chip(editor: Locator, layer: GridLayer): Locator {
  return editor.locator(`[data-comp-palette] [data-comp-layer="${layer}"]`);
}

/** The settings of the selected layer. `data-comp-props` names the layer, and is empty without a selection. */
export function settings(editor: Locator): Locator {
  return editor.locator("[data-comp-props]");
}

/**
 * Selects a layer that is on the grid through its chip. The details panel then shows the live controls and the
 * settings of the layer. Returns the panel.
 */
export async function selectLayer(page: Page, layer: GridLayer): Promise<Locator> {
  const editor: Locator = page.locator("[data-composition-editor]");
  await expect(chip(editor, layer)).toHaveAttribute("data-placed", "true");
  // The server sends the chip before React hydrates the page, and a click before that is lost. A second click on
  // a selected chip changes nothing, so the click can repeat.
  await expect(async () => {
    await chip(editor, layer).click();
    await expect(settings(editor)).toHaveAttribute("data-comp-props", layer, { timeout: 1000 });
  }).toPass();
  return settings(editor);
}

/**
 * Routes the activity socket of a page to a snapshot with `count` chat messages of this moment. The picture of the
 * studio shows the real chat of the owner, so a check of the chat rows needs messages.
 */
export async function chatFeed(page: Page, count: number): Promise<void> {
  await page.routeWebSocket("**/api/activity/**", (socket: WebSocketRoute) => {
    const now: number = Date.now();
    const events: Record<string, unknown>[] = Array.from({ length: count }, (_, index: number) => {
      const text: string = `chat message ${index + 1}`;
      return {
        kind: "chat",
        id: `twitch:m${index + 1}`,
        platform: "twitch",
        channelId: "c1",
        messageId: `m${index + 1}`,
        user: { id: `u${index + 1}`, displayName: `Viewer ${index + 1}` },
        text,
        fragments: [{ type: "text", text }],
        badges: [],
        sentAt: null,
        receivedAt: now + index,
        live: true,
      };
    });
    socket.send(JSON.stringify({ type: "snapshot", events, replay: true }));
  });
}

/** Opens "OBS setup" in the status line when it is closed. Returns the panel with the links for OBS. */
export async function openObsSetup(page: Page): Promise<Locator> {
  const toggle: Locator = page.locator("[data-obs-setup]");
  // A click before React hydrates the page is lost, so the click repeats while the panel is closed.
  await expect(async () => {
    if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true", { timeout: 1000 });
  }).toPass();
  return page.getByRole("region", { name: "Add to OBS" });
}

/**
 * Puts a layer that is off the grid on it through its chip: at the first free place, at its minimum size. The
 * layer is then selected and its settings show.
 */
export async function placeLayer(page: Page, editor: Locator, layer: GridLayer): Promise<void> {
  const done: Promise<unknown> = saved(page);
  await chip(editor, layer).click();
  await done;
}

export const PALETTE_HINT =
  "Select a layer to add it at the first free place. Or drag it onto the grid. To remove a layer, drag it from the grid back here. Select a placed layer to change it.";

/**
 * Clicks an aria-disabled control as a user does. Playwright's own click waits for such a control to become enabled,
 * so this clicks the centre of the control once it shows in the viewport and nothing covers that point.
 */
export async function clickDisabled(page: Page, control: Locator): Promise<void> {
  await control.scrollIntoViewIfNeeded();
  await expect(control).toBeInViewport();
  const box = await control.boundingBox();
  if (!box) throw new Error("The control has no box to click.");
  const x: number = box.x + box.width / 2;
  const y: number = box.y + box.height / 2;
  const hit: boolean = await control.evaluate(
    (element: Element, point: { x: number; y: number }): boolean =>
      element.contains(document.elementFromPoint(point.x, point.y)),
    { x, y },
  );
  expect(hit, "nothing covers the control").toBe(true);
  await page.mouse.click(x, y);
}

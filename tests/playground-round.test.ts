import { describe, expect, it } from "vitest";
import type { ActivityChat } from "../app/lib/activity";
import {
  COMMAND_COOLDOWN_TICKS,
  PAD_CLEAR_COLS,
  ROUND_RESULT_TICKS,
  ROUND_TICKS,
  TICK_HZ,
  TILE,
  ZONE_TILES,
} from "../app/lib/playground/constants";
import type { Participant } from "../app/lib/playground/crowd";
import { encodeFrame, parseFrame, type PlaygroundFullFrame } from "../app/lib/playground/protocol";
import { mulberry32, PlaygroundSim, setState } from "../app/lib/playground/sim";
import { blockAt, cellX, colOf, createWorld, gapSpan, solidAt, type World } from "../app/lib/playground/terrain";

/** The bridge round of the character playground (issue #1045, docs/characters.md#bridge-round). */

let seq = 0;

function chat(userId: string, text: string, live = true): ActivityChat {
  seq += 1;
  return {
    kind: "chat",
    id: `twitch:r${seq}`,
    platform: "twitch",
    channelId: "c1",
    messageId: `r${seq}`,
    user: { id: userId, displayName: userId },
    text,
    fragments: [{ type: "text", text }],
    badges: [],
    sentAt: null,
    receivedAt: 1_800_000_000_000,
    live,
  };
}

/** The column where the builders stand: dirt ground outside the gap, the doors and the pad. */
const STAND = 8;

interface Stage {
  sim: PlaygroundSim;
  builders: Participant[];
  tick: (n?: number) => void;
  /** Sends `!build` from builder i and ticks until the builders stand again. */
  build: (i: number, live?: boolean) => void;
}

/** The default horizontal world (32 x 4 cells) with `count` builders that stand still in column STAND. */
function stage(count = 2, cellsW = 32, cellsH = 4): Stage {
  const sim = new PlaygroundSim({ cellsW, cellsH, rng: mulberry32(11), walkSpread: 0 });
  sim.resumeAfter(0);
  for (let i = 0; i < count; i++) sim.receive(chat(`v${i}`, "hello"));
  const builders: Participant[] = sim.list();
  for (const p of builders) {
    p.pendingText = null;
    setState(p, "hold", { x: cellX(STAND), y: sim.world.gy, dir: 1, piloted: true, free: false });
  }
  const tick = (n = 1): void => {
    for (let i = 0; i < n; i++) {
      for (const p of builders) p.lastChat = sim.clock;
      sim.tick();
    }
  };
  return {
    sim,
    builders,
    tick,
    build: (i: number, live = true): void => {
      sim.receive(chat(`v${i}`, "!build", live));
      tick(30);
    },
  };
}

function frame(sim: PlaygroundSim): PlaygroundFullFrame {
  const raw: string = encodeFrame(sim.fullFrame());
  return parseFrame(raw) as PlaygroundFullFrame;
}

describe("the gap of a bridge round", (): void => {
  it("is a third of the world in the longest free run, outside the doors and the pad", (): void => {
    const sizes: [number, number][] = [
      [32, 4],
      [12, 4],
      [18, 6],
      [32, 18],
    ];
    for (const [cellsW, cellsH] of sizes) {
      const world: World = createWorld(cellsW, cellsH);
      const { from, to } = gapSpan(world);
      expect(to).toBeGreaterThanOrEqual(from);
      expect(to - from + 1).toBeLessThanOrEqual(Math.round(world.cols / 3));
      expect(from * TILE).toBeGreaterThanOrEqual(ZONE_TILES * TILE);
      expect((to + 1) * TILE).toBeLessThanOrEqual(world.w - ZONE_TILES * TILE);
      const pad: number = colOf(world.padX);
      expect(from > pad + PAD_CLEAR_COLS || to < pad - PAD_CLEAR_COLS).toBe(true);
    }
    expect(gapSpan(createWorld(32, 4))).toEqual({ from: 17, to: 29 });
    expect(gapSpan(createWorld(12, 4))).toEqual({ from: 7, to: 8 });
  });

  it("opens under the builds and the characters there, and dig cannot break it", (): void => {
    const { sim, builders, tick } = stage(1);
    const p: Participant = builders[0];
    sim.terrain.blocks[20] = { kind: "dirt", dir: 1, stage: 0, seq: 1 };
    sim.terrain.count = 1;
    setState(p, "hold", { x: cellX(20), y: sim.world.gy, dir: 1, piloted: true, free: false });
    sim.bridge.start();
    expect(frame(sim).terrain.ground.slice(17, 30)).toBe("3".repeat(13));
    tick(20);
    expect(blockAt(sim.world, sim.terrain, 20, 0)).toBeNull();
    expect(["fall", "gone", "respawn"]).toContain(p.state);
    // A dig on a plank shows the red cross: a plank is not dirt to break. Tile 17 is dirt under the gap.
    expect(sim.terrain.tiles[17].kind).toBe("d");
    sim.bridge.lay();
    setState(p, "hold", { x: cellX(17), y: sim.world.gy, dir: 1, piloted: true, free: false });
    sim.perform(p, "dig");
    tick(20);
    expect(p.mark).toBeGreaterThan(0);
    expect(sim.terrain.tiles[17].stage).toBe(0);
    expect(solidAt(sim.terrain, cellX(17))).toBe(true);
  });
});

describe("a bridge round", (): void => {
  it("takes one plank for each !build, from the two edges to the middle, and is won by the last plank", (): void => {
    const { sim, build, tick } = stage(2);
    sim.bridge.start();
    build(0);
    expect(frame(sim).mode.round).toEqual({ laid: 1, need: 13, seconds: 59, result: null });
    expect(solidAt(sim.terrain, cellX(17))).toBe(true);
    expect(solidAt(sim.terrain, cellX(29))).toBe(false);
    build(1);
    expect(frame(sim).terrain.ground.slice(17, 30)).toBe(`p${"3".repeat(11)}p`);
    for (let i = 2; i < 13; i++) {
      tick(COMMAND_COOLDOWN_TICKS);
      build(i % 2);
    }
    const won = frame(sim);
    expect(won.mode.round).toMatchObject({ laid: 13, need: 13, result: "won" });
    expect(won.terrain.ground.slice(17, 30)).toBe("p".repeat(13));
    // A plank is ground that nothing breaks while the result shows.
    expect(sim.terrain.tiles.slice(17, 30).every((tile) => tile.stage === 0)).toBe(true);
    tick(ROUND_RESULT_TICKS);
    const closed = frame(sim);
    expect(closed.mode.round).toBeUndefined();
    expect(closed.terrain.ground.slice(17, 30)).not.toMatch(/[3p]/);
    expect(sim.bridge.state).toBeNull();
  });

  it("is lost when the time runs out, and counts only running time", (): void => {
    const { sim, build, tick } = stage(1);
    sim.bridge.start();
    build(0);
    sim.stop();
    sim.pause();
    // Registry mode and a pause do not use the time of the round.
    sim.skip(ROUND_TICKS * 2);
    sim.resume();
    sim.resumeAfter(0);
    expect(sim.bridge.view()).toMatchObject({ laid: 1, seconds: 59, result: null });
    tick(ROUND_TICKS - 30 - 1);
    expect(sim.bridge.view()?.result).toBeNull();
    tick(1);
    expect(sim.bridge.view()).toEqual({ laid: 1, need: 13, seconds: 0, result: "lost" });
    tick(ROUND_RESULT_TICKS);
    expect(sim.bridge.view()).toBeNull();
    expect(sim.terrain.gap).toBeNull();
  });

  it("keeps the command cooldown: a second !build within 3 s lays no plank", (): void => {
    const { sim, build } = stage(1);
    sim.bridge.start();
    build(0);
    build(0);
    expect(sim.bridge.view()?.laid).toBe(1);
  });

  it("never lays a plank for a message that is not live chat", (): void => {
    const { sim, build } = stage(1);
    sim.bridge.start();
    build(0, false);
    expect(sim.bridge.view()?.laid).toBe(0);
  });

  it("does not run a queued !build again after a checkpoint, and keeps the planks and the time", (): void => {
    const { sim, build, tick } = stage(2);
    sim.bridge.start();
    build(0);
    tick(TICK_HZ);
    // Builder 1 sends `!build` while it digs: the command waits in the queue when the checkpoint is taken.
    sim.perform(sim.list()[1], "dig");
    sim.receive(chat("v1", "!build"));
    const raw: string = sim.checkpoint();
    const restored = PlaygroundSim.restore(raw, { rng: mulberry32(11), walkSpread: 0 });
    expect(restored.bridge.view()).toEqual(sim.bridge.view());
    restored.resumeAfter(0);
    for (let i = 0; i < 120; i++) {
      for (const p of restored.list()) p.lastChat = restored.clock;
      restored.tick();
    }
    expect(restored.bridge.view()?.laid).toBe(1);
    expect(frame(restored).terrain.ground.slice(17, 30)).toBe(`p${"3".repeat(12)}`);
  });

  it("builds stairs for !build outside a round and while the result shows", (): void => {
    const { sim, builders, build, tick } = stage(1);
    build(0);
    expect(blockAt(sim.world, sim.terrain, STAND + 1, 0)).toMatchObject({ kind: "stair" });
    sim.bridge.start();
    sim.bridge.state = { left: ROUND_RESULT_TICKS, result: "lost", spare: 0 };
    tick(COMMAND_COOLDOWN_TICKS);
    setState(builders[0], "hold", { x: cellX(STAND - 3), y: sim.world.gy, dir: 1, piloted: true, free: false });
    build(0);
    expect(blockAt(sim.world, sim.terrain, STAND - 2, 0)).toMatchObject({ kind: "stair" });
    expect(sim.bridge.view()?.laid).toBe(0);
  });

  it("ends without a result on stop and on reset, and goes on in the gap of a new world", (): void => {
    const { sim, build } = stage(1);
    sim.bridge.start();
    build(0);
    sim.resize(18, 6);
    expect(sim.bridge.view()).toMatchObject({ laid: 1, need: 5, result: null });
    sim.bridge.stop();
    expect(sim.bridge.view()).toBeNull();
    expect(frame(sim).terrain.ground).not.toMatch(/[3p]/);
    sim.bridge.start();
    sim.reset();
    expect(sim.bridge.state).toBeNull();
    expect(sim.terrain.gap).toBeNull();
  });
});

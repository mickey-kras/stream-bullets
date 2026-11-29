import { ROUND_RESULT_TICKS, ROUND_TICKS, TICK_HZ } from "./constants";
import type { RoundView } from "./protocol";
import { type Gap, openGap, type Terrain, type World } from "./terrain";

/**
 * The bridge round of the playground (issue #1045, docs/characters.md#bridge-round). The owner starts it, a gap opens
 * in the ground (Terrain.gap), and each `!build` lays one plank. The round counts only running ticks: the sim calls
 * `tick()` only while the playground runs.
 */

/**
 * The state of a round. `left` is the ticks of running time left: of the round while it has no result, then of the
 * result. `spare` is the ticks that the round had left when it ended.
 */
export interface Round {
  left: number;
  result: "won" | "lost" | null;
  spare: number;
}

/** A round in the checkpoint: its state and the planks of its gap. */
export type RoundRecord = Round & { laid: number };

/** What the round uses of the playground. The sim makes a new world and terrain on a resize or a reset. */
interface RoundHost {
  world: World;
  terrain: Terrain;
}

function full(gap: Gap): boolean {
  return gap.laid > gap.to - gap.from;
}

export class BridgeRound {
  /** The round, or null. */
  state: Round | null = null;

  constructor(private readonly host: RoundHost) {}

  /** The round takes planks: it runs and has no result yet. */
  get open(): boolean {
    return this.state?.result === null;
  }

  /** Starts a round, also in place of a round that runs. The gap opens: what stands on it falls. */
  start(): void {
    this.state = { left: ROUND_TICKS, result: null, spare: 0 };
    openGap(this.host.world, this.host.terrain, 0);
  }

  /** Ends the round without a result: the gap closes at once. */
  stop(): void {
    this.state = null;
    this.host.terrain.gap = null;
  }

  /** Lays the next plank. The last plank wins the round. False when the round takes no planks. */
  lay(): boolean {
    const gap: Gap | null = this.host.terrain.gap;
    if (!this.state || !this.open || !gap) return false;
    gap.laid += 1;
    if (full(gap)) this.end("won");
    return true;
  }

  /** One running tick: the time runs out, or the result ends and the gap closes. */
  tick(): void {
    if (!this.state || --this.state.left > 0) return;
    if (this.state.result === null) this.end("lost");
    else this.stop();
  }

  /** After a new world: the round goes on in its gap, with the `laid` planks that fit it. */
  reopen(laid: number): void {
    if (!this.state) return;
    const gap: Gap = openGap(this.host.world, this.host.terrain, laid);
    if (this.open && full(gap)) this.end("won");
  }

  /** The round as the frames and the owner's status show it, or null. */
  view(): RoundView | null {
    const gap: Gap | null = this.host.terrain.gap;
    if (!this.state || !gap) return null;
    const { left, result, spare } = this.state;
    return {
      laid: gap.laid,
      need: gap.to - gap.from + 1,
      seconds: Math.ceil((result === null ? left : spare) / TICK_HZ),
      result,
    };
  }

  record(): RoundRecord | null {
    return this.state && { ...this.state, laid: this.host.terrain.gap?.laid ?? 0 };
  }

  restore(record: RoundRecord | null): void {
    if (!record) return;
    const { laid, ...state } = record;
    this.state = state;
    openGap(this.host.world, this.host.terrain, laid);
  }

  /** The result shows for ROUND_RESULT_TICKS. */
  private end(result: "won" | "lost"): void {
    this.state = { left: ROUND_RESULT_TICKS, result, spare: this.state?.left ?? 0 };
  }
}

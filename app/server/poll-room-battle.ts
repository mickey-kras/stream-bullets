import type { MashPhase } from "../types";

// Keep active battles in memory. Persist each tap to `tap_journal` before acknowledgement; flush totals to D1
// every second. Recover journals after eviction/deploy. Per-player cumulative totals make repeated writes
// idempotent.
export interface Battle {
  id: string;
  sides: number;
  phase: MashPhase;
  startsAt: number | null;
  endsAt: number | null;
  writable: boolean;
  // Durable taps at load plus every tap counted since.
  totals: number[];
  // Per-player D1 totals at load plus newly accepted taps.
  mine: Map<string, number>;
  mineAssisted: Map<string, number>;
  players: Set<string>;
  assistedPlayers: Set<string>;
  sideOf: Map<string, Promise<number | null>>;
  // When D1 last gave each side (none for sides from stored taps): blocks and restrictions apply after a recheck.
  sideAt: Map<string, number>;
  tapSide: Map<string, number>; // The side of the accepted taps: flush() writes them under it.
  // Players pending a D1 flush.
  pending: Set<string>;
  seqs: Map<WebSocket, number>;
  // Last five ticks for the host tap-rate display.
  recent: number[];
  tickTaps: number;
  dirty: boolean;
  flushing: boolean;
  finishing: boolean;
  lastFlush: number;
}

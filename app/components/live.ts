import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { catch as fallback, z } from "zod";
import { MASH_PHASES, OVERLAY_MESSAGE_STYLES } from "../../db/enums";
import { storedLayersSchema } from "../lib/overlay-layers";
import type { LiveSnapshot, MashTick, OverlayPublic } from "../types";
import { detached } from "../lib/detached";

const count = z.number().int().nonnegative();
const time = z.number().int().nullable();
const mashSchema = z.object({
  durationS: z.number().int().min(10).max(120),
  phase: z.enum(MASH_PHASES),
  startsAt: time,
  endsAt: time,
  winner: z.number().int().min(-1).max(3).nullable(),
  totals: z.array(count).max(4),
  players: count,
  assisted: count,
});
const overlaySchema = z.object({
  showResults: z.boolean(),
  message: z.string().max(120),
  messageStyle: z.enum(OVERLAY_MESSAGE_STYLES),
  // A missing or bad value (an older server) reads as a banner that stays.
  messageHideAfter: fallback(count, 0),
  messageUntil: fallback(count, 0),
  // A missing value (an older server) reads as fresh defaults.
  layers: storedLayersSchema,
  // A missing or bad value (an older server) reads as no chat test.
  chatTestUntil: fallback(count, 0),
  revision: count,
});
const snapshotSchema = z.object({
  type: z.literal("snapshot"),
  revision: count,
  serverNow: count,
  polls: z
    .array(
      z.object({
        id: z.string().uuid(),
        title: z.string().max(160),
        kind: z.enum(["choice", "binary", "mash"]),
        options: z.array(z.string().max(80)).min(2).max(6),
        endsAt: z.number().int().nullable(),
        revealed: z.boolean(),
        counts: z.array(count).max(6).nullable(),
        total: count,
        mash: mashSchema.nullable().default(null),
        // A missing value (an older server) reads as a viewer poll: automatic overlay selection then skips it.
        byOwner: z.boolean().default(false),
      }),
    )
    .max(100),
  overlay: overlaySchema.nullable().optional(),
});
const tickSchema = z.object({
  type: z.literal("mash"),
  id: z.string().uuid(),
  phase: z.enum(MASH_PHASES),
  totals: z.array(count).max(4),
  left: count,
  endsAt: time,
  players: count,
  assisted: count,
  tps: count,
  serverNow: count,
});
const ackSchema = z.object({ type: z.literal("mash-ack"), id: z.string().uuid(), mine: count });
const deniedSchema = z.object({
  type: z.literal("mash-denied"),
  id: z.string().uuid(),
  reason: z.enum(["sign-in", "closed", "pick"]),
});
const sourceStateSchema = z.object({ count, seenAt: count.nullable() });
// The numbers for the page, and for each output. A room from before the two outputs sends no `outputs`.
const overlaySourcesSchema = sourceStateSchema.extend({
  outputs: z.object({ horizontal: sourceStateSchema, vertical: sourceStateSchema }).optional(),
});
// The owner's sockets also get `sources` in this message. An older script ignores the key.
const overlayMessageSchema = z.object({
  type: z.literal("overlay"),
  overlay: overlaySchema,
  sources: overlaySourcesSchema.optional(),
});

/** The OBS sources of a page, for its owner: how many are connected, and when one last connected or went away. */
export type OverlaySources = z.infer<typeof overlaySourcesSchema>;
/** The OBS sources of one output, or of the page. */
export type SourceState = z.infer<typeof sourceStateSchema>;

/** The OBS sources of one output. Without the numbers of each output, all sources are horizontal. */
export function outputSources(sources: OverlaySources, output: "horizontal" | "vertical"): SourceState {
  if (sources.outputs) return sources.outputs[output];
  return output === "horizontal" ? { count: sources.count, seenAt: sources.seenAt } : { count: 0, seenAt: null };
}

export type LiveStatus = "connecting" | "live" | "reconnecting" | "offline";
export type MashDenial = z.infer<typeof deniedSchema>["reason"];

// Shared live battle state: totals, accepted taps and refusals.
export interface MashLive {
  ticks: Readonly<Record<string, MashTick>>;
  mine: Readonly<Record<string, number>>;
  denied: Readonly<Record<string, MashDenial>>;
  // Run start associated with mine/denied; null before starting.
  runs: Readonly<Record<string, number | null>>;
}

const emptyMash: MashLive = { ticks: {}, mine: {}, denied: {}, runs: {} };
// Ping interval prevents idle disconnection.
const PING_INTERVAL_MS = 20_000;
/** A page reloads its data at most this often from live changes, plus jitter, so busy rooms stay under the IP limit. */
export const REVALIDATE_INTERVAL_MS = 5000;
const REVALIDATE_JITTER_MS = 2500;
let mashLive: MashLive = emptyMash;
let liveSocket: WebSocket | null = null;
const mashListeners = new Set<() => void>();

function setMashLive(change: (current: MashLive) => MashLive): void {
  const next: MashLive = change(mashLive);
  if (next === mashLive) return;
  mashLive = next;
  for (const listener of mashListeners) listener();
}

// Clear taps/refusals when the run changes; never carry scores into a restart.
export function withSnapshotRuns(current: MashLive, snapshot: Pick<LiveSnapshot, "polls">): MashLive {
  let next: MashLive = current;
  for (const poll of snapshot.polls) {
    if (!poll.mash) continue;
    const startsAt: number | null = poll.mash.phase === "setup" ? null : poll.mash.startsAt;
    if (next.runs[poll.id] === startsAt) continue;
    const mine: Record<string, number> = { ...next.mine };
    const denied: Record<string, MashDenial> = { ...next.denied };
    delete mine[poll.id];
    delete denied[poll.id];
    next = { ...next, mine, denied, runs: { ...next.runs, [poll.id]: startsAt } };
  }
  return next;
}

function subscribeMash(listener: () => void): () => void {
  mashListeners.add(listener);
  return (): void => {
    mashListeners.delete(listener);
  };
}

export function useMashLive(): MashLive {
  return useSyncExternalStore(
    subscribeMash,
    (): MashLive => mashLive,
    (): MashLive => emptyMash,
  );
}

// Return false when disconnected.
export function sendLive(message: object): boolean {
  if (liveSocket?.readyState !== WebSocket.OPEN) return false;
  liveSocket.send(JSON.stringify(message));
  return true;
}

// Handle non-snapshot messages; return whether one matched.
function handleSideMessage(
  message: unknown,
  onOverlay: (overlay: OverlayPublic) => void,
  onSources: (sources: OverlaySources) => void,
): boolean {
  const tick = tickSchema.safeParse(message);
  if (tick.success) {
    setMashLive((current: MashLive) => ({ ...current, ticks: { ...current.ticks, [tick.data.id]: tick.data } }));
    return true;
  }
  const ack = ackSchema.safeParse(message);
  if (ack.success) {
    setMashLive((current: MashLive) => ({ ...current, mine: { ...current.mine, [ack.data.id]: ack.data.mine } }));
    return true;
  }
  const denied = deniedSchema.safeParse(message);
  if (denied.success) {
    setMashLive((current: MashLive) => ({
      ...current,
      denied: { ...current.denied, [denied.data.id]: denied.data.reason },
    }));
    return true;
  }
  const overlay = overlayMessageSchema.safeParse(message);
  if (overlay.success) {
    onOverlay(overlay.data.overlay);
    if (overlay.data.sources) onSources(overlay.data.sources);
    return true;
  }
  return false;
}

export function useLivePolls(
  handle: string,
  enabled = true,
  // OBS URL key reserves an owner seat.
  overlayKey: string | null = null,
  /** Never goes offline: keeps retrying (an unattended OBS source has nobody to press Reconnect). */
  persistent = false,
): {
  snapshot: LiveSnapshot | null;
  status: LiveStatus;
  reconnect: () => void;
  /** Only the owner's socket gets this. Null before its first message. */
  overlaySources: OverlaySources | null;
} {
  const [snapshot, setSnapshot] = useState<LiveSnapshot | null>(null);
  const [overlaySources, setOverlaySources] = useState<OverlaySources | null>(null);
  const [status, setStatus] = useState<LiveStatus>("connecting");
  const [retry, setRetry] = useState<number>(0);
  const session: string = `${handle}:${enabled}:${retry}`;
  const [previousSession, setPreviousSession] = useState<string>(session);
  if (previousSession !== session) {
    setPreviousSession(session);
    setSnapshot(null);
    setStatus("connecting");
  }
  useEffect(() => {
    if (!enabled) return;
    let active: boolean = true;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let pinger: ReturnType<typeof setInterval> | undefined;
    let attempts: number = 0;
    let healthySince: number | null = null;
    let waiting: boolean = false;
    function armWatchdog(current: WebSocket): void {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        setStatus("reconnecting");
        current.close();
      }, 90_000);
    }
    function updateSnapshot(next: LiveSnapshot): void {
      setSnapshot((previous: LiveSnapshot | null) =>
        !previous ||
        next.revision > previous.revision ||
        (next.revision === previous.revision && next.serverNow >= previous.serverNow)
          ? next
          : previous,
      );
    }
    function updateOverlay(overlay: OverlayPublic): void {
      setSnapshot((previous: LiveSnapshot | null) => (previous ? { ...previous, overlay } : previous));
    }
    function receive(current: WebSocket, data: string): void {
      if (data === "pong") return;
      const message: unknown = JSON.parse(data);
      if (typeof message === "object" && message !== null && "type" in message && message.type === "unavailable") {
        setStatus("reconnecting");
        current.close();
        return;
      }
      if (handleSideMessage(message, updateOverlay, setOverlaySources)) return;
      const parsed = snapshotSchema.safeParse(message);
      if (!parsed.success) {
        current.close(1002, "Invalid snapshot");
        return;
      }
      healthySince ??= Date.now();
      if (Date.now() - healthySince >= 60_000) attempts = 0;
      setStatus("live");
      armWatchdog(current);
      setMashLive((mash: MashLive) => withSnapshotRuns(mash, parsed.data));
      updateSnapshot(parsed.data);
    }
    function ping(current: WebSocket): void {
      if (current.readyState === WebSocket.OPEN) current.send("ping");
    }
    function connect(): void {
      waiting = false;
      if (!active) return;
      const url: URL = new URL(`/api/live/${encodeURIComponent(handle)}`, globalThis.location.origin);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      if (overlayKey) url.searchParams.set("key", overlayKey);
      socket = new WebSocket(url);
      const current: WebSocket = socket;
      healthySince = null;
      armWatchdog(current);
      current.onopen = (): void => {
        if (!active) return;
        liveSocket = current;
        setStatus("connecting");
        if (pinger) clearInterval(pinger);
        pinger = setInterval(ping, PING_INTERVAL_MS, current);
      };
      current.onmessage = (event: MessageEvent<unknown>): void => {
        if (!active || typeof event.data !== "string" || event.data.length > 128 * 1024) return;
        try {
          receive(current, event.data);
        } catch {
          current.close(1002, "Invalid snapshot");
        }
      };
      current.onerror = (): void => {
        current.close();
      };
      current.onclose = (): void => {
        if (liveSocket === current) liveSocket = null;
        if (pinger) clearInterval(pinger);
        if (!active) return;
        if (watchdog) clearTimeout(watchdog);
        attempts += 1;
        if (attempts > 8 && !persistent) {
          setStatus("offline");
          return;
        }
        setStatus("reconnecting");
        const ceiling: number = Math.min(30_000, 1000 * 2 ** (Math.min(attempts, 16) - 1));
        const jitter: number = crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
        waiting = true;
        timer = setTimeout(connect, ceiling * (0.5 + jitter * 0.5));
      };
    }
    /** The network or the tab came back: retry now instead of waiting out the backoff. */
    function wake(): void {
      if (!waiting || document.visibilityState === "hidden") return;
      if (timer) clearTimeout(timer);
      connect();
    }
    connect();
    if (persistent) {
      globalThis.addEventListener("online", wake);
      document.addEventListener("visibilitychange", wake);
    }
    return (): void => {
      active = false;
      if (persistent) {
        globalThis.removeEventListener("online", wake);
        document.removeEventListener("visibilitychange", wake);
      }
      if (timer) clearTimeout(timer);
      if (watchdog) clearTimeout(watchdog);
      if (pinger) clearInterval(pinger);
      socket?.close();
    };
  }, [handle, enabled, retry, overlayKey, persistent]);
  return { snapshot, status, reconnect: (): void => setRetry((value: number) => value + 1), overlaySources };
}

export function useServerTime(serverNow: number, intervalMs = 1000): number {
  const [clock, setClock] = useState<{ source: number; now: number }>({ source: serverNow, now: serverNow });
  useEffect(() => {
    const offset: number = serverNow - Date.now();
    const timer = setInterval(() => setClock({ source: serverNow, now: Date.now() + offset }), intervalMs);
    return (): void => clearInterval(timer);
  }, [serverNow, intervalMs]);
  return clock.source === serverNow ? clock.now : serverNow;
}

export function useLiveRevalidation(
  status: LiveStatus,
  revision: number | undefined,
  revalidate: () => Promise<void>,
  enabled = true,
): void {
  const observed = useRef<string>("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** When the last live reload started, or until when the next one waits (leading + trailing throttle). */
  const next = useRef<number>(0);
  const latest = useRef<() => Promise<void>>(revalidate);
  useEffect(() => {
    latest.current = revalidate;
  }, [revalidate]);
  useEffect(() => {
    const key: string = `${enabled}:${status}:${revision ?? ""}`;
    if (observed.current === key) return;
    observed.current = key;
    // A pending reload already covers this change: it fetches the newest data when it runs.
    if (!enabled || status !== "live" || timer.current) return;
    const delay: number = Math.max(400, next.current - Date.now());
    timer.current = setTimeout(() => {
      timer.current = null;
      const jitter: number = crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;
      next.current = Date.now() + REVALIDATE_INTERVAL_MS + jitter * REVALIDATE_JITTER_MS;
      detached(latest.current());
    }, delay);
  }, [status, revision, enabled]);
  const disconnected: boolean = enabled && status !== "live";
  useEffect(() => {
    if (!disconnected) return;
    const fallback = setInterval(() => {
      void revalidate();
    }, 30_000);
    return (): void => clearInterval(fallback);
  }, [disconnected, revalidate]);
  useEffect(
    () => (): void => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      observed.current = "";
    },
    [],
  );
}

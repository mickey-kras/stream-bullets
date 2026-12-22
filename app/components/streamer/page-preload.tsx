import { useEffect, useState, type FocusEvent, type PointerEvent, type ReactNode } from "react";
import { useFetcher } from "react-router";
import { detached } from "../../lib/detached";
import { MAX_PRELOADS, preloadHref, wantsPreload } from "../../lib/page-preload";

// Preloads of streamer page addresses (docs/performance.md). The router runs each one as a fetcher, through the
// client loader of the page, which keeps the data (app/lib/page-preload.ts). Each fetcher is removed once its load
// ends: the router revalidates mounted fetchers after each action, which would load the address again for nothing.

/** A pointer that rests this long on a link preloads it. */
const HOVER_MS = 60;

type Listener = (href: string) => void;
const hosts = new Set<Listener>();
let hoverTimer: ReturnType<typeof setTimeout> | undefined;

function saveData(): boolean {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  return connection?.saveData === true;
}

/** Preload a streamer page address: path and query, as the link or the navigation names it. */
export function preloadPage(href: string): void {
  if (globalThis.location === undefined || saveData()) return;
  const absolute = new URL(href, globalThis.location.href);
  if (absolute.origin !== globalThis.location.origin) return;
  const path: string = `${absolute.pathname}${absolute.search}`;
  if (!wantsPreload(path)) return;
  for (const host of hosts) host(path);
}

/** Handlers that preload `href` on hover, keyboard focus, and the press that comes before a click or tap. */
export function preloadIntent(href: string): {
  onPointerEnter: (event: PointerEvent<HTMLElement>) => void;
  onPointerLeave: () => void;
  onPointerDown: () => void;
  onFocus: (event: FocusEvent<HTMLElement>) => void;
} {
  return {
    onPointerEnter: (event: PointerEvent<HTMLElement>): void => {
      if (event.pointerType !== "mouse") return;
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout((): void => preloadPage(href), HOVER_MS);
    },
    onPointerLeave: (): void => clearTimeout(hoverTimer),
    onPointerDown: (): void => preloadPage(href),
    onFocus: (event: FocusEvent<HTMLElement>): void => {
      if (event.currentTarget.matches(":focus-visible")) preloadPage(href);
    },
  };
}

function Preload({ href, onDone }: Readonly<{ href: string; onDone: (href: string) => void }>): null {
  const fetcher = useFetcher({ key: `preload:${href}` });
  const { load } = fetcher;
  useEffect(() => {
    let active = true;
    // The client loader catches each failure of a preload: this load always ends without an error.
    detached(
      load(preloadHref(href)).finally((): void => {
        if (active) onDone(href);
      }),
    );
    return (): void => {
      active = false;
    };
  }, [href, load, onDone]);
  return null;
}

/** Runs the preloads of the page. Mount one while a streamer page is on screen. */
export function PagePreloads(): ReactNode {
  const [pending, setPending] = useState<readonly string[]>([]);
  useEffect(() => {
    const add: Listener = (href: string): void =>
      setPending((current) =>
        current.includes(href) || current.length >= MAX_PRELOADS ? current : [...current, href],
      );
    hosts.add(add);
    return (): void => {
      hosts.delete(add);
    };
  }, []);
  const [done] = useState(
    () =>
      (href: string): void =>
        setPending((current) => current.filter((item: string) => item !== href)),
  );
  return pending.map((href: string) => <Preload key={href} href={href} onDone={done} />);
}

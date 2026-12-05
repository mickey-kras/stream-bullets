import { useSyncExternalStore } from "react";
import { intlLocale, t } from "../../i18n";
import { hasWeekday } from "../../lib/schedule";
import type { StreamEvent, StreamEventStatus, StreamLink, StreamPlatform } from "../../types";
import type { IconName } from "../ui/icon";

const noop = (): (() => void) => () => undefined;

function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

// Use UTC for SSR/hydration, then the viewer's zone. External-store snapshots preserve hydration equality.
export function useViewerZone(): string {
  return useSyncExternalStore(noop, browserZone, () => "UTC");
}

// Below 700px (43.75em), offer only Feed and Day.
export function useNarrow(): boolean {
  return useSyncExternalStore(
    (change: () => void) => {
      const query = globalThis.matchMedia?.("(max-width: 43.75em)");
      query?.addEventListener("change", change);
      return () => query?.removeEventListener("change", change);
    },
    () => Boolean(globalThis.matchMedia?.("(max-width: 43.75em)").matches),
    () => false,
  );
}

// Brand names stay as they are; "Other" is read in the language of the reader each time.
export const platformLabel: Readonly<Record<StreamPlatform, string>> = {
  twitch: "Twitch",
  youtube: "YouTube",
  kick: "Kick",
  tiktok: "TikTok",
  get other(): string {
    return t("schedule.platform.other");
  },
};

// Each platform of the stream, the owner's own first.
export function streamLinks(event: StreamEvent): StreamLink[] {
  return [{ platform: event.platform, url: event.publishedUrl ?? event.url }, ...event.alsoOn];
}

export function platformsLabel(event: StreamEvent): string {
  return streamLinks(event)
    .map((link: StreamLink): string => platformLabel[link.platform])
    .join(", ");
}

export const platformIcon: Record<StreamPlatform, IconName> = {
  twitch: "twitch",
  youtube: "youtube",
  kick: "kick",
  tiktok: "tiktok",
  other: "globe",
};

export const statusIcon: Record<StreamEventStatus, IconName> = {
  scheduled: "timer",
  live: "live",
  ended: "check",
  cancelled: "close",
};

export function statusWord(status: StreamEventStatus): string {
  return t(`schedule.status.${status}`);
}

// A stream that the owner took off the schedule shows that in place of its status. Only the owner gets it.
export function eventIcon(event: Pick<StreamEvent, "status" | "hidden">): IconName {
  return event.hidden ? "eye-off" : statusIcon[event.status];
}

export function eventWord(event: Pick<StreamEvent, "status" | "hidden">): string {
  return event.hidden ? t("schedule.hidden") : statusWord(event.status);
}

function format(time: number, zone: string, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(intlLocale(), { timeZone: zone, ...options }).format(new Date(time));
}

export function timeOf(time: number, zone: string): string {
  return format(time, zone, { hour: "numeric", minute: "2-digit" });
}

export function hourLabel(time: number, zone: string): string {
  return timeOf(time, zone).replace(":00", "");
}

export function dayOf(time: number, zone: string): string {
  return format(time, zone, { weekday: "short", month: "short", day: "numeric" });
}

export function longDay(time: number, zone: string): string {
  return format(time, zone, { weekday: "long", month: "long", day: "numeric" });
}

export function weekdayShort(time: number, zone: string): string {
  return format(time, zone, { weekday: "short" });
}

export function zoneLabel(time: number, zone: string): string {
  return (
    new Intl.DateTimeFormat(intlLocale(), { timeZone: zone, timeZoneName: "short" })
      .formatToParts(new Date(time))
      .find((part: Intl.DateTimeFormatPart) => part.type === "timeZoneName")?.value ?? zone
  );
}

export function whenLine(event: StreamEvent, zone: string): string {
  const end = event.startsAt + event.durationMin * 60_000;
  return `${dayOf(event.startsAt, zone)} · ${timeOf(event.startsAt, zone)} – ${timeOf(end, zone)} · ${zoneLabel(event.startsAt, zone)}`;
}

function unit(value: number, name: "hour" | "minute"): string {
  return new Intl.NumberFormat(intlLocale(), { style: "unit", unit: name, unitDisplay: "short" }).format(value);
}

export function durationLabel(minutes: number): string {
  if (minutes < 60) return unit(minutes, "minute");
  const rest = minutes % 60;
  const remainder: string = rest ? ` ${unit(rest, "minute")}` : "";
  return `${unit(Math.floor(minutes / 60), "hour")}${remainder}`;
}

// Localize weekday bits using 2026-11-01 (Sunday) as the anchor.
export function repeatLabel(mask: number): string {
  const names: string[] = [];
  for (let day = 0; day < 7; day += 1)
    if (hasWeekday(mask, day)) names.push(format(Date.UTC(2026, 10, 1 + day, 12), "UTC", { weekday: "short" }));
  return new Intl.ListFormat(intlLocale(), { style: "short", type: "conjunction" }).format(names);
}

export function countdown(start: number, now: number): string {
  const diff = Math.max(0, start - now);
  const relative = new Intl.RelativeTimeFormat(intlLocale(), { numeric: "auto" });
  let text = relative.format(Math.round(diff / 60_000), "minute");
  if (diff >= 86_400_000) text = relative.format(Math.round(diff / 86_400_000), "day");
  else if (diff >= 3_600_000) text = relative.format(Math.round(diff / 3_600_000), "hour");
  return t("schedule.startsIn", { when: text });
}

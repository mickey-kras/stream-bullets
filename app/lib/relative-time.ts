// A short relative time, for example "5 minutes ago" or "yesterday", in the language of the reader.

const UNITS: readonly (readonly [number, number, Intl.RelativeTimeFormatUnit])[] = [
  [60, 1, "second"],
  [3600, 60, "minute"],
  [86_400, 3600, "hour"],
  [604_800, 86_400, "day"],
  [2_592_000, 604_800, "week"],
  [31_536_000, 2_592_000, "month"],
  [Number.POSITIVE_INFINITY, 31_536_000, "year"],
];

const formats = new Map<string, Intl.RelativeTimeFormat>();

/** `locale` is an Intl tag. `now` is for tests. */
export function relativeTime(time: number, locale: string, now: number = Date.now()): string {
  const seconds: number = Math.round((time - now) / 1000);
  const [, size, unit] = UNITS.find(([limit]) => Math.abs(seconds) < limit) ?? [0, 31_536_000, "year"];
  let format: Intl.RelativeTimeFormat | undefined = formats.get(locale);
  if (format === undefined) {
    format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    formats.set(locale, format);
  }
  return format.format(Math.round(seconds / size), unit);
}

/** The full date and time, for a tooltip next to a relative time. */
export function absoluteTime(time: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(time);
}

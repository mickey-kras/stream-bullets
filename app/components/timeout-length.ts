import { intlLocale } from "../i18n";
import type { TimeoutSeconds } from "../lib/chat-moderation";

/** A timeout length in words of the locale, for example "10 minutes" or "1 hour". */
export function lengthText(seconds: TimeoutSeconds): string {
  const unit: "minute" | "hour" = seconds < 3600 ? "minute" : "hour";
  const count: number = unit === "minute" ? seconds / 60 : seconds / 3600;
  return new Intl.NumberFormat(intlLocale(), { style: "unit", unit, unitDisplay: "long" }).format(count);
}

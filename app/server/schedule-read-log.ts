/**
 * Logs a schedule read of a platform that gave no list, and gives the null of that read. `quota`: no YouTube quota
 * is left. `pages`: the channel has more scheduled streams than the read takes. Private YouTube broadcasts and old
 * ones that never started also fill the pages. The log has no token, no ID, and no title.
 */
export function unread(platform: "twitch" | "youtube", cause: "quota" | "pages"): null {
  console.warn("schedule_read_failed", { platform, cause });
  return null;
}

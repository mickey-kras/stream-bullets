import type { AppEnv } from "../env";
import { t } from "../i18n";
import { fitReply, safeReply, type ChatBotCommand } from "../lib/chat-bot";
import { allContentSources, type ContentSource } from "../lib/overlay-layers";
import { paths } from "../lib/shell";
import { getOverlaySnapshot } from "./data.server";
import { getOrigin } from "./http.server";
import { readLayers } from "./playground-host";
import { notHeld } from "./poll-sql";

/**
 * The answers of the built-in commands (docs/chat-bot.md): what is on stream now, with a link to its public page.
 * Each answer reads only what its command needs. The texts are English: the app stores no language for an owner.
 */

const RELATIVE = new Intl.RelativeTimeFormat("en-US", { numeric: "auto" });

/** The public page of the streamer with a view, on the origin of the app. */
function pageLink(env: AppEnv, handle: string, view: string, entry?: string): string {
  const url = new URL(paths.streamer(handle), getOrigin(env));
  url.searchParams.set("view", view);
  if (entry) url.searchParams.set("entry", entry);
  return url.toString();
}

/** When a stream starts, from `now`: "in 25 minutes", "in 3 hours", "tomorrow". */
export function startsIn(at: number, now: number): string {
  const minutes: number = Math.max(0, Math.round((at - now) / 60_000));
  if (minutes < 60) return RELATIVE.format(minutes, "minute");
  const hours: number = Math.round(minutes / 60);
  if (hours < 48) return RELATIVE.format(hours, "hour");
  return RELATIVE.format(Math.round(hours / 24), "day");
}

function source(layers: Awaited<ReturnType<typeof readLayers>>, type: ContentSource["type"]): ContentSource | null {
  return allContentSources(layers).find((item: ContentSource): boolean => item.type === type) ?? null;
}

async function topicAnswer(env: AppEnv, streamerId: string, handle: string): Promise<string> {
  const ref: string | null = source(await readLayers(env.DB, streamerId), "topic")?.ref ?? null;
  const row =
    ref === null
      ? null
      : await env.DB.prepare(
          `SELECT id, title FROM entries WHERE id=? AND streamer_id=? AND kind='topic' AND ${notHeld("entries")}`,
        )
          .bind(ref, streamerId)
          .first<{ id: string; title: string }>();
  if (!row) return safeReply(t("chatBot.reply.noTopic", { link: pageLink(env, handle, "topics") }));
  const link: string = pageLink(env, handle, "topics", row.id);
  return fitReply((title: string): string => t("chatBot.reply.topic", { title, link }), row.title);
}

async function pollAnswer(env: AppEnv, streamerId: string, handle: string): Promise<string> {
  // The poll of the poll layer when the owner picked one, else the poll that the overlay picks by itself.
  const picked: ContentSource | null = source(await readLayers(env.DB, streamerId), "poll");
  const [poll] = (await getOverlaySnapshot(env, streamerId, picked?.ref ?? null)).polls;
  if (!poll) return safeReply(t("chatBot.reply.noPoll", { link: pageLink(env, handle, "polls") }));
  const link: string = pageLink(env, handle, "polls", poll.id);
  return fitReply((title: string): string => t("chatBot.reply.poll", { title, link }), poll.title);
}

async function scheduleAnswer(env: AppEnv, streamerId: string, handle: string, now: number): Promise<string> {
  const next = await env.DB.prepare(
    `SELECT title, starts_at FROM stream_events WHERE streamer_id=? AND status='scheduled' AND hidden=0 AND starts_at>?
      ORDER BY starts_at LIMIT 1`,
  )
    .bind(streamerId, now)
    .first<{ title: string; starts_at: number }>();
  const link: string = pageLink(env, handle, "schedule");
  if (!next) return safeReply(t("chatBot.reply.noSchedule", { link }));
  const when: string = startsIn(next.starts_at, now);
  return fitReply((title: string): string => t("chatBot.reply.schedule", { title, when, link }), next.title);
}

/** The answer of a built-in command. It is a safe reply: one line, short, and no command. */
export function commandAnswer(
  env: AppEnv,
  command: ChatBotCommand,
  page: { streamerId: string; handle: string },
  now: number,
): Promise<string> {
  if (command === "topic") return topicAnswer(env, page.streamerId, page.handle);
  if (command === "poll") return pollAnswer(env, page.streamerId, page.handle);
  return scheduleAnswer(env, page.streamerId, page.handle, now);
}

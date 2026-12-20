import type { ReactNode } from "react";
import { intlLocale, t, tn } from "../../i18n";
import { onAnyOutput, type OverlayLayers } from "../../lib/overlay-layers";
import { paths } from "../../lib/shell";
import { setShowAnswered, unansweredTopics, useShowAnswered } from "../../lib/show-answered";
import type { AnswerRange, OverlayData, OverlayState, TopicOnStream } from "../../types";
import type { OverlayScene } from "../overlay/overlay-stage";
import type { ControlAction } from "../overlay/use-overlay-state";
import { Icon } from "../ui/icon";
import { LivePart, NotOnGrid, placed } from "./live-part";
import { LiveTopicCard } from "./live-topic-card";

type Topic = OverlayData["topics"][number];

/** The topics that Live lists: the newest, with the topic of the topic layer always among them. */
export const LIVE_TOPICS = 6;

/** The newest topics, and before them the topic of the topic layer when it is older than those. */
export function liveTopics(topics: readonly Topic[], ref: string | null): Topic[] {
  const newest: Topic[] = topics.slice(0, LIVE_TOPICS);
  const current: Topic | undefined = topics.find((topic: Topic): boolean => topic.id === ref);
  return current && !newest.includes(current) ? [current, ...newest.slice(0, LIVE_TOPICS - 1)] : newest;
}

/**
 * The badge of a topic that was on stream: "On stream now", or "Discussed" with the date of its last time there,
 * then the number of its comments with an answer. Null for a topic without a time range.
 */
function onStreamBadge(onStream: TopicOnStream | undefined): string | null {
  if (!onStream) return null;
  const last: AnswerRange | undefined = onStream.ranges.at(-1);
  const parts: string[] = [];
  if (onStream.live) parts.push(t("entry.onStream.now"));
  else if (last)
    parts.push(t("tools.live.topics.discussed", { date: new Date(last.startedAt).toLocaleDateString(intlLocale()) }));
  if (onStream.answered > 0) parts.push(tn("tools.live.topics.answered", onStream.answered));
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * The newest viewer topics. "Feature on stream" shows a topic in the topic layer, at the place that the layer has on
 * the grid. The button is at the end of its row, at the width that the button of the message banner also has. While
 * a topic is on stream, the part starts with the controls of its card. Topics whose comments all have an answer stay
 * out of the list unless "Show answered" is on, as in the topic picker of the studio; the topic of the layer stays.
 */
export function LiveTopics({
  scene,
  state,
  busy,
  run,
  titles = {},
}: Readonly<{
  scene: OverlayScene;
  state: OverlayState;
  busy: boolean;
  run: (action: ControlAction) => void;
  // The titles in the language of the owner, by topic id. The topic layer on stream keeps the title of the viewer.
  titles?: Readonly<Record<string, string>>;
}>): ReactNode {
  const layers: OverlayLayers = state.layers;
  const ref: string | null = layers.items.topic.ref;
  const onAir: boolean = onAnyOutput(layers, "topic");
  const canShow: boolean = placed(layers, "topic");
  const showAnswered: boolean = useShowAnswered();
  const all: readonly Topic[] = scene.data.topics;
  const topics: Topic[] = liveTopics(showAnswered ? all : unansweredTopics(all, ref), ref);
  return (
    <LivePart
      name="topics"
      title={t("tools.live.topics")}
      action={
        <a className="text-link" href={`${paths.streamer(scene.handle)}?view=topics`}>
          {t("tools.live.topics.open")}
        </a>
      }
    >
      {onAir && ref !== null && scene.data.topicComments && (
        <LiveTopicCard
          item={layers.items.topic}
          comments={scene.data.topicComments}
          now={scene.now}
          busy={busy}
          run={run}
        />
      )}
      {topics.length === 0 ? (
        <p className="muted" data-live-topics-none>
          {t(all.length > 0 ? "overlay.allTopicsAnswered" : "tools.live.topics.none")}
        </p>
      ) : (
        <ul className="tl-list" data-live-topics>
          {topics.map((topic: Topic) => {
            const featured: boolean = onAir && topic.id === ref;
            const title: string = titles[topic.id] ?? topic.title;
            const badge: string | null = onStreamBadge(topic.onStream);
            return (
              <li key={topic.id} className="tl-row" data-live-topic={topic.id} data-on-air={featured || undefined}>
                <div className="tl-row-text">
                  <span className="tl-title">{title}</span>
                  <span className="muted">
                    {t("tools.live.topics.by", { author: topic.author })} · {tn("entry.likes", topic.likes)}
                  </span>
                  {badge !== null && (
                    <span className="tl-badge" data-live-topic-stream={topic.onStream?.live ? "live" : "done"}>
                      <Icon name={topic.onStream?.live ? "play" : "check"} size={14} />
                      {badge}
                    </span>
                  )}
                </div>
                {featured && (
                  <span className="tl-state" data-on-air>
                    {t("tools.live.onAir")}
                  </span>
                )}
                {canShow && (
                  <button
                    type="button"
                    className="tl-action"
                    disabled={busy}
                    aria-label={t(featured ? "tools.live.topics.takeOffLabel" : "tools.live.topics.featureLabel", {
                      title,
                    })}
                    onClick={() =>
                      run({
                        action: "layers",
                        items: { topic: featured ? { enabled: false } : { ref: topic.id, enabled: true } },
                      })
                    }
                  >
                    <Icon name={featured ? "stop" : "megaphone"} size={18} />
                    {t(featured ? "tools.live.takeOff" : "tools.live.topics.feature")}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {all.length > 0 && (
        <label className="tl-show-answered">
          <input
            type="checkbox"
            checked={showAnswered}
            onChange={(event) => setShowAnswered(event.currentTarget.checked)}
            data-live-show-answered
          />
          <span>{t("overlay.showAnswered")}</span>
        </label>
      )}
      {!canShow && topics.length > 0 && <NotOnGrid layer="topic" />}
    </LivePart>
  );
}

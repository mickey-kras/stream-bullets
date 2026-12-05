import { useId, useState, type ReactNode } from "react";
import { t } from "../../i18n";
import type { ActivityPlatform } from "../../lib/activity";
import type { ChannelView } from "../../lib/channel-health";
import { detached } from "../../lib/detached";
import {
  PUBLISH_NAMES,
  PUBLISH_PLATFORMS,
  type PublishPlatform,
  type PublishSettingsPatch,
  type PublishView,
} from "../../lib/schedule-publish";
import { errorMessage, sendJson } from "../api";
import { usePublishView } from "../schedule/publishing";
import { useToast } from "../ui/toast";

/**
 * Schedule publishing (docs/schedule-publishing.md), below the chatbot. A switch for each connected Twitch or
 * YouTube channel; a platform that turns on needs one reconnect, which asks for the schedule permission.
 */
export function PublishPanel({
  channels,
  busy,
  onReconnect,
}: Readonly<{
  channels: readonly ChannelView[];
  /** A connect of a card runs: the reconnect buttons wait. */
  busy: boolean;
  onReconnect: (platform: ActivityPlatform) => void;
}>): ReactNode {
  const toast = useToast();
  const titleId: string = useId();
  const loaded: PublishView | null = usePublishView();
  // The answer of the last save, or else the loaded view.
  const [saved, setSaved] = useState<PublishView | null>(null);
  const view: PublishView | null = saved ?? loaded;
  const [saving, setSaving] = useState<boolean>(false);
  const connected: PublishPlatform[] = PUBLISH_PLATFORMS.filter((platform: PublishPlatform) =>
    channels.some((channel: ChannelView) => channel.platform === platform && channel.connection !== null),
  );
  if (!view) return null;

  async function save(patch: PublishSettingsPatch): Promise<void> {
    const before: PublishView | null = view;
    if (before) setSaved({ ...before, settings: { ...before.settings, ...patch } });
    setSaving(true);
    try {
      setSaved(await sendJson<PublishView>("PATCH", "/api/schedule/publishing", patch));
    } catch (error: unknown) {
      toast(errorMessage(error), { tone: "error" });
      setSaved(before);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="ch-bot" aria-labelledby={titleId} data-publish-panel>
      <h3 id={titleId}>{t("channels.publish.title")}</h3>
      <p className="muted">{t("channels.publish.intro")}</p>
      {connected.length === 0 ? (
        <p className="muted">{t("channels.publish.noChannels")}</p>
      ) : (
        <ul className="ch-publish">
          {connected.map((platform: PublishPlatform) => {
            const name: string = PUBLISH_NAMES[platform];
            return (
              <li key={platform} data-publish-platform={platform} data-state={view.states[platform]}>
                <label className="choice">
                  <input
                    type="checkbox"
                    role="switch"
                    checked={view.settings[platform]}
                    aria-checked={view.settings[platform]}
                    disabled={saving}
                    onChange={(event) => detached(save({ [platform]: event.currentTarget.checked }))}
                  />
                  <span>{t("channels.publish.toggle", { platform: name })}</span>
                </label>
                {view.states[platform] === "reconnect" && (
                  <div className="ch-bot-state">
                    <p>{t("channels.publish.reconnect", { platform: name })}</p>
                    <button
                      type="button"
                      className="small-button"
                      disabled={busy}
                      onClick={() => onReconnect(platform)}
                    >
                      {t("channels.reconnect", { platform: name })}
                    </button>
                  </div>
                )}
                {platform === "youtube" && view.settings.youtube && (
                  <label className="choice">
                    <input
                      type="checkbox"
                      checked={view.settings.youtubeGameText}
                      disabled={saving}
                      onChange={(event) => detached(save({ youtubeGameText: event.currentTarget.checked }))}
                    />
                    <span>{t("channels.publish.gameText")}</span>
                  </label>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

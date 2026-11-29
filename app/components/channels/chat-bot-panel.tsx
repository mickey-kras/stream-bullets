import { useId, useState, type ReactNode } from "react";
import { useRevalidator } from "react-router";
import { t, type MessageId } from "../../i18n";
import type { ActivityPlatform } from "../../lib/activity";
import type { ChannelView } from "../../lib/channel-health";
import {
  CHAT_BOT_COMMANDS,
  COMMAND_COOLDOWN_MAX_SEC,
  COMMAND_COOLDOWN_MIN_SEC,
  type ChatBotCommand,
  type ChatBotSettings,
} from "../../lib/chat-bot";
import { detached } from "../../lib/detached";
import { errorMessage, sendJson } from "../api";
import { useToast } from "../ui/toast";
import "./chat-bot.css";

/** The words of each built-in command. The command itself stays as it is in every language. */
const COMMAND_TEXT: Readonly<Record<ChatBotCommand, MessageId>> = {
  topic: "chatBot.command.topic",
  poll: "chatBot.command.poll",
  schedule: "chatBot.command.schedule",
};

/**
 * The chatbot of the page (docs/chat-bot.md), below the channel cards. A switch for each connected platform turns
 * posting on; the platform then needs one reconnect, which asks for the permission to post. Each built-in command
 * has its own switch and wait. Each change saves at once.
 */
export function ChatBotPanel({
  channels,
  names,
  initial,
  busy,
  onReconnect,
}: Readonly<{
  channels: readonly ChannelView[];
  names: Readonly<Record<ActivityPlatform, string>>;
  initial: ChatBotSettings;
  /** A connect of a card runs: the reconnect buttons wait. */
  busy: boolean;
  onReconnect: (platform: ActivityPlatform) => void;
}>): ReactNode {
  const toast = useToast();
  const revalidator = useRevalidator();
  const [settings, setSettings] = useState<ChatBotSettings>(initial);
  const [saving, setSaving] = useState<boolean>(false);
  const [cooldowns, setCooldowns] = useState<Readonly<Record<ChatBotCommand, string>>>(() => cooldownTexts(initial));
  const titleId: string = useId();
  const connected: ChannelView[] = channels.filter((channel: ChannelView): boolean => channel.connection !== null);

  async function save(next: ChatBotSettings): Promise<void> {
    const before: ChatBotSettings = settings;
    setSettings(next);
    setSaving(true);
    try {
      const saved = await sendJson<ChatBotSettings>("PUT", "/api/chat-bot", next);
      setSettings(saved);
      setCooldowns(cooldownTexts(saved));
      // The posting state of each card follows the new settings.
      detached(revalidator.revalidate());
    } catch (error: unknown) {
      setSettings(before);
      setCooldowns(cooldownTexts(before));
      toast(errorMessage(error), { tone: "error" });
    } finally {
      setSaving(false);
    }
  }

  function commitCooldown(command: ChatBotCommand): void {
    const value: number = Number(cooldowns[command]);
    const valid: boolean =
      Number.isInteger(value) && value >= COMMAND_COOLDOWN_MIN_SEC && value <= COMMAND_COOLDOWN_MAX_SEC;
    if (!valid) {
      toast(t("chatBot.cooldownInvalid", { min: COMMAND_COOLDOWN_MIN_SEC, max: COMMAND_COOLDOWN_MAX_SEC }), {
        tone: "error",
      });
      setCooldowns(cooldownTexts(settings));
      return;
    }
    if (value === settings.builtins[command].cooldownSec) return;
    const builtins = { ...settings.builtins, [command]: { ...settings.builtins[command], cooldownSec: value } };
    detached(save({ ...settings, builtins }));
  }

  return (
    <section className="ch-bot" aria-labelledby={titleId} data-chat-bot>
      <h3 id={titleId}>{t("chatBot.title")}</h3>
      <p className="muted">{t("chatBot.intro")}</p>
      {connected.length === 0 && <p className="muted">{t("chatBot.noChannels")}</p>}
      <ul className="ch-bot-list">
        {connected.map((channel: ChannelView) => {
          const name: string = names[channel.platform];
          return (
            <li key={channel.platform} data-chat-bot-platform={channel.platform}>
              <label className="choice">
                <input
                  type="checkbox"
                  role="switch"
                  checked={settings.platforms[channel.platform]}
                  aria-checked={settings.platforms[channel.platform]}
                  disabled={saving}
                  onChange={(event) => {
                    const on: boolean = event.currentTarget.checked;
                    detached(save({ ...settings, platforms: { ...settings.platforms, [channel.platform]: on } }));
                  }}
                />
                <span>{t("chatBot.post", { platform: name })}</span>
              </label>
              {channel.posting === "reconnect" && (
                <div className="ch-bot-state">
                  <p>{t("chatBot.reconnect", { platform: name })}</p>
                  <button
                    type="button"
                    className="small-button"
                    disabled={busy}
                    onClick={() => onReconnect(channel.platform)}
                  >
                    {t("channels.reconnect", { platform: name })}
                  </button>
                </div>
              )}
              {channel.posting === "paused" && <p className="muted">{t("chatBot.paused")}</p>}
            </li>
          );
        })}
      </ul>
      <fieldset className="ch-bot-commands">
        <legend>{t("chatBot.commands")}</legend>
        {CHAT_BOT_COMMANDS.map((command: ChatBotCommand) => (
          <div key={command} className="ch-bot-command" data-chat-bot-command={command}>
            <label className="choice">
              <input
                type="checkbox"
                role="switch"
                checked={settings.builtins[command].enabled}
                aria-checked={settings.builtins[command].enabled}
                disabled={saving}
                onChange={(event) => {
                  const enabled: boolean = event.currentTarget.checked;
                  const builtins = { ...settings.builtins, [command]: { ...settings.builtins[command], enabled } };
                  detached(save({ ...settings, builtins }));
                }}
              />
              <span>
                <code>!{command}</code> {t(COMMAND_TEXT[command])}
              </span>
            </label>
            <label className="ch-bot-wait">
              <span>{t("chatBot.cooldown")}</span>
              <input
                type="number"
                inputMode="numeric"
                min={COMMAND_COOLDOWN_MIN_SEC}
                max={COMMAND_COOLDOWN_MAX_SEC}
                step={1}
                value={cooldowns[command]}
                disabled={saving}
                aria-label={t("chatBot.cooldownFor", { command: `!${command}` })}
                onChange={(event) => {
                  const value: string = event.currentTarget.value;
                  setCooldowns((current) => ({ ...current, [command]: value }));
                }}
                onBlur={() => commitCooldown(command)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") commitCooldown(command);
                }}
              />
            </label>
          </div>
        ))}
      </fieldset>
      <details className="ch-more">
        <summary>{t("chatBot.more")}</summary>
        <ul>
          <li>{t("chatBot.notes.account")}</li>
          <li>{t("chatBot.notes.live")}</li>
          <li>{t("chatBot.notes.viewer")}</li>
          <li>{t("chatBot.notes.youtube")}</li>
          <li>{t("chatBot.notes.revoke")}</li>
        </ul>
      </details>
    </section>
  );
}

function cooldownTexts(settings: ChatBotSettings): Record<ChatBotCommand, string> {
  return {
    topic: String(settings.builtins.topic.cooldownSec),
    poll: String(settings.builtins.poll.cooldownSec),
    schedule: String(settings.builtins.schedule.cooldownSec),
  };
}

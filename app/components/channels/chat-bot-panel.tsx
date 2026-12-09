import { useId, useState, type ReactNode } from "react";
import { useRevalidator } from "react-router";
import { t, type MessageId } from "../../i18n";
import type { ActivityPlatform } from "../../lib/activity";
import type { ChannelView } from "../../lib/channel-health";
import {
  CHAT_BOT_COMMANDS,
  COMMAND_COOLDOWN_MAX_SEC,
  COMMAND_COOLDOWN_MIN_SEC,
  TIMER_MESSAGES_MIN,
  botPlatform,
  patchedSettings,
  type ChatBotCommand,
  type ChatBotPatch,
  type ChatBotSettings,
} from "../../lib/chat-bot";
import { AUTO_ACTIONS_MAX } from "../../lib/chat-filters";
import { detached } from "../../lib/detached";
import { errorMessage, sendJson } from "../api";
import { useToast } from "../ui/toast";
import { ChatFilters } from "./chat-bot-filters";
import { CustomCommands, Section, Timers, cooldownCheck, type ChatBotEditor } from "./chat-bot-lists";
import "./chat-bot.css";

/** The words of each built-in command. The command itself stays as it is in every language. */
const COMMAND_TEXT: Readonly<Record<ChatBotCommand, MessageId>> = {
  topic: "chatBot.command.topic",
  poll: "chatBot.command.poll",
  schedule: "chatBot.command.schedule",
};

/** What the card says when the authorization lacks the scopes of posting, of moderation, or of both. */
function reconnectText(channel: ChannelView): MessageId | null {
  const posting: boolean = channel.posting === "reconnect";
  const moderation: boolean = channel.moderation === "reconnect";
  if (posting && moderation) return "chatBot.reconnectBoth";
  if (moderation) return "chatBot.reconnectModeration";
  return posting ? "chatBot.reconnect" : null;
}

/** A switch in the table of platforms. The heading of its column is its visible label. */
function PlatformSwitch({
  label,
  checked,
  disabled,
  onChange,
}: Readonly<{
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}>): ReactNode {
  return (
    <input
      type="checkbox"
      role="switch"
      checked={checked}
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onChange={(event) => onChange(event.currentTarget.checked)}
    />
  );
}

/**
 * The chatbot of the page (docs/chat-bot.md), below the channel cards. A table has one row for each connected
 * platform, with a switch for posting and a switch for moderation in Live chat; the platform then needs one
 * reconnect, which asks for the permission. The commands, the custom commands, the timers and the automatic filters
 * are closed parts below it: the line of each part shows its status. Each change saves at once. A field keeps what
 * the owner types (a draft) until Enter or leaving the field saves it.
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
  /** What the owner typed in a field and did not save yet, under the key of the field. */
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  // The loader can bring newer settings (a save in another tab, then a revalidation). The panel takes each new answer
  // of the loader, except an answer that can be older than a save of this panel: one that comes while a save runs,
  // or before the revalidation after a save ends. The save answers with the settings that it stored, and the panel
  // keeps them: an older answer of the loader would turn a change back for a moment. A draft that the owner is
  // typing stays.
  const initialText: string = JSON.stringify(initial);
  const [taken, setTaken] = useState<string>(initialText);
  /** The revalidations after a save that did not end yet. */
  const [behind, setBehind] = useState<number>(0);
  if (initialText !== taken) {
    setTaken(initialText);
    if (!saving && behind === 0) setSettings(initial);
  }
  const titleId: string = useId();
  const connected: ChannelView[] = channels.filter(
    (channel: ChannelView): boolean => channel.connection !== null && botPlatform(channel.platform),
  );

  /** Saves one change. The body names only the changed fields, so it cannot turn back a change of another tab. */
  async function save(patch: ChatBotPatch): Promise<boolean> {
    const before: ChatBotSettings = settings;
    setSettings(patchedSettings(settings, patch) ?? settings);
    setSaving(true);
    try {
      const saved = await sendJson<ChatBotSettings>("PATCH", "/api/chat-bot", patch);
      setSettings(saved);
      // The posting state of each card follows the new settings.
      setBehind((count: number): number => count + 1);
      detached(revalidator.revalidate().finally((): void => setBehind((count: number): number => count - 1)));
      return true;
    } catch (error: unknown) {
      setSettings(before);
      toast(errorMessage(error), { tone: "error" });
      return false;
    } finally {
      setSaving(false);
    }
  }

  function forget(key: string): void {
    setDrafts((current) => Object.fromEntries(Object.entries(current).filter(([name]): boolean => name !== key)));
  }

  const editor: ChatBotEditor = {
    settings,
    saving,
    value: (key: string, saved: string): string => drafts[key] ?? saved,
    edit: (key: string, value: string): void => setDrafts((current) => ({ ...current, [key]: value })),
    commit: (key, saved, check, patch): void => {
      const value: string | undefined = drafts[key];
      if (value === undefined) return;
      forget(key);
      const problem: string | null = check(value);
      if (problem !== null) {
        toast(problem, { tone: "error" });
        return;
      }
      if (value.trim() !== saved) detached(save(patch(value.trim())));
    },
    save,
    notify: (problem: string): void => toast(problem, { tone: "error" }),
  };

  function commitCooldown(command: ChatBotCommand): void {
    editor.commit(
      `builtin:${command}:cooldownSec`,
      String(settings.builtins[command].cooldownSec),
      cooldownCheck,
      (value: string): ChatBotPatch => ({ builtins: { [command]: { cooldownSec: Number(value) } } }),
    );
  }

  const commandsOn: number = CHAT_BOT_COMMANDS.filter(
    (command: ChatBotCommand): boolean => settings.builtins[command].enabled,
  ).length;

  return (
    <section className="ch-bot" aria-labelledby={titleId} data-chat-bot>
      <h3 id={titleId}>{t("chatBot.title")}</h3>
      <p className="muted">{t("chatBot.intro")}</p>
      {connected.length === 0 ? (
        <p className="muted">{t("chatBot.noChannels")}</p>
      ) : (
        <table className="ch-bot-platforms">
          <thead>
            <tr>
              <th scope="col">
                <span className="sr-only">{t("schedule.form.platform")}</span>
              </th>
              <th scope="col">{t("chatBot.col.post")}</th>
              <th scope="col">{t("chatBot.col.moderate")}</th>
            </tr>
          </thead>
          {connected.map((channel: ChannelView) => {
            if (!botPlatform(channel.platform)) return null;
            const name: string = names[channel.platform];
            const reconnect: MessageId | null = reconnectText(channel);
            const paused: boolean = channel.posting === "paused" || channel.moderation === "paused";
            return (
              <tbody key={channel.platform} data-chat-bot-platform={channel.platform}>
                <tr>
                  <th scope="row">{name}</th>
                  <td>
                    <PlatformSwitch
                      label={t("chatBot.post", { platform: name })}
                      checked={settings.platforms[channel.platform]}
                      disabled={saving}
                      onChange={(on: boolean) => detached(save({ platforms: { [channel.platform]: on } }))}
                    />
                  </td>
                  <td>
                    <PlatformSwitch
                      label={t("chatBot.moderate", { platform: name })}
                      checked={settings.moderation[channel.platform]}
                      disabled={saving}
                      onChange={(on: boolean) => detached(save({ moderation: { [channel.platform]: on } }))}
                    />
                  </td>
                </tr>
                {(reconnect !== null || paused) && (
                  <tr>
                    <td colSpan={3}>
                      {reconnect !== null && (
                        <div className="ch-bot-state">
                          <p>{t(reconnect, { platform: name })}</p>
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
                      {channel.moderation === "paused" && <p className="muted">{t("chatBot.moderationPaused")}</p>}
                    </td>
                  </tr>
                )}
              </tbody>
            );
          })}
        </table>
      )}
      <Section data="commands" title={t("chatBot.commands")} status={t("chatBot.active", { count: commandsOn })}>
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
                  detached(save({ builtins: { [command]: { enabled } } }));
                }}
              />
              <span>
                <code>!{command}</code> {t(COMMAND_TEXT[command])}
              </span>
            </label>
            {settings.builtins[command].enabled && (
              <label className="ch-bot-wait">
                <span>{t("chatBot.cooldown")}</span>
                <input
                  type="number"
                  inputMode="numeric"
                  min={COMMAND_COOLDOWN_MIN_SEC}
                  max={COMMAND_COOLDOWN_MAX_SEC}
                  step={1}
                  value={editor.value(`builtin:${command}:cooldownSec`, String(settings.builtins[command].cooldownSec))}
                  disabled={saving}
                  aria-label={t("chatBot.cooldownFor", { command: `!${command}` })}
                  onChange={(event) => editor.edit(`builtin:${command}:cooldownSec`, event.currentTarget.value)}
                  onBlur={() => commitCooldown(command)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") commitCooldown(command);
                  }}
                />
              </label>
            )}
          </div>
        ))}
      </Section>
      <CustomCommands editor={editor} />
      <Timers editor={editor} youtube={connected.some((channel: ChannelView) => channel.platform === "youtube")} />
      <ChatFilters editor={editor} />
      <details className="ch-more">
        <summary>{t("chatBot.more")}</summary>
        <ul>
          <li>{t("chatBot.notes.account")}</li>
          <li>{t("chatBot.notes.live")}</li>
          <li>{t("chatBot.notes.viewer")}</li>
          <li>{t("chatBot.notes.custom")}</li>
          <li>{t("chatBot.notes.timers", { count: TIMER_MESSAGES_MIN })}</li>
          <li>{t("chatBot.notes.youtube")}</li>
          <li>{t("chatBot.notes.moderation")}</li>
          <li>{t("chatBot.notes.filters", { count: AUTO_ACTIONS_MAX })}</li>
          <li>{t("chatBot.notes.revoke")}</li>
        </ul>
      </details>
    </section>
  );
}

import type { ActivityChat, ActivityEvent, ActivityPlatform } from "../lib/activity";
import { botPlatform, moderationGranted } from "../lib/chat-bot";
import {
  AI_CHECK_TIMEOUT_MS,
  AiCheckBudget,
  escalationTimeout,
  isViolation,
  ladderStart,
  worthChecking,
  type AiCategory,
  type AiCheckDay,
} from "../lib/chat-ai-check";
import { exempt, messageText } from "../lib/chat-filters";
import { chatModerationSchema, type ChatModeration, type ModerationResult } from "../lib/chat-moderation";
import { isGameCommand } from "../lib/playground/core";
import { recordAudit } from "./audit.server";
import { banMarkStatement, classifyChat, priorViolations, recordViolation } from "./chat-ai-check.server";
import type { ChatBotDeps, Config, DropReason, ModerationOrigin } from "./chat-bot-host";
import { chatAuditEntry } from "./chat-moderation.server";
import { channelsOff } from "./channel-tokens.server";

/**
 * The AI check of the chatbot (docs/chat-bot.md#ai-check), inside the page's ChannelIngest object: the budget of
 * checks, the call of the model, the flag, and the action on a violation. The chatbot gives it its settings, its
 * moderation and its limits of automatic actions (`AiHostLink`).
 */

/** The storage key of the count of AI checks of the UTC day. */
export const AI_CHECKS_KEY = "chatAiChecks";

/**
 * True for a message that the automatic filters and the AI check read: a message of a viewer (no exempt badge, not the
 * channel) that is not only a command of the characters game. Viewers send the same game command many times on
 * purpose, so a repeat of `!jump` is never spam (docs/chat-bot.md#characters-game). The test is the parser of the game.
 */
export function screened(event: ActivityChat): boolean {
  return !exempt(event) && !isGameCommand(event.text);
}

/** What the AI check uses of the chatbot. */
export interface AiHostLink {
  deps: ChatBotDeps;
  load: (now: number) => Promise<Config | null>;
  moderate: (moderation: ChatModeration, origin: ModerationOrigin) => Promise<ModerationResult>;
  autoActionAllowed: (platform: ActivityPlatform, now: number) => boolean;
  dropped: (platform: ActivityPlatform, reason: DropReason, now: number) => void;
  track: (task: Promise<void>) => void;
}

export class ChatAiHost {
  /** The budget of AI checks of the page: per minute and per UTC day. */
  private readonly budget = new AiCheckBudget();
  /** The last AI action of each viewer: the next one waits for it, so the count of earlier violations is right. */
  private readonly chatterTurns = new Map<string, Promise<void>>();

  constructor(private readonly host: AiHostLink) {}

  /** Reads the count of AI checks of the day from storage. The object calls it once, before its first event. */
  async loadBudget(): Promise<void> {
    this.budget.restore(await this.host.deps.storage.get<AiCheckDay>(AI_CHECKS_KEY));
  }

  /**
   * The AI check of a new live message (docs/chat-bot.md#overlay-hold): whether the check reads it, and the hold of the
   * overlay in milliseconds. The check reads a live message of a viewer (no exempt badge, not the channel) with letters,
   * on a platform of the chatbot, while the budget of the page has a check left; it takes one check of the budget.
   * With the copy of the settings loaded, the check runs only while it is on, and the hold is its delay. Without the
   * copy (a start of the object, or a save just now), the check runs with no hold: it reads the settings first and
   * gives the check back when it is off. A late flag then takes the message off the overlay. Synchronous: the hold goes
   * out with the message.
   */
  screening(event: ActivityEvent, config: Config | null, now: number): { check: boolean; hold: number } {
    const none = { check: false, hold: 0 };
    if (event.kind !== "chat" || !event.live || !this.available()) return none;
    if (config !== null && !config.settings.aiCheck.enabled) return none;
    if (!botPlatform(event.platform) || !screened(event) || !worthChecking(messageText(event))) return none;
    if (!this.budget.take(now)) {
      this.host.dropped(event.platform, "ai_cap", now);
      return none;
    }
    this.host.track(this.host.deps.storage.put(AI_CHECKS_KEY, this.budget.day));
    return { check: true, hold: config === null ? 0 : config.settings.aiCheck.holdMs };
  }

  /** Workers AI is bound, and the deployment runs the chatbot. */
  private available(): boolean {
    return (
      this.host.deps.env.AI !== undefined && this.host.deps.env.APP_ENV !== "test" && !channelsOff(this.host.deps.env)
    );
  }

  /** A filter acted on a message first, or the check turned out to be off: the check goes back to the budget. */
  giveBack(now: number): void {
    this.budget.give(now);
  }

  /** Forgets the budget and the turns: the page went away. */
  clear(): void {
    this.budget.clear();
    this.chatterTurns.clear();
  }

  /**
   * The AI check of one message (docs/chat-bot.md#ai-check). The model reads the text. A failure or a timeout fails
   * open: the message shows, and the log has a fixed code. A flag marks the message, so the overlay does not show it
   * and the Live panel lists it, and stores a violation record. With the mode `timeout`, on a platform where
   * moderation is on, the chatbot also deletes the message and times out the sender on the ladder. It never bans.
   */
  async check(event: ActivityChat, now: number): Promise<void> {
    const config: Config | null = await this.host.load(now);
    if (!config?.settings.aiCheck.enabled) {
      // The copy of the settings was not loaded when the message came, and the check is off: nothing was spent.
      this.budget.give(now);
      return;
    }
    const settings = config.settings.aiCheck;
    const category = await classifyChat(this.host.deps.env.AI, messageText(event), settings, AI_CHECK_TIMEOUT_MS);
    if (category === null || category === "failed") return;
    this.host.deps.flagged(event.platform, event.messageId, category);
    // The care flag: off the overlay and in Live as "May need support", and nothing more. No delete, no timeout, no
    // record, no step on the ladder (docs/chat-bot.md#care-flag).
    if (!isViolation(category)) return;
    await this.inChatterTurn(`${event.platform}:${event.user.id}`, () => this.action(event, category, Date.now()));
  }

  /** Runs the work of one viewer after the work of the viewer before it. */
  private inChatterTurn(key: string, work: () => Promise<void>): Promise<void> {
    const before: Promise<void> = this.chatterTurns.get(key) ?? Promise.resolve();
    const turn: Promise<void> = before.then(work, work);
    const settled: Promise<void> = turn.then(
      (): void => undefined,
      (): void => undefined,
    );
    this.chatterTurns.set(key, settled);
    void settled.then((): void => {
      if (this.chatterTurns.get(key) === settled) this.chatterTurns.delete(key);
    });
    return turn;
  }

  /** The action on a flagged message, and its violation record. */
  private async action(event: ActivityChat, category: AiCategory, now: number): Promise<void> {
    const config: Config | null = await this.host.load(now);
    if (!config) return;
    const { platform } = event;
    const { streamerId, ownerId } = config;
    let decision: "hidden" | "timeout" = "hidden";
    let durationSec: number | null = null;
    const scopes: string[] | undefined = config.scopes[platform];
    const automatic: boolean =
      config.settings.aiCheck.mode === "timeout" &&
      botPlatform(platform) &&
      config.settings.moderation[platform] &&
      scopes !== undefined &&
      moderationGranted(platform, scopes);
    if (automatic && this.host.autoActionAllowed(platform, now)) {
      // Only the current stream counts: a new stream starts again at the first step.
      const since: number = ladderStart(this.host.deps.streamStart(now), now);
      const prior: number = await priorViolations(this.host.deps.env.DB, streamerId, platform, event.user.id, since);
      const length = escalationTimeout(prior);
      const target = { platform, messageId: event.messageId, userId: event.user.id };
      const removal = chatModerationSchema.safeParse({ ...target, action: "delete" });
      const timeout = chatModerationSchema.safeParse({ ...target, action: "timeout", durationSec: length });
      if (removal.success && timeout.success) {
        await this.host.moderate(removal.data, "ai");
        if ((await this.host.moderate(timeout.data, "ai")) === "done") {
          decision = "timeout";
          durationSec = length;
          if (ownerId !== null)
            await recordAudit(
              this.host.deps.env,
              chatAuditEntry(streamerId, ownerId, timeout.data, "ai", null, { category, prior }),
            );
        }
      }
    } else if (automatic) this.host.dropped(platform, "filter_cap", now);
    await recordViolation(this.host.deps.env.DB, {
      streamerId,
      platform,
      userId: event.user.id,
      displayName: event.user.displayName || event.user.login || "",
      messageId: event.messageId,
      category,
      decision,
      durationSec,
      createdAt: now,
    });
  }

  /** The mark of a permanent ban: the viewer leaves the naughty list. Nothing is written for a viewer without one. */
  async banned(platform: ActivityPlatform, userId: string, now: number): Promise<void> {
    const streamerId: string | undefined = this.host.deps.streamerId();
    if (streamerId === undefined) return;
    await banMarkStatement(this.host.deps.env.DB, streamerId, platform, userId, now).run();
  }
}

import streamDeck, { action, type KeyDownEvent, SingletonAction, type WillAppearEvent } from "@elgato/streamdeck";
import { DECK_LAYERS, type DeckAction, type DeckLayer, type DeckState } from "../../app/lib/stream-deck";
import { type DeckResult, sendDeckAction } from "./deck-client";
import { type DockLink, parseDockLink } from "./dock-link";

/**
 * The StreamBullets plugin for Stream Deck (issue #1037, docs/obs-setup.md#stream-deck). Six keys run the live
 * controls of the OBS dock. The dock link is a global setting: one link for each key. A new dock link in Streamer tools
 * stops the keys until the owner pastes it here.
 */

/** A JSON object: the type of the settings of an action. */
type JsonObject = Parameters<typeof streamDeck.settings.setGlobalSettings>[0];

/** The setting of the key "Take off air": the layer to turn off. Each other value is the three layers. */
type OffAirSettings = { layer?: string };

function offAirLayer(settings: OffAirSettings): DeckLayer {
  return DECK_LAYERS.find((layer: DeckLayer): boolean => layer === settings.layer) ?? "all";
}

/** The dock link of the global settings, or null when the owner did not paste a valid one. */
async function dockLink(): Promise<DockLink | null> {
  const { dockLink: text } = await streamDeck.settings.getGlobalSettings();
  return typeof text === "string" ? parseDockLink(text) : null;
}

/** Sends one action. A failure logs its reason and code only: never the link or the key. */
async function send(deckAction: DeckAction): Promise<DeckState | null> {
  const link: DockLink | null = await dockLink();
  if (link === null) {
    streamDeck.logger.warn(`deck ${deckAction.action}: no dock link`);
    return null;
  }
  const result: DeckResult = await sendDeckAction(link, deckAction);
  if (result.ok) return result.state;
  const code: string = result.reason === "refused" ? ` ${result.status} ${result.code ?? ""}` : "";
  streamDeck.logger.warn(`deck ${deckAction.action}: ${result.reason}${code}`);
  return null;
}

/** A key that sends one action. A press shows the OK mark, or the alert mark when the action did nothing. */
abstract class DeckKey<T extends JsonObject = JsonObject> extends SingletonAction<T> {
  protected abstract deckAction(settings: T): DeckAction;

  override async onKeyDown(ev: KeyDownEvent<T>): Promise<void> {
    const state: DeckState | null = await send(this.deckAction(ev.payload.settings));
    if (state === null) {
      await ev.action.showAlert();
      return;
    }
    await showToggles(state);
    await ev.action.showOk();
  }
}

@action({ UUID: "com.streambullets.deck.next-topic" })
class NextTopicKey extends DeckKey {
  protected deckAction(): DeckAction {
    return { action: "nextTopic" };
  }
}

@action({ UUID: "com.streambullets.deck.close-voting" })
class CloseVotingKey extends DeckKey {
  protected deckAction(): DeckAction {
    return { action: "closePoll" };
  }
}

@action({ UUID: "com.streambullets.deck.off-air" })
class OffAirKey extends DeckKey<OffAirSettings> {
  protected deckAction(settings: OffAirSettings): DeckAction {
    return { action: "offAir", layer: offAirLayer(settings) };
  }
}

@action({ UUID: "com.streambullets.deck.replay" })
class ReplayKey extends DeckKey {
  protected deckAction(): DeckAction {
    return { action: "replayLast" };
  }
}

/**
 * A toggle key: its state 1 is "on" (the results show, or the alerts are muted). Stream Deck does not change the
 * state by itself (`DisableAutomaticStates`): the state comes from the answer of the server.
 */
abstract class ToggleKey extends DeckKey {
  abstract readonly on: (state: DeckState) => boolean;

  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    const state: DeckState | null = await send({ action: "state" });
    if (state !== null && ev.action.isKey()) await ev.action.setState(this.on(state) ? 1 : 0);
  }

  async show(state: DeckState): Promise<void> {
    for (const key of this.actions) if (key.isKey()) await key.setState(this.on(state) ? 1 : 0);
  }
}

@action({ UUID: "com.streambullets.deck.results" })
class ResultsKey extends ToggleKey {
  readonly on = (state: DeckState): boolean => state.results;
  protected deckAction(): DeckAction {
    return { action: "results" };
  }
}

@action({ UUID: "com.streambullets.deck.mute" })
class MuteKey extends ToggleKey {
  readonly on = (state: DeckState): boolean => state.muted === true;
  protected deckAction(): DeckAction {
    return { action: "mute" };
  }
}

const results = new ResultsKey();
const mute = new MuteKey();

/** Each press answers the state of both toggles, so both show the stream as it is now. */
async function showToggles(state: DeckState): Promise<void> {
  await Promise.all([results.show(state), mute.show(state)]);
}

for (const key of [new NextTopicKey(), results, new CloseVotingKey(), new OffAirKey(), mute, new ReplayKey()])
  streamDeck.actions.registerAction(key);
void streamDeck.connect();

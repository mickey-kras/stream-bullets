import { z } from "zod";

/**
 * The keys of the Stream Deck plugin (issue #1037, docs/obs-setup.md#stream-deck). Each key press sends one action
 * with `POST /api/dock/:handle/deck` and the dock key. The server finds the topic, the poll, or the alert of the
 * action, and runs the same controls as the OBS dock. The plugin keeps no state of the stream.
 */

/** The layers that the key "Take off air" can turn off. `all` turns off the three. */
export const DECK_LAYERS = ["poll", "topic", "message", "all"] as const;
export type DeckLayer = (typeof DECK_LAYERS)[number];

/**
 * One key action. `state` only reads. `nextTopic` puts the next topic on stream. `results` reveals or hides the
 * results of the poll on stream. `closePoll` ends the voting of the poll on stream. `offAir` turns layers off. `mute`
 * mutes or unmutes the alerts. `replayLast` plays the newest alert again.
 */
export const deckActionSchema = z.union([
  z.object({ action: z.enum(["state", "nextTopic", "results", "closePoll", "mute", "replayLast"]) }).strict(),
  z.object({ action: z.literal("offAir"), layer: z.enum(DECK_LAYERS) }).strict(),
]);
export type DeckAction = z.infer<typeof deckActionSchema>;

/**
 * The answer to each action: the state of the two toggle keys after it. `muted` is null when the server has no
 * alerts (the activity feed is off).
 */
export const deckStateSchema = z.object({ results: z.boolean(), muted: z.boolean().nullable() }).strict();
export type DeckState = z.infer<typeof deckStateSchema>;

/** Why the server refuses an action, beside the refusals of the dock and of the alerts. */
export const DECK_REFUSALS = {
  /** Each of the newest topics was on stream. */
  deck_no_topic: 409,
  /** The topic layer has no place on the grid of an output, so a topic cannot go on stream. */
  deck_topic_off_grid: 409,
  /** The poll layer shows no poll that takes votes, or it shows a Mash Battle. */
  deck_no_poll: 409,
} as const;

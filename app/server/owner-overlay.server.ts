import type { AppEnv } from "../env";
import type { LayoutState } from "../lib/overlay-layouts";
import type { Streamer } from "../types";
import { followAnswerRanges } from "./answer-ranges.server";
import { consumeMutationQuota } from "./quota.server";
import { notifyOverlay, notifyPlayground } from "./live.server";
import { writeLayouts, type LayoutUpdate } from "./overlay-layouts.server";
import { updateOverlay, type OverlayAction, type OverlayUpdate } from "./overlay.server";
import { notifyTopicCredit } from "./topic-credit.server";

/**
 * A change of the overlay for the owner from the OBS dock or an assistant: the write quota, the update, the time
 * ranges of the replies, the notice to the overlay pages, and the topic credit, as from Streamer tools.
 */
export async function ownerOverlay(env: AppEnv, streamer: Streamer, action: OverlayAction): Promise<OverlayUpdate> {
  await consumeMutationQuota(env, streamer.ownerId);
  const update: OverlayUpdate = await updateOverlay(env, streamer.ownerId, streamer.id, action);
  // The time ranges of the replies follow the topic layer.
  if (update.changed && action.action === "layers") await followAnswerRanges(env, streamer.id, Date.now(), "change");
  if (update.changed) notifyOverlay(env, streamer.id);
  // A topic that the change put on stream credits its author.
  notifyTopicCredit(env, streamer.id, update);
  return update;
}

/**
 * A change of the layers and the layouts for the owner from Live or an assistant (`writeLayouts`), with the same
 * steps as `ownerOverlay`.
 */
export async function ownerLayouts(
  env: AppEnv,
  streamer: Streamer,
  change: (state: LayoutState, revision: number) => LayoutState,
): Promise<LayoutUpdate> {
  await consumeMutationQuota(env, streamer.ownerId);
  const update: LayoutUpdate = await writeLayouts(env, streamer.ownerId, streamer.id, change);
  // A layout can take the topic layer off stream, or put it there: the time ranges of the replies follow.
  if (update.layersChanged) await followAnswerRanges(env, streamer.id, Date.now(), "change");
  // Each write moves the revision. The other tabs of the owner load the layouts again from that message.
  if (update.changed) notifyOverlay(env, streamer.id);
  // Only the layers configure the character playground.
  if (update.layersChanged) notifyPlayground(env, streamer.id);
  // A layout that puts a topic on stream credits its author, as a feature in Live does.
  notifyTopicCredit(env, streamer.id, update);
  return update;
}

import type { AppEnv } from "../env";
import type { Streamer } from "../types";
import { followAnswerRanges } from "./answer-ranges.server";
import { consumeMutationQuota } from "./quota.server";
import { notifyOverlay } from "./live.server";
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

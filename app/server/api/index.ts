import { accountRoutes } from "./account";
import { assistantRoutes } from "./assistants";
import { adminRoutes } from "./admin";
import { aiRoutes } from "./ai";
import { channelRoutes } from "./channels";
import { chatBotRoutes } from "./chat-bot";
import { communityRoutes } from "./community";
import { cookieRoutes } from "./cookies";
import { entryRoutes } from "./entries";
import { heldRoutes } from "./held";
import { imageRoutes } from "./images";
import { dockRoutes } from "./dock";
import { liveRoutes } from "./live";
import { notificationRoutes } from "./notifications";
import { moderationRoutes } from "./moderation";
import { pageBlockRoutes } from "./page-blocks";
import type { ApiRoute } from "./router";
import { scheduleRoutes } from "./schedule";
import { streamerRoutes } from "./streamers";
import { streamReportRoutes } from "./stream-reports";
import { tipRoutes } from "./tips";

// Route `/api/*` except Better Auth and the live and activity upgrades. Match complete paths after `/api/`; order
// matters only for overlapping patterns. Add feature `ApiRoute[]` tables here. Page writes must call
// `assertStreamerWritable()`.
export const apiRoutes: readonly ApiRoute[] = [
  ...accountRoutes,
  ...assistantRoutes,
  ...streamerRoutes,
  ...entryRoutes,
  ...heldRoutes,
  ...notificationRoutes,
  ...imageRoutes,
  ...moderationRoutes,
  ...pageBlockRoutes,
  ...scheduleRoutes,
  ...communityRoutes,
  ...liveRoutes,
  ...dockRoutes,
  ...channelRoutes,
  ...chatBotRoutes,
  ...tipRoutes,
  ...adminRoutes,
  ...aiRoutes,
  ...cookieRoutes,
  ...streamReportRoutes,
];

export { dispatch } from "./router";

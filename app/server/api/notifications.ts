import { z } from "zod";
import { consumeMutationQuota } from "../data.server";
import {
  listNotifications,
  markAllNotifications,
  markNotification,
  saveNotificationPreferences,
} from "../discussion-notifications.server";
import { NOTIFICATION_FILTERS, type NotificationFilter } from "../../types";
import { listGroupItems } from "../notification-groups.server";
import { HttpError, json, queryParams, readJson } from "../http.server";
import { pushSubscriptionSchema, removePushSubscription, savePushSubscription } from "../push.server";
import { get, requireViewer, write, type ApiRoute } from "./router";

const ID = /^[a-f0-9]{32}$/u;

const switches = {
  replies: z.boolean(),
  mentions: z.boolean(),
  topics: z.boolean(),
  polls: z.boolean(),
  comments: z.boolean(),
  pollClosed: z.boolean(),
};

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("read"), id: z.string().regex(ID), read: z.boolean() }).strict(),
  z.object({ action: z.literal("readAll") }).strict(),
  z
    .object({
      action: z.literal("preferences"),
      ...switches,
      push: z.object(switches).strict(),
      email: z.object(switches).strict(),
      emailDaily: z.boolean(),
    })
    .strict(),
  z.object({ action: z.literal("subscribe"), subscription: pushSubscriptionSchema }).strict(),
  z.object({ action: z.literal("unsubscribe"), endpoint: z.string().max(1024) }).strict(),
]);

export const notificationRoutes: ApiRoute[] = [
  get(/notifications/, async ({ request, env, viewer }) => {
    const user = requireViewer(viewer);
    const query = queryParams(request, ["cursor", "group", "filter"]);
    const group = query.get("group");
    if (group === null) {
      const filter = query.get("filter") ?? "all";
      if (!(NOTIFICATION_FILTERS as readonly string[]).includes(filter))
        throw new HttpError(400, "Invalid notification filter.");
      return json(await listNotifications(env, user.id, query.get("cursor"), filter as NotificationFilter));
    }
    if (!ID.test(group)) throw new HttpError(400, "Invalid notification group.");
    return json({ items: await listGroupItems(env, user.id, group) });
  }),
  write("POST", /notifications/, async ({ request, env, viewer }) => {
    const action = await readJson(request, actionSchema);
    await consumeMutationQuota(env, viewer.id);
    switch (action.action) {
      case "read":
        await markNotification(env, viewer.id, action.id, action.read);
        break;
      case "readAll":
        await markAllNotifications(env, viewer.id);
        break;
      case "preferences":
        await saveNotificationPreferences(env, viewer.id, action);
        break;
      case "subscribe":
        await savePushSubscription(env, viewer.id, action.subscription);
        break;
      case "unsubscribe":
        await removePushSubscription(env, viewer.id, action.endpoint);
        break;
    }
    return json({ ok: true });
  }),
];

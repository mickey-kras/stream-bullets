import { consumeMutationQuota } from "../data.server";
import { json, queryParams, readJson } from "../http.server";
import { notifyActivityPage, notifyRoom } from "../live.server";
import {
  isSensitivePageAction,
  listModerationPages,
  moderatePage,
  officialSchema,
  pageActionSchema,
  pageQuerySchema,
  removeEntryAsAdmin,
  entryRemovalSchema,
  entryStatusSchema,
  setEntryStatus,
  setOfficial,
} from "../moderation.server";
import { notifyOwner } from "../notify.server";
import { adminBlock, blockActionSchema, changeRestriction, restrictionSchema, USER_ID } from "../page-blocks.server";
import { reportTranslationSchema, translateReport } from "../report-translation.server";
import { requestLocale } from "../../i18n/resolve";
import {
  listReportGroups,
  listReportItems,
  reportBulkSchema,
  reportGroupQuerySchema,
  reportItemQuerySchema,
  resolveReports,
} from "../report-groups.server";
import {
  assertionSchema,
  getStepUpStatus,
  keyNameSchema,
  listKeys,
  registerKey,
  registrationOptions,
  registrationSchema,
  removeKey,
  renameKey,
  requireAdminSession,
  requireAdminViewer,
  stepUpOptions,
  verifyStepUp,
} from "../stepup.server";
import { publishBlock } from "./page-blocks";
import { get, parsedQuery, write, type ApiRoute } from "./router";

// Step-up handlers require admin rights. Other handlers use `requireAdminSession` to enforce admin rights and
// `ADMIN_STEP_UP`.

const ID = "([0-9a-f-]{36})";
const ACCOUNT = USER_ID.source.slice(1, -1);
const path = (pattern: string): RegExp => new RegExp(pattern, "u");

export const adminRoutes: ApiRoute[] = [
  get(/admin\/stepup/u, async ({ request, app }) => {
    queryParams(request, []);
    return json(await getStepUpStatus(request, app));
  }),
  write("POST", /admin\/stepup\/options/u, async ({ request, app }) => {
    const admin = await requireAdminViewer(request, app);
    await consumeMutationQuota(app.env, admin.viewer.id);
    return json(await stepUpOptions(app.env, admin));
  }),
  write("POST", /admin\/stepup\/verify/u, async ({ request, app }) => {
    const input = await readJson(request, assertionSchema);
    const admin = await requireAdminViewer(request, app);
    await consumeMutationQuota(app.env, admin.viewer.id);
    return json(await verifyStepUp(app.env, admin, input));
  }),
  get(/admin\/keys/u, async ({ request, app }) => {
    queryParams(request, []);
    const admin = await requireAdminSession(request, app);
    return json({ keys: await listKeys(app.env, admin.viewer.id) });
  }),
  write("POST", /admin\/keys\/options/u, async ({ request, app }) => {
    const admin = await requireAdminViewer(request, app);
    await consumeMutationQuota(app.env, admin.viewer.id);
    return json(await registrationOptions(app.env, admin));
  }),
  write("POST", /admin\/keys/u, async ({ request, app }) => {
    const input = await readJson(request, registrationSchema);
    const admin = await requireAdminViewer(request, app);
    await consumeMutationQuota(app.env, admin.viewer.id);
    return json({ key: await registerKey(app.env, admin, input) }, 201);
  }),
  write("PATCH", path(`admin/keys/${ID}`), async ({ request, app, match }) => {
    const input = await readJson(request, keyNameSchema);
    const admin = await requireAdminSession(request, app);
    await consumeMutationQuota(app.env, admin.viewer.id);
    await renameKey(app.env, admin, match[1], input.name);
    return json({ id: match[1], name: input.name });
  }),
  write("DELETE", path(`admin/keys/${ID}`), async ({ request, app, match }) => {
    const admin = await requireAdminViewer(request, app);
    await consumeMutationQuota(app.env, admin.viewer.id);
    await removeKey(app.env, admin, match[1]);
    return json({ removed: match[1] });
  }),
  get(/admin\/streamers/u, async ({ request, app }) => {
    const admin = await requireAdminSession(request, app);
    const query = parsedQuery(request, ["status", "query", "cursor"], pageQuerySchema);
    return json(await listModerationPages(app.env, admin.viewer.id, query));
  }),
  write("POST", path(`admin/streamers/${ID}`), async ({ request, app, match }) => {
    const input = await readJson(request, pageActionSchema);
    const admin = await requireAdminSession(request, app, { sensitive: isSensitivePageAction(input.action) });
    await consumeMutationQuota(app.env, admin.viewer.id);
    const page = await moderatePage(app.env, admin, match[1], input);
    notifyRoom(app.env, page.id);
    notifyActivityPage(app.env, page.id);
    const emailed: boolean = input.notify ? await notifyOwner(app.env, page.id, input.action) : false;
    return json({ page, emailed });
  }),
  write("POST", path(`admin/streamers/${ID}/official`), async ({ request, app, match }) => {
    const input = await readJson(request, officialSchema);
    // Official-page changes require the same fresh key check as suspensions.
    const admin = await requireAdminSession(request, app, { sensitive: true });
    await consumeMutationQuota(app.env, admin.viewer.id);
    const page = await setOfficial(app.env, admin, match[1], input);
    notifyRoom(app.env, page.id);
    return json({ page });
  }),
  get(/admin\/report-groups/u, async ({ request, app }) => {
    const admin = await requireAdminSession(request, app);
    const query = parsedQuery(request, ["status", "query", "cursor"], reportGroupQuerySchema.omit({ group: true }));
    return json(await listReportGroups(app.env, admin.viewer.id, { ...query, group: "streamer" }));
  }),
  get(path(`admin/report-groups/${ID}`), async ({ request, app, match }) => {
    const admin = await requireAdminSession(request, app);
    const query = parsedQuery(request, ["status", "cursor"], reportItemQuerySchema.omit({ streamer: true }));
    const reader = { locale: requestLocale(request, admin.viewer.locale), keep: admin.viewer.keepOriginal };
    return json(await listReportItems(app.env, admin.viewer.id, { ...query, streamer: match[1] }, reader));
  }),
  // POST /api/admin/reports/translation {targetKind, targetId, locale} → {translation: {text, from?} | null}
  write("POST", /admin\/reports\/translation/u, async ({ request, app }) => {
    const input = await readJson(request, reportTranslationSchema);
    const admin = await requireAdminSession(request, app);
    return json({ translation: await translateReport(app.env, admin.viewer.id, input, admin.viewer.keepOriginal) });
  }),
  // POST /api/admin/streamers/:id/blocks {action: "block" | "unblock", userId, reason?, hide?} → {blocked, changed}
  write("POST", path(`admin/streamers/${ID}/blocks`), async ({ request, app, match }) => {
    const input = await readJson(request, blockActionSchema);
    const admin = await requireAdminSession(request, app);
    await consumeMutationQuota(app.env, admin.viewer.id);
    const result = await adminBlock(app.env, admin, match[1], input);
    if (result.changed) await publishBlock(app.env, match[1]);
    return json(result);
  }),
  // POST /api/admin/users/:id/restriction {action: "restrict", reason, note?} | {action: "lift", note?} → {restricted}
  write("POST", path(`admin/users/(${ACCOUNT})/restriction`), async ({ request, app, match }) => {
    const input = await readJson(request, restrictionSchema);
    // A restriction needs the same fresh key check as a suspension. Lifting it needs the normal one.
    const admin = await requireAdminSession(request, app, { sensitive: input.action === "restrict" });
    await consumeMutationQuota(app.env, admin.viewer.id);
    return json(await changeRestriction(app.env, admin, match[1], input));
  }),
  write("POST", /admin\/reports\/resolve/u, async ({ request, app }) => {
    const input = await readJson(request, reportBulkSchema);
    const admin = await requireAdminSession(request, app);
    await consumeMutationQuota(app.env, admin.viewer.id);
    const result = await resolveReports(app.env, admin, input);
    if (result.streamerId) notifyRoom(app.env, result.streamerId);
    return json({ status: result.status, resolved: result.resolved });
  }),
  write("POST", path(`admin/entries/${ID}/remove`), async ({ request, app, match }) => {
    const input = await readJson(request, entryRemovalSchema);
    const admin = await requireAdminSession(request, app);
    await consumeMutationQuota(app.env, admin.viewer.id);
    const result = await removeEntryAsAdmin(app.env, admin, match[1], input);
    notifyRoom(app.env, result.streamerId);
    return json({ removed: match[1], resolved: result.resolved });
  }),
  write("POST", path(`admin/entries/${ID}/status`), async ({ request, app, match }) => {
    const input = await readJson(request, entryStatusSchema);
    const admin = await requireAdminSession(request, app);
    await consumeMutationQuota(app.env, admin.viewer.id);
    const result = await setEntryStatus(app.env, admin, match[1], input);
    notifyRoom(app.env, result.streamerId);
    return json({ id: match[1], status: result.status, statusReason: result.statusReason });
  }),
];

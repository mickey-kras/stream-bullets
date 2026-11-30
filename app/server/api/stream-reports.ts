import { z } from "zod";
import type { AppEnv } from "../../env";
import { sessionCsv } from "../../lib/session-csv";
import { consumeMutationQuota, getOwnStreamer } from "../data.server";
import { HttpError, json, readJson, requireNotCrossSite } from "../http.server";
import { requireAdminSession } from "../stepup.server";
import {
  deleteStreamReport,
  forgetViewer,
  forgetViewerSchema,
  listStreamReports,
  readStreamReport,
} from "../stream-reports.server";
import { get, parsedQuery, requireViewer, write, type ApiContext, type ApiRoute } from "./router";

// The stream reports of the signed-in owner's page (docs/stream-reports.md). Reads are private: each read needs the
// owner and refuses a cross-site request.

const ID = "([0-9a-f-]{36})";
const path = (pattern: string): RegExp => new RegExp(pattern, "u");

const listQuery = z.object({ before: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() });

/** The page of the signed-in owner. A read from another site is refused: a report is private. */
async function ownPage({ request, env, viewer }: ApiContext): Promise<string> {
  requireNotCrossSite(request, env);
  const owner = requireViewer(viewer);
  const streamer = await getOwnStreamer(env, owner.id);
  if (!streamer) throw new HttpError(404, "You do not have a streamer page.");
  return streamer.id;
}

async function pageByHandle(env: AppEnv, handle: string): Promise<string> {
  const row = await env.DB.prepare("SELECT id FROM streamers WHERE handle = ?").bind(handle).first<{ id: string }>();
  if (!row) throw new HttpError(404, "Streamer page not found.");
  return row.id;
}

export const streamReportRoutes: ApiRoute[] = [
  // GET /api/stream-reports?before= → {reports, next}: the reports of the page, the newest first.
  get(/stream-reports/u, async (context) => {
    const streamerId = await ownPage(context);
    const { before } = parsedQuery(context.request, ["before"], listQuery);
    return json(await listStreamReports(context.env, streamerId, before ?? null));
  }),
  // GET /api/stream-reports/:id/csv → the report as a CSV file.
  get(path(`stream-reports/${ID}/csv`), async (context) => {
    const streamerId = await ownPage(context);
    parsedQuery(context.request, [], z.object({}));
    const detail = await readStreamReport(context.env, streamerId, context.match[1], Date.now());
    const day: string = new Date(detail.startedAt).toISOString().slice(0, 10);
    return new Response(sessionCsv(detail.report, detail.directTips), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="streambullets-stream-report-${day}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  }),
  // GET /api/stream-reports/:id → {report, polls, topics, directTips, ...}: one report.
  get(path(`stream-reports/${ID}`), async (context) => {
    const streamerId = await ownPage(context);
    parsedQuery(context.request, [], z.object({}));
    return json(await readStreamReport(context.env, streamerId, context.match[1], Date.now()));
  }),
  // DELETE /api/stream-reports/:id → {ok: true}: the owner deletes one ended report.
  write("DELETE", path(`stream-reports/${ID}`), async (context) => {
    const streamerId = await ownPage(context);
    await consumeMutationQuota(context.env, context.viewer.id);
    await deleteStreamReport(context.env, streamerId, context.match[1]);
    return json({ ok: true });
  }),
  // POST /api/admin/stream-reports/forget {handle, platform, userId} → {forgotten}: deletes the person key of a
  // viewer without an account, after the viewer asked (Privacy Policy, "Your rights").
  write("POST", /admin\/stream-reports\/forget/u, async ({ request, app }) => {
    const input = await readJson(request, forgetViewerSchema);
    const admin = await requireAdminSession(request, app, { sensitive: true });
    await consumeMutationQuota(app.env, admin.viewer.id);
    const streamerId = await pageByHandle(app.env, input.handle);
    return json({ forgotten: await forgetViewer(app.env, streamerId, input.platform, input.userId) });
  }),
];

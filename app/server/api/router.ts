import type { z } from "zod";
import type { AppContext, AppEnv } from "../../env";
import type { Viewer } from "../../types";
import { getViewer } from "../auth.server";
import { HttpError, errorResponse, queryParams, requireNotCrossSite, requireSameOrigin } from "../http.server";

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ApiContext {
  request: Request;
  app: AppContext;
  env: AppEnv;
  // Match against the path after `/api/`; groups hold parameters.
  match: RegExpExecArray;
  // The signed-in account, or null. Always set for writes.
  viewer: Viewer | null;
}

export interface WriteContext extends ApiContext {
  viewer: Viewer;
}

// GET/HEAD reads are public. The router requires sign-in, same origin, and no query string before write
// handlers run.
export type ApiRoute =
  | { method: "GET"; path: RegExp; handler: (context: ApiContext) => Promise<Response> }
  | { method: Exclude<Method, "GET">; path: RegExp; handler: (context: WriteContext) => Promise<Response> }
  | { method: Exclude<Method, "GET">; path: RegExp; open: true; handler: (context: ApiContext) => Promise<Response> };

export function get(path: RegExp, handler: (context: ApiContext) => Promise<Response>): ApiRoute {
  return { method: "GET", path, handler };
}

export function write(
  method: Exclude<Method, "GET">,
  path: RegExp,
  handler: (context: WriteContext) => Promise<Response>,
): ApiRoute {
  return { method, path, handler };
}

// Public writes allow signed-out/non-browser clients but refuse cross-origin browser requests.
export function openWrite(
  method: Exclude<Method, "GET">,
  path: RegExp,
  handler: (context: ApiContext) => Promise<Response>,
): ApiRoute {
  return { method, path, open: true, handler };
}

// Parses the query string with a schema. Unknown or repeated keys are rejected.
export function parsedQuery<T>(request: Request, keys: string[], schema: z.ZodType<T>): T {
  const result = schema.safeParse(Object.fromEntries(queryParams(request, keys)));
  if (!result.success) throw new HttpError(400, "Invalid query parameters.");
  return result.data;
}

export function requireViewer(viewer: Viewer | null): Viewer {
  if (!viewer) throw new HttpError(401, "Sign in to continue.");
  return viewer;
}

function anchored(path: RegExp, value: string): RegExpExecArray | null {
  const match = path.exec(value);
  return match?.index === 0 && match[0].length === value.length ? match : null;
}

// Match paths after `/api/`. Unknown paths return 404 before auth; unsupported methods return 405.
export async function dispatch(
  routes: readonly ApiRoute[],
  request: Request,
  app: AppContext,
  path: string,
): Promise<Response> {
  try {
    const method = request.method === "HEAD" ? "GET" : request.method;
    if (!routes.some((route: ApiRoute) => anchored(route.path, path) !== null))
      throw new HttpError(404, "Endpoint not found.");
    const open: boolean = routes.some(
      (route: ApiRoute) => "open" in route && route.method === method && anchored(route.path, path) !== null,
    );
    let viewer: Viewer | null;
    if (method === "GET") {
      viewer = await getViewer(request, app);
    } else if (open) {
      requireNotCrossSite(request, app.env);
      queryParams(request, []);
      viewer = await getViewer(request, app);
    } else {
      requireSameOrigin(request, app.env);
      queryParams(request, []);
      viewer = requireViewer(await getViewer(request, app));
    }
    // The first route of this method whose path matches handles the request.
    const route = routes.find((candidate: ApiRoute) => candidate.method === method && anchored(candidate.path, path));
    const match = route ? anchored(route.path, path) : null;
    if (!route || !match) throw new HttpError(405, "Method not allowed.");
    const context = { request, app, env: app.env, match };
    if (route.method === "GET" || "open" in route) return await route.handler({ ...context, viewer });
    return await route.handler({ ...context, viewer: requireViewer(viewer) });
  } catch (error) {
    return errorResponse(error, request, app.requestId);
  }
}

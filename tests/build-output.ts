import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

// The browser tests run the built Worker. The Cloudflare Vite plugin 1 writes `build/server/wrangler.json`. Version 2
// writes the Build Output Specification under `.cloudflare/output/v1`. These helpers read either layout.

/** A Wrangler configuration for the local Worker, with absolute paths. */
export interface WranglerConfig {
  name: string;
  main: string;
  assets?: { directory: string; [key: string]: unknown };
  vars?: Record<string, string>;
  d1_databases: { binding: string; database_name: string; database_id?: string; migrations_dir?: string }[];
  [key: string]: unknown;
}

/** The built server modules and the static assets of the local Worker. */
export interface ServerBundle {
  root: string;
  main: string;
  modules: string[];
  assets: string;
}

const legacyConfig: string = resolve("build/server/wrangler.json");
const outputWorker: string = resolve(".cloudflare/output/v1/workers/default");

/** A binding in the `env` of a Build Output Worker configuration. */
interface OutputBinding {
  type: string;
  value?: string;
  name?: string;
  id?: string;
  worker?: string;
  exportName?: string;
  namespace?: string;
  simple?: { limit: number; period: number };
}

/** The parts of a Build Output Worker configuration that the local Worker uses. */
interface OutputConfig {
  name: string;
  compatibilityDate: string;
  compatibilityFlags?: string[];
  triggers?: { type: string; schedule?: string }[];
  env?: Record<string, OutputBinding>;
  exports?: Record<string, { type: string; storage?: string }>;
  manifest?: { mainModule?: string };
}

function missing(): Error {
  return new Error("Build the application before browser tests.");
}

/** Converts the Build Output configuration of the local Worker to the Wrangler fields that `wrangler dev` reads. */
function fromOutput(output: OutputConfig): WranglerConfig {
  const config: WranglerConfig = {
    name: output.name,
    main: resolve(outputWorker, "bundle", output.manifest?.mainModule ?? "index.js"),
    compatibility_date: output.compatibilityDate,
    compatibility_flags: output.compatibilityFlags ?? [],
    rules: [{ type: "ESModule", globs: ["**/*.js", "**/*.mjs"] }],
    no_bundle: true,
    assets: { directory: resolve(outputWorker, "assets") },
    vars: {},
    d1_databases: [],
  };
  const vars: Record<string, string> = {};
  const r2: { binding: string; bucket_name: string }[] = [];
  const objects: { name: string; class_name: string; script_name?: string }[] = [];
  const limits: { name: string; namespace_id: string; simple: { limit: number; period: number } }[] = [];
  for (const [binding, value] of Object.entries(output.env ?? {})) {
    if (value.type === "text" && value.value !== undefined) vars[binding] = value.value;
    else if (value.type === "d1" && value.name)
      config.d1_databases.push({ binding, database_name: value.name, database_id: value.id });
    else if (value.type === "r2" && value.name) r2.push({ binding, bucket_name: value.name });
    else if (value.type === "durable-object" && value.exportName)
      objects.push({
        name: binding,
        class_name: value.exportName,
        ...(value.worker && value.worker !== output.name ? { script_name: value.worker } : {}),
      });
    else if (value.type === "rate-limit" && value.namespace && value.simple)
      limits.push({ name: binding, namespace_id: value.namespace, simple: value.simple });
    else if (value.type === "ai") config.ai = { binding };
    // The `.dev.vars` names of a developer's checkout. The browser tests set their own secrets.
    else if (value.type === "secret") continue;
    else throw new Error(`The local Worker has a ${value.type} binding that the browser tests do not support: ${binding}`);
  }
  config.vars = vars;
  config.r2_buckets = r2;
  config.durable_objects = { bindings: objects };
  config.ratelimits = limits;
  // A local state directory starts empty, so one migration creates every Durable Object class that the Worker exports.
  const classes: string[] = Object.entries(output.exports ?? {})
    .filter(([, value]) => value.type === "durable-object" && value.storage === "sqlite")
    .map(([name]) => name);
  if (classes.length) config.migrations = [{ tag: "v1", new_sqlite_classes: classes }];
  const crons: string[] = (output.triggers ?? []).flatMap((trigger) =>
    trigger.type === "scheduled" && trigger.schedule ? [trigger.schedule] : [],
  );
  config.triggers = { crons };
  return config;
}

/** The Wrangler configuration of the local Worker from the last build. */
export async function localWorker(): Promise<WranglerConfig> {
  if (existsSync(legacyConfig)) {
    const build = JSON.parse(await readFile(legacyConfig, "utf8")) as WranglerConfig;
    if (!build.main || !Array.isArray(build.d1_databases)) throw missing();
    return {
      ...build,
      main: resolve(dirname(legacyConfig), build.main),
      ...(build.assets
        ? { assets: { ...build.assets, directory: resolve(dirname(legacyConfig), build.assets.directory) } }
        : {}),
    };
  }
  const path: string = resolve(outputWorker, "worker.config.json");
  if (!existsSync(path)) throw missing();
  return fromOutput(JSON.parse(await readFile(path, "utf8")) as OutputConfig);
}

/** The server modules and static assets of the last build, for a Worker that a test runs in Miniflare. */
export async function serverBundle(): Promise<ServerBundle> {
  const legacy: boolean = existsSync(legacyConfig);
  const root: string = legacy ? resolve("build/server") : resolve(outputWorker, "bundle");
  const main: string = resolve(root, "index.js");
  if (!existsSync(main)) throw missing();
  const chunks: string[] = (await readdir(resolve(root, "assets")))
    .filter((file: string): boolean => file.endsWith(".js"))
    .map((file: string): string => resolve(root, "assets", file));
  return {
    root,
    main,
    modules: [main, ...chunks],
    assets: legacy ? resolve("build/client") : resolve(outputWorker, "assets"),
  };
}

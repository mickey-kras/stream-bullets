import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { bindings, defineConfig, exports, triggers } from "cf/config";

// The Cloudflare Vite plugin and `cf` read this file. `--mode test-environment` builds the test Worker and `--mode prod`
// builds the production Worker. Every other mode, such as `development` for `pnpm dev` and `production` for a plain
// build, gives the local Worker that development and the browser tests use. Vitest's mode is `test`, so the test
// Worker has a longer name.
const account = "4c8f932bbf73d6901fbb40f559f6e1f4";
const compatibility = { compatibilityDate: "2026-10-25" as const, compatibilityFlags: ["nodejs_compat"] };
// Logs store error classes, frames, and Ray IDs. Issues groups failures; source maps resolve frames.
const observability = { enabled: true, headSamplingRate: 1, issues: { enabled: true } };
// Hourly jobs, the translation of new and old content each 10 minutes, and the repair of tip events each minute.
const crons = ["17 * * * *", "*/10 * * * *", "* * * * *"].map((schedule) => triggers.scheduled({ schedule }));
const objects = {
  PollRoom: exports.durableObject({ storage: "sqlite" }),
  ChannelIngest: exports.durableObject({ storage: "sqlite" }),
};
// A deployment build sets DEPLOYED_COMMIT to the full commit SHA that it builds.
function deployedCommit(): string {
  const commit = process.env.DEPLOYED_COMMIT ?? "";
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("Set DEPLOYED_COMMIT to the full commit SHA for a deployment build.");
  return commit;
}
function rooms(worker: string) {
  return {
    POLL_ROOMS: bindings.durableObject({ worker, exportName: "PollRoom" }),
    CHANNEL_INGEST: bindings.durableObject({ worker, exportName: "ChannelIngest" }),
  };
}
// Bindings share counters by namespace. Isolate development and test from production rate limits.
function limiter(namespace: string) {
  return { REQUEST_LIMITER: bindings.rateLimit({ namespace, simple: { limit: 120, period: 60 } }) };
}
// The local Worker gets only declared secrets. Declare each name in `.dev.vars.<mode>`, or else `.dev.vars`, as the
// plugin reads them, so that a value there also replaces a variable of the same name.
function localSecrets(mode: string | undefined, variables: Record<string, { type: string }>) {
  const file = [`.dev.vars.${mode}`, ".dev.vars"].find((path) => existsSync(path));
  const names = file === undefined ? [] : Object.keys(parseEnv(readFileSync(file, "utf8")));
  return Object.fromEntries(
    names.filter((name) => variables[name] === undefined || variables[name].type === "text").map((name) => [name, bindings.secret()]),
  );
}

export default defineConfig(({ mode }) => {
  switch (mode) {
    case "test-environment": {
      const database = "e475eb5b-db31-43bd-8692-5926711e8faa";
      return {
        accountId: account,
        worker: {
          name: "stream-bullets-test",
          ...compatibility,
          entrypoint: "worker/index.ts",
          workersDev: false,
          previewUrls: false,
          observability,
          domains: ["test.streambullets.com"],
          env: {
            APP_ORIGIN: bindings.text("https://test.streambullets.com"),
            APP_ENV: bindings.text("test"),
            ADMIN_EMAILS: bindings.text("admin@example.test"),
            TEST_DATABASE_ID: bindings.text(database),
            DEPLOYED_COMMIT: bindings.text(deployedCommit()),
            DB: bindings.d1({ name: "stream-bullets-test", id: database }),
            IMAGES: bindings.r2({ name: "stream-bullets-test-images" }),
            ...rooms("stream-bullets-test"),
            ...limiter("1003"),
            AI: bindings.ai({}),
          },
          exports: objects,
        },
      };
    }
    case "prod": {
      return {
        accountId: account,
        worker: {
          name: "stream-bullets",
          ...compatibility,
          entrypoint: "worker/index.ts",
          workersDev: false,
          previewUrls: false,
          observability,
          domains: ["streambullets.com"],
          triggers: crons,
          env: {
            APP_ORIGIN: bindings.text("https://streambullets.com"),
            APP_ENV: bindings.text("production"),
            NOTIFY_FROM: bindings.text("support@streambullets.com"),
            // Assistants create the GitHub issues of stream bugs here (docs/assistant-setup.md).
            ISSUE_REPOSITORY: bindings.text("mickey-kras/stream-bullets"),
            DEPLOYED_COMMIT: bindings.text(deployedCommit()),
            // Owner moderation notices and host approval emails (app/server/notify.server.ts). The sending domain is
            // set up in Cloudflare Email Service; sending to any address needs the Workers Paid plan.
            NOTIFY_EMAIL: bindings.sendEmail({}),
            DB: bindings.d1({ name: "stream-bullets", id: "9d80f5b9-9099-4efc-9797-c5ca1314bfbf" }),
            IMAGES: bindings.r2({ name: "stream-bullets-images" }),
            ...rooms("stream-bullets"),
            ...limiter("1001"),
            AI: bindings.ai({}),
            IMAGE_TRANSFORM: bindings.images({}),
          },
          exports: objects,
        },
      };
    }
    default: {
      const env = {
        APP_ORIGIN: bindings.text("http://localhost:5173"),
        ADMIN_STEP_UP: bindings.text("report"),
        ASSISTANTS: bindings.text("on"),
        // Only local state uses this ID. `pnpm db:migrate` applies the migrations to it.
        DB: bindings.d1({ name: "stream-bullets", id: "b9d50309-d36f-4786-b7c0-6a144cbdf77b" }),
        IMAGES: bindings.r2({ name: "stream-bullets-images" }),
        ...rooms("stream-bullets"),
        ...limiter("1002"),
      };
      return {
        accountId: account,
        worker: {
          name: "stream-bullets",
          ...compatibility,
          entrypoint: "worker/index.ts",
          observability,
          triggers: crons,
          env: { ...env, ...localSecrets(mode, env) },
          exports: objects,
        },
      };
    }
  }
});

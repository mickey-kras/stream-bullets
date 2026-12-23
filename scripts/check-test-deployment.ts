import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// `pnpm build:test` writes the Build Output Specification. These checks keep the test Worker isolated from production.
interface Binding {
  type: string;
  value?: string;
  name?: string;
  id?: string;
  worker?: string;
  exportName?: string;
  namespace?: string;
}

interface DeploymentConfig {
  name: string;
  workersDev: boolean;
  previewUrls: boolean;
  domains?: string[];
  routes?: unknown[];
  triggers?: unknown[];
  env: Record<string, Binding>;
  exports?: Record<string, { type: string; storage?: string }>;
}

const output = ".cloudflare/output/v1";
const root = JSON.parse(readFileSync(`${output}/config.json`, "utf8")) as {
  settings?: { accountId?: string };
  buildContext?: { mode?: string; isPreview?: boolean };
};
assert.equal(root.settings?.accountId, "4c8f932bbf73d6901fbb40f559f6e1f4");
assert.equal(root.buildContext?.mode, "test-environment");
assert.equal(root.buildContext?.isPreview, false);

const config = JSON.parse(readFileSync(`${output}/workers/default/worker.config.json`, "utf8")) as DeploymentConfig;
assert.equal(config.name, "stream-bullets-test");
assert.equal(config.workersDev, false);
assert.equal(config.previewUrls, false);
assert.deepEqual(config.domains, ["test.streambullets.com"]);
assert.ok(config.routes === undefined || config.routes.length === 0, "Unexpected route");
// The test Worker runs no scheduled jobs.
assert.ok(config.triggers === undefined || config.triggers.length === 0, "Unexpected trigger");

const env = config.env;
const text = (name: string): string | undefined => (env[name]?.type === "text" ? env[name].value : undefined);
assert.equal(text("APP_ORIGIN"), "https://test.streambullets.com");
assert.equal(text("APP_ENV"), "test");
assert.equal(text("ADMIN_EMAILS"), "admin@example.test");
assert.equal(text("TEST_DATABASE_ID"), "e475eb5b-db31-43bd-8692-5926711e8faa");
assert.match(text("DEPLOYED_COMMIT") ?? "", /^[a-f0-9]{40}$/);
const variables = Object.entries(env)
  .filter(([, binding]) => binding.type === "text")
  .map(([name]) => name)
  .sort();
assert.deepEqual(variables, ["ADMIN_EMAILS", "APP_ENV", "APP_ORIGIN", "DEPLOYED_COMMIT", "TEST_DATABASE_ID"]);

assert.deepEqual(env.DB, { type: "d1", name: "stream-bullets-test", id: text("TEST_DATABASE_ID") });
assert.deepEqual(env.IMAGES, { type: "r2", name: "stream-bullets-test-images" });
assert.deepEqual(env.POLL_ROOMS, { type: "durable-object", worker: "stream-bullets-test", exportName: "PollRoom" });
assert.deepEqual(env.CHANNEL_INGEST, {
  type: "durable-object",
  worker: "stream-bullets-test",
  exportName: "ChannelIngest",
});
assert.equal(env.REQUEST_LIMITER?.type, "rate-limit");
assert.equal(env.REQUEST_LIMITER.namespace, "1003");
// Workers AI has no stored data, so the test deployment can use the same binding name as production.
assert.ok(env.AI === undefined || env.AI.type === "ai", "Unexpected ai binding");

// Every other binding could reach production data or send mail, so the test Worker has none.
const expected = new Set([...variables, "DB", "IMAGES", "POLL_ROOMS", "CHANNEL_INGEST", "REQUEST_LIMITER", "AI"]);
for (const [name, binding] of Object.entries(env)) {
  assert.ok(expected.has(name), `Unexpected ${binding.type} binding: ${name}`);
}
assert.deepEqual(config.exports, {
  PollRoom: { type: "durable-object", storage: "sqlite" },
  ChannelIngest: { type: "durable-object", storage: "sqlite" },
});

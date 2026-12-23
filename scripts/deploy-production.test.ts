import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";

const previousVersion: string = randomUUID();
const replacementVersion: string = randomUUID();
const commit: string = "a".repeat(40);
const previousCommit: string = "b".repeat(40);

/** The Build Output that `pnpm build:production` writes: the mode, the Worker name and the commit that it serves. */
interface Build {
  mode: string;
  name: string;
  commit: string;
}

async function writeBuild(directory: string, build: Build): Promise<string> {
  const output: string = join(directory, "output");
  await mkdir(join(output, "workers/default"), { recursive: true });
  await writeFile(join(output, "config.json"), JSON.stringify({ buildContext: { mode: build.mode, isPreview: false } }));
  await writeFile(
    join(output, "workers/default/worker.config.json"),
    JSON.stringify({ name: build.name, env: { DEPLOYED_COMMIT: { type: "text", value: build.commit } } }),
  );
  return output;
}

async function deploy(
  scenario: string,
  settings: Readonly<Record<string, string>> = {},
  build: Build = { mode: "prod", name: "stream-bullets", commit },
): Promise<{ status: number | null; calls: string; output: string }> {
  const directory: string = await mkdtemp(join(tmpdir(), "production-deploy-"));
  try {
    const calls: string = join(directory, "calls");
    await writeFile(calls, "");
    const deployment = (version: string): string =>
      JSON.stringify([{ created_on: "2026-11-01", versions: [{ version_id: version, percentage: 100 }] }]);
    await writeFile(
      join(directory, "pnpm"),
      `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$CALLS"
case "$*" in
  *"deployments list"*)
    if [ "$SCENARIO" = "no-active-version" ]; then echo '[]'; exit; fi
    if [ "$SCENARIO" = "version-changed" ] && [ "$(grep -c 'deployments list' "$CALLS")" -gt 1 ]; then
      printf '%s\\n' '${deployment(replacementVersion)}'
    else
      printf '%s\\n' '${deployment(previousVersion)}'
    fi ;;
  *"migrations apply"*) [ "$SCENARIO" != "migration-fails" ] ;;
  *"rollback"*) [ "$SCENARIO" != "rollback-fails" ] ;;
  *"cf deploy"*) [ "$SCENARIO" != "deploy-fails" ] ;;
esac
`,
    );
    // The Worker that serves a request: the previous one until the deploy, the new one after it until a rollback.
    // "stale" keeps the previous one at the edge, "stale-rollback" keeps the new one after the rollback.
    await writeFile(
      join(directory, "curl"),
      `#!/usr/bin/env bash
shopt -s extglob
printf '%s\\n' "$*" >> "$CALLS"
revision=$PREVIOUS_COMMIT
if [ "$SCENARIO" = "no-revision" ]; then revision=""; fi
if grep -q 'cf deploy --' "$CALLS" && [ "$SCENARIO" != "stale" ]; then revision=$COMMIT; fi
if grep -q 'wrangler rollback' "$CALLS" && [ "$SCENARIO" != "stale-rollback" ]; then
  revision=$PREVIOUS_COMMIT
  if [ "$SCENARIO" = "no-revision" ]; then revision=""; fi
fi
if [ "$SCENARIO" = "same-commit" ]; then revision=$COMMIT; fi
header=""
if [ -n "$revision" ]; then header="X-StreamBullets-Revision: $revision\\r\\n"; fi
if [[ "$*" == *"--dump-header"* ]]; then
  if [ "$SCENARIO" = "missing-marker" ]; then printf 'HTTP/2 200\\r\\n\\r\\n';
  elif [ "$SCENARIO" = "unsupported-marker" ]; then printf 'HTTP/2 200\\r\\nX-StreamBullets-Binary-Labels: 10\\r\\n\\r\\n';
  else printf "HTTP/2 200\\r\\nx-streambullets-binary-labels: 1\\r\\n$header\\r\\n"; fi
elif [[ "$*" == *"fonts.css"* ]]; then
  exit 0
elif [[ "$*" == *"/api/streamers"* ]]; then
  [ "$SCENARIO" != "api-fails" ] || [ "$revision" != "$COMMIT" ]
elif [ "$SCENARIO" = "restored-smoke-fails" ] || { [ "$revision" = "$COMMIT" ] && [[ "$SCENARIO" == @(smoke-fails|stale-rollback|rollback-fails) ]]; }; then
  printf "HTTP/2 200\\r\\n$header\\r\\n%s\\n" 'Broken page'
else
  printf "HTTP/2 200\\r\\n$header\\r\\n%s\\n" '<h1 id="landing-title">Stream Bullets</h1>'
fi
`,
    );
    await chmod(join(directory, "pnpm"), 0o755);
    await chmod(join(directory, "curl"), 0o755);
    const result = spawnSync("bash", [resolve("scripts/deploy-production.sh")], {
      env: {
        ...process.env,
        PATH: `${directory}:${process.env.PATH}`,
        CALLS: calls,
        BUILD_OUTPUT: await writeBuild(directory, build),
        SCENARIO: scenario,
        GITHUB_SHA: commit,
        COMMIT: commit,
        PREVIOUS_COMMIT: previousCommit,
        SMOKE_ATTEMPTS: "3",
        SMOKE_DELAY: "0",
        ...settings,
      },
      encoding: "utf8",
    });
    return { status: result.status, calls: await readFile(calls, "utf8"), output: result.stdout + result.stderr };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

void describe("production deployment recovery", (): void => {
  void it("verifies the active reader before migrating and keeps a successful deployment", async (): Promise<void> => {
    const result = await deploy("success");
    assert.equal(result.status, 0);
    const calls: string[] = result.calls.trim().split("\n");
    assert.ok(calls[0].includes("wrangler deployments list --name stream-bullets --json"));
    assert.ok(calls[1].includes("--dump-header -"));
    assert.ok(calls[1].includes("Cache-Control: no-cache"));
    assert.ok(calls[2].includes("deployments list"));
    assert.ok(calls[3].includes("cf d1 migrations apply 9d80f5b9-9099-4efc-9797-c5ca1314bfbf --dir drizzle"));
    assert.ok(calls[4].includes(`cf deploy --prebuilt --no-provision --message commit ${commit}`));
    assert.ok(calls[5].includes("--include https://streambullets.com/"));
    assert.ok(!result.calls.includes("wrangler rollback"));
  });

  void it("rolls back when every smoke response comes from the previous Worker", async (): Promise<void> => {
    const result = await deploy("stale");
    assert.notEqual(result.status, 0);
    // Three reads of the landing page find the previous revision; its content does not count.
    assert.ok(result.output.includes(`production serves revision ${previousCommit}, not ${commit} yet`));
    assert.ok(result.output.includes(`did not serve revision ${commit}`));
    assert.ok(result.calls.includes(`wrangler rollback ${previousVersion}`));
    assert.ok(result.output.includes("Previous Worker restored"));
  });

  void it("ends each smoke check at its time budget and still rolls back", async (): Promise<void> => {
    const result = await deploy("stale", { SMOKE_ATTEMPTS: "50", SMOKE_BUDGET: "0" });
    assert.notEqual(result.status, 0);
    // One read for the new version, one for the restored one: the budget stops the remaining 49 attempts.
    const reads: number = result.calls.split("\n").filter((call: string) => call.includes("--include")).length;
    assert.equal(reads, 2);
    assert.ok(result.calls.includes(`wrangler rollback ${previousVersion}`));
    assert.ok(result.output.includes("Previous Worker restored"));
  });

  void it("fails the rollback check while the edge still serves the new Worker", async (): Promise<void> => {
    const result = await deploy("stale-rollback");
    assert.notEqual(result.status, 0);
    assert.ok(result.calls.includes(`wrangler rollback ${previousVersion}`));
    assert.ok(result.output.includes(`production serves revision ${commit}, not ${previousCommit} yet`));
    assert.ok(result.output.includes("Rollback smoke check failed"));
    assert.ok(!result.output.includes("Previous Worker restored"));
  });

  void it("deploys over a previous Worker that sends no revision", async (): Promise<void> => {
    const result = await deploy("no-revision");
    assert.equal(result.status, 0);
    assert.ok(!result.calls.includes("wrangler rollback"));
  });

  void it("refuses a commit that production already serves before migrations", async (): Promise<void> => {
    const result = await deploy("same-commit");
    assert.notEqual(result.status, 0);
    assert.ok(!result.calls.includes("migrations apply"));
    assert.ok(result.output.includes("already serves this commit"));
  });

  void it("refuses a missing or unsupported reader marker before migrations or traffic changes", async (): Promise<void> => {
    for (const scenario of ["missing-marker", "unsupported-marker"]) {
      const result = await deploy(scenario);
      assert.notEqual(result.status, 0);
      assert.ok(!result.calls.includes("migrations apply"));
      assert.ok(!result.calls.includes("cf deploy --"));
      assert.ok(!result.calls.includes("wrangler rollback"));
      assert.ok(result.output.includes("binary-label compatible reader"));
    }
  });

  void it("rejects a changed active version before migrations or deployment", async (): Promise<void> => {
    const result = await deploy("version-changed");
    assert.notEqual(result.status, 0);
    assert.ok(!result.calls.includes("migrations apply"));
    assert.ok(!result.calls.includes("cf deploy --"));
    assert.ok(!result.calls.includes("wrangler rollback"));
    assert.ok(result.output.includes("active Worker changed"));
  });

  void it("stops on migration failure without changing the active Worker", async (): Promise<void> => {
    const result = await deploy("migration-fails");
    assert.notEqual(result.status, 0);
    assert.ok(result.calls.includes("migrations apply"));
    assert.ok(!result.calls.includes("cf deploy --"));
    assert.ok(!result.calls.includes("wrangler rollback"));
  });

  void it("restores the captured version and checks it after a failed smoke", async (): Promise<void> => {
    const result = await deploy("smoke-fails");
    assert.notEqual(result.status, 0);
    assert.ok(result.calls.includes(`wrangler rollback ${previousVersion}`));
    assert.equal(result.calls.match(/https:\/\/streambullets.com\/$/gm)?.length, 3);
    assert.ok(result.output.includes("Previous Worker restored"));
  });

  void it("rolls back when the new Worker serves the page but its API cannot read the database", async (): Promise<void> => {
    const result = await deploy("api-fails");
    assert.notEqual(result.status, 0);
    assert.match(result.calls, /^.* https:\/\/streambullets\.com\/api\/streamers --output \/dev\/null$/m);
    assert.ok(result.calls.includes(`wrangler rollback ${previousVersion}`));
    assert.ok(result.output.includes("Previous Worker restored"));
  });

  void it("stops before migrations or deployment without a rollback target", async (): Promise<void> => {
    const result = await deploy("no-active-version");
    assert.notEqual(result.status, 0);
    assert.ok(!result.calls.includes("migrations apply"));
    assert.ok(!result.calls.includes("cf deploy --"));
    assert.ok(!result.calls.includes("wrangler rollback"));
  });

  void it("reports a failed smoke check on the restored version", async (): Promise<void> => {
    const result = await deploy("restored-smoke-fails");
    assert.notEqual(result.status, 0);
    assert.ok(result.output.includes("Rollback smoke check failed"));
    assert.ok(!result.output.includes("Previous Worker restored"));
  });

  void it("refuses a build of another mode, Worker or commit before any change", async (): Promise<void> => {
    for (const build of [
      { mode: "test", name: "stream-bullets", commit },
      { mode: "prod", name: "stream-bullets-test", commit },
      { mode: "prod", name: "stream-bullets", commit: previousCommit },
    ]) {
      const result = await deploy("success", {}, build);
      assert.notEqual(result.status, 0);
      assert.equal(result.calls, "");
      assert.ok(result.output.includes(`not the production build of ${commit}`));
    }
  });

  void it("recovers when deploy fails and reports rollback failure", async (): Promise<void> => {
    const failedDeploy = await deploy("deploy-fails");
    assert.notEqual(failedDeploy.status, 0);
    assert.ok(failedDeploy.calls.includes(`wrangler rollback ${previousVersion}`));
    const failedRollback = await deploy("rollback-fails");
    assert.notEqual(failedRollback.status, 0);
    assert.ok(failedRollback.output.includes("Automatic rollback failed"));
  });
});

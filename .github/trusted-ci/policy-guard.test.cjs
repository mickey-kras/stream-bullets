const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const {
  inspectChanges,
  validComment,
  snapshot,
  run,
  runWithStatus,
  STATUS_CONTEXT,
  CHECK_NAME,
} = require("./policy-guard.cjs");
const { inspect, isPolicyPath, isApplicationPath } = require("./policy.cjs");
const SHA = "a".repeat(40);
const BASE = "b".repeat(40);
const TRUSTED = "c".repeat(40);
const OWNER = { login: "mickey-kras", id: 24433677, type: "User" };
const entry = (sha = SHA, mode = "100644") => ({ sha, mode, type: "blob" });

test("all gate inputs, including the real ESLint config, scripts and pins, are protected", () => {
  for (const name of [
    "eslint.config.mjs",
    "playwright.config.ts",
    "tsconfig.json",
    "vite.config.ts",
    ".npmrc",
    ".pnpmfile.cjs",
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".github/workflows/quality.yml",
    ".github/trusted-ci/policy-guard.cjs",
    ".vale/styles/test.yml",
    "scripts/check.cjs",
    "sonar-project.properties",
  ]) {
    assert.equal(isPolicyPath(name), true, name);
    assert.ok(
      inspectChanges({}, { [name]: entry() }).some((message) => message.includes("exact-head")),
      name,
    );
  }
  assert.equal(isPolicyPath("app/main.tsx"), false);
});

test("coverage gate modules and resolution shadows require policy admission", () => {
  const basenames = ["tests/e2e/coverage", "tests/e2e/coverage-navigation.spec", "tests/e2e-coverage.test"];
  const suffixes = ["", ".js", ".ts", ".jsx", ".tsx", ".cjs", ".mjs", ".cts", ".mts", "/index.ts", "/package.json"];
  for (const basename of basenames) {
    for (const suffix of suffixes) {
      const name = `${basename}${suffix}`;
      assert.equal(isPolicyPath(name), true, name);
      assert.equal(isApplicationPath(name), false, name);
      assert.ok(
        inspectChanges({}, { [name]: entry() }).some((message) => message.includes("exact-head")),
        name,
      );
      assert.deepEqual(inspectChanges({}, { [name]: entry() }, true), [], name);
    }
  }
  for (const name of [
    "tests/e2e/coverage-extra.ts",
    "tests/e2e/coverage-navigation.spec-extra.ts",
    "tests/e2e-coverage.test-extra.ts",
    "tests/e2e/topics.spec.ts",
  ]) {
    assert.equal(isPolicyPath(name), false, name);
    assert.equal(isApplicationPath(name), true, name);
  }
});

test("rejects scanner replacement, deletion, additions and symlinks; admits only policy-only updates", () => {
  const name = ".github/workflows/quality.yml";
  const base = { [name]: entry(BASE), "app/main.tsx": entry(BASE) };
  assert.deepEqual(inspectChanges(base, base), []);
  for (const head of [
    { ...base, [name]: entry() },
    { "app/main.tsx": entry(BASE) },
    { ...base, ".github/workflows/bypass.yml": entry() },
  ]) {
    assert.ok(inspectChanges(base, head).length);
    assert.deepEqual(inspectChanges(base, head, true), []);
  }
  assert.ok(
    inspectChanges(base, { ...base, [name]: entry(SHA, "120000") }, true).some((message) =>
      message.includes("regular file"),
    ),
  );
  assert.ok(
    inspectChanges(base, { [name]: entry(), "app/main.tsx": entry() }, true).includes(
      "Separate CI policy changes from application changes",
    ),
  );
});

test("policy changes allow prose but reject application and executable changes", () => {
  const base = { "eslint.config.mjs": entry(BASE) };
  for (const name of ["README.md", "SECURITY.md", "docs/policy.markdown", "docs/setup.rst", "LICENSE", "NOTICE.txt"]) {
    assert.equal(isApplicationPath(name), false, name);
    assert.deepEqual(inspectChanges(base, { "eslint.config.mjs": entry(), [name]: entry() }, true), [], name);
  }
  for (const name of [
    "app/main.tsx",
    "worker/main.ts",
    "db/schema.ts",
    "drizzle/migration.sql",
    "tests/check.test.ts",
    "main.mjs",
    "tools/bypass.py",
    "docs/executable.mdx",
    "graphify-out/execute.js",
    "graphify-out/other.json",
  ]) {
    assert.equal(isApplicationPath(name), true, name);
    assert.ok(
      inspectChanges(base, { "eslint.config.mjs": entry(), [name]: entry() }, true).includes(
        "Separate CI policy changes from application changes",
      ),
      name,
    );
  }
});

test("owner comment admission binds exact head, base and trusted policy and supports revocation", () => {
  const comment = { id: 1, user: OWNER, body: `Approve CI policy: head=${SHA} base=${BASE} trusted=${TRUSTED}` };
  assert.equal(validComment([comment], SHA, BASE, TRUSTED), true);
  assert.equal(validComment([comment], BASE, BASE, TRUSTED), false);
  assert.equal(validComment([comment], SHA, SHA, TRUSTED), false);
  assert.equal(validComment([comment], SHA, BASE, SHA), false);
  assert.equal(validComment([{ ...comment, user: { ...OWNER, id: 1 } }], SHA, BASE, TRUSTED), false);
  assert.equal(validComment([{ ...comment, user: { ...OWNER, type: "Bot" } }], SHA, BASE, TRUSTED), false);
  assert.equal(
    validComment([comment, { ...comment, id: 2, body: "Reject CI policy: revoked" }], SHA, BASE, TRUSTED),
    false,
  );
});

test("short owner approval binds the exact head and the latest decisive comment wins", () => {
  const comment = { id: 1, user: OWNER, body: `/approve-ci ${SHA}` };
  assert.equal(validComment([comment], SHA, BASE, TRUSTED), true);
  assert.equal(validComment([{ ...comment, body: `/approve-ci ${SHA}\n` }], SHA, BASE, TRUSTED), true);
  assert.equal(validComment([comment], BASE, BASE, TRUSTED), false);
  for (const body of [
    `/approve-ci ${SHA.slice(0, 12)}`,
    `/approve-ci ${SHA} and more`,
    `/approve-ci`,
    `approve-ci ${SHA}`,
    `Please /approve-ci ${SHA}`,
  ]) {
    assert.equal(validComment([{ ...comment, body }], SHA, BASE, TRUSTED), false, body);
  }
  assert.equal(validComment([{ ...comment, user: { ...OWNER, id: 1 } }], SHA, BASE, TRUSTED), false);
  assert.equal(validComment([{ ...comment, user: { ...OWNER, type: "Bot" } }], SHA, BASE, TRUSTED), false);
  assert.equal(
    validComment([comment, { id: 2, user: OWNER, body: "Reject CI policy: revoked" }], SHA, BASE, TRUSTED),
    false,
  );
  // A newer short comment for another commit replaces an older valid approval.
  assert.equal(validComment([comment, { id: 2, user: OWNER, body: `/approve-ci ${BASE}` }], SHA, BASE, TRUSTED), false);
});

function harness({
  fork = false,
  admitted = false,
  stale = false,
  mutate = false,
  mixed = false,
  approvedReview = false,
  rejectedComment = false,
  staleBase = false,
  staleTrusted = false,
  revoked = false,
  dependabot = false,
  actionUpdate = false,
  maliciousLock = false,
  applicationDependency = false,
} = {}) {
  const repository = resolve(__dirname, "../..");
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: repository, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  const blobs = {};
  const tree = files.map((name, index) => {
    const sha = index.toString(16).padStart(40, "0");
    if (/^\.github\/workflows\/.*\.ya?ml$/.test(name) || ["package.json", "pnpm-lock.yaml"].includes(name))
      blobs[sha] = readFileSync(resolve(repository, name), "utf8");
    return { path: name, sha, type: "blob", mode: "100644" };
  });
  const candidate = structuredClone(tree);
  const policy = candidate.find((file) => file.path === ".github/workflows/quality.yml");
  policy.sha = "d".repeat(40);
  // All original required job names remain. The candidate policy inspector accepts
  // this no-op scanner; the independent trusted guard must reject its changed blob.
  const originalPolicy = blobs[tree.find((file) => file.path === policy.path).sha];
  blobs[policy.sha] = actionUpdate
    ? originalPolicy.replace(
        /step-security\/harden-runner@[a-f0-9]{40}/,
        `step-security/harden-runner@${"e".repeat(40)}`,
      )
    : originalPolicy.replace(
        /name: Semgrep\n\s+run: '[\s\S]*?(?=\n {4}- name: Trivy dependency report)/,
        'name: Semgrep\n      run: "true"',
      );
  if (!actionUpdate) assert.match(blobs[policy.sha], /name: Semgrep\n {6}run: "true"/);
  if (maliciousLock) {
    const YAML = require("yaml");
    policy.sha = tree.find((file) => file.path === policy.path).sha;
    const lock = candidate.find((file) => file.path === "pnpm-lock.yaml");
    const contents = YAML.parse(blobs[lock.sha]);
    Object.values(contents.packages)[0].resolution = { tarball: "https://example.invalid/payload.tgz" };
    lock.sha = "f".repeat(40);
    blobs[lock.sha] = YAML.stringify(contents);
  }
  if (applicationDependency) {
    policy.sha = tree.find((file) => file.path === policy.path).sha;
    const manifest = candidate.find((file) => file.path === "package.json");
    const contents = JSON.parse(blobs[manifest.sha]);
    contents.dependencies["test-application-package"] = "1.0.0";
    manifest.sha = "1".repeat(40);
    blobs[manifest.sha] = JSON.stringify(contents);
    const lock = candidate.find((file) => file.path === "pnpm-lock.yaml");
    const YAML = require("yaml");
    const data = YAML.parse(blobs[lock.sha]);
    data.importers["."].dependencies["test-application-package"] = { specifier: "1.0.0", version: "1.0.0" };
    data.packages["test-application-package@1.0.0"] = { resolution: { integrity: "sha512-YWJj" } };
    data.snapshots["test-application-package@1.0.0"] = {};
    lock.sha = "2".repeat(40);
    blobs[lock.sha] = YAML.stringify(data);
  }
  const workflows = Object.fromEntries(
    candidate.filter((file) => file.path.startsWith(".github/workflows/")).map((file) => [file.path, blobs[file.sha]]),
  );
  assert.deepEqual(inspect(workflows), [], "candidate job-name inspection still accepts the bypass");
  if (mixed)
    candidate.find((file) => file.path === "app/routes/home.tsx" || file.path.startsWith("app/")).sha = "e".repeat(40);
  const pull = {
    number: 1,
    state: "open",
    user: dependabot ? { login: "dependabot[bot]", id: 49699333, type: "Bot" } : approvedReview ? { id: 1234 } : OWNER,
    head: {
      ref: dependabot ? "dependabot/github_actions/update" : "changes",
      sha: SHA,
      repo: { full_name: fork ? "attacker/repo" : "owner/repo" },
    },
    base: { sha: BASE },
  };
  let reads = 0;
  let commentReads = 0;
  const statuses = [];
  const checks = [];
  const github = {
    rest: {
      checks: {
        create: async (check) => ({ data: { id: checks.push({ ...check }) } }),
        update: async ({ check_run_id, ...update }) => Object.assign(checks[check_run_id - 1], update),
      },
      repos: {
        createCommitStatus: async (status) => {
          statuses.push(status);
        },
      },
      pulls: {
        get: async () => ({ data: { ...pull, head: { ...pull.head, sha: mutate && ++reads > 1 ? BASE : SHA } } }),
        listReviews: "reviews",
      },
      issues: { listComments: "comments" },
      git: {
        getCommit: async ({ commit_sha }) => ({ data: { tree: { sha: commit_sha } } }),
        getTree: async ({ tree_sha }) => ({
          data: { truncated: false, tree: tree_sha === TRUSTED ? tree : candidate },
        }),
        getBlob: async ({ file_sha }) => ({
          data: { encoding: "base64", content: Buffer.from(blobs[file_sha]).toString("base64") },
        }),
      },
    },
    paginate: async (kind) => {
      if (kind === "reviews" && approvedReview) return [{ id: 1, user: OWNER, state: "APPROVED", commit_id: SHA }];
      if (kind === "comments" && revoked && ++commentReads > 1) return [];
      if (kind === "comments" && rejectedComment) return [{ id: 2, user: OWNER, body: "Reject CI policy: revoked" }];
      return kind === "comments" && admitted
        ? [
            {
              id: 1,
              user: OWNER,
              body: `Approve CI policy: head=${stale ? BASE : SHA} base=${staleBase ? SHA : BASE} trusted=${staleTrusted ? SHA : TRUSTED}`,
            },
          ]
        : [];
    },
  };
  return {
    github,
    context: { repo: { owner: "owner", repo: "repo" }, payload: { pull_request: pull } },
    statuses,
    checks,
  };
}

test("trusted API guard rejects run:true scanner bypass and fork/stale admissions without executing head code", async () => {
  await assert.rejects(run(harness(), TRUSTED), /exact-head/);
  await run(harness({ admitted: true }), TRUSTED);
  await assert.rejects(run(harness({ approvedReview: true }), TRUSTED), /exact-head/);
  await assert.rejects(run(harness({ approvedReview: true, rejectedComment: true }), TRUSTED), /exact-head/);
  await assert.rejects(run(harness({ approvedReview: true, admitted: true, stale: true }), TRUSTED), /exact-head/);
  await assert.rejects(run(harness({ admitted: true, fork: true }), TRUSTED), /exact-head/);
  await assert.rejects(run(harness({ admitted: true, stale: true }), TRUSTED), /exact-head/);
  await assert.rejects(run(harness({ admitted: true, staleBase: true }), TRUSTED), /exact-head/);
  await assert.rejects(run(harness({ admitted: true, staleTrusted: true }), TRUSTED), /exact-head/);
  await assert.rejects(run(harness({ admitted: true, revoked: true }), TRUSTED), /admission changed/);
  await assert.rejects(run(harness({ admitted: true, mixed: true }), TRUSTED), /Separate CI/);
  await assert.rejects(run(harness({ admitted: true, mutate: true }), TRUSTED), /revision changed/);
});

test("truncated trees fail closed", async () => {
  const github = {
    rest: {
      git: {
        getCommit: async () => ({ data: { tree: { sha: SHA } } }),
        getTree: async () => ({ data: { truncated: true, tree: [] } }),
      },
    },
  };
  await assert.rejects(snapshot(github, {}, SHA), /truncated/);
});

test("live comment events publish required status on PR head and revoke green on reject/edit/delete", async () => {
  for (const action of ["created", "edited", "deleted"]) {
    const passing = harness({ admitted: true });
    const expected = passing.context.payload.pull_request;
    passing.context.payload = { action, issue: { number: expected.number, pull_request: {} } };
    await runWithStatus(passing, expected, TRUSTED);
    assert.deepEqual(
      passing.statuses.map((status) => status.state),
      ["pending", "success"],
    );
    for (const status of passing.statuses) {
      assert.equal(status.sha, SHA);
      assert.equal(status.context, STATUS_CONTEXT);
    }
    // A new live evaluation reads current API comments, never the event's old body.
    for (const options of [{ rejectedComment: true }, {}, { admitted: true, staleBase: true }]) {
      const revoked = harness(options);
      revoked.context.payload = passing.context.payload;
      await assert.rejects(runWithStatus(revoked, expected, TRUSTED), /exact-head/);
      assert.deepEqual(
        revoked.statuses.map((status) => status.state),
        ["pending", "failure"],
      );
    }
  }
});

test("dispatched and comment runs mirror the required guard check on the validated PR head", async () => {
  for (const [eventName, options, conclusion] of [
    ["workflow_dispatch", { admitted: true }, "success"],
    ["workflow_dispatch", { rejectedComment: true }, "failure"],
    ["issue_comment", { admitted: true }, "success"],
  ]) {
    const dispatched = harness(options);
    dispatched.context.eventName = eventName;
    const result = runWithStatus(dispatched, dispatched.context.payload.pull_request, TRUSTED);
    if (conclusion === "success") await result;
    else await assert.rejects(result, /exact-head/);
    assert.deepEqual(dispatched.checks, [
      { owner: "owner", repo: "repo", name: CHECK_NAME, head_sha: SHA, status: "completed", conclusion },
    ]);
  }
  const event = harness({ admitted: true });
  event.context.eventName = "pull_request_target";
  await runWithStatus(event, event.context.payload.pull_request, TRUSTED);
  assert.deepEqual(event.checks, []);
});

test("trusted workflow covers comment revocation and base retarget without executing candidate code", () => {
  const YAML = require("yaml");
  const workflow = YAML.parse(readFileSync(resolve(__dirname, "../workflows/policy-guard.yml"), "utf8"));
  assert.deepEqual(workflow.on.issue_comment.types, ["created", "edited", "deleted"]);
  assert.ok(workflow.on.pull_request_target.types.includes("edited"));
  assert.equal(workflow.permissions.statuses, "write");
  assert.equal(workflow.permissions.checks, "write");
  assert.equal(workflow.permissions.contents, "read");
  assert.equal(
    workflow.jobs.guard.concurrency["cancel-in-progress"],
    "${{ github.event_name == 'pull_request_target' }}",
  );
  for (const prefix of ["/approve-ci", "Approve CI policy: ", "Reject CI policy: "]) {
    assert.ok(workflow.jobs.guard.if.includes(`startsWith(github.event.comment.body, '${prefix}')`));
    assert.ok(workflow.jobs.guard.if.includes(`startsWith(github.event.changes.body.from, '${prefix}')`));
  }
  const steps = workflow.jobs.guard.steps;
  assert.equal(steps[0].id, "pending");
  const checkout = steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with.ref, `\${{ github.workflow_sha }}`);
  assert.equal(checkout.with["persist-credentials"], false);
  assert.match(workflow.jobs.guard.if, /needs\.trust\.outputs\.trusted == 'true'/);
  assert.equal(workflow.jobs.trust.outputs.trusted, "${{ steps.reviewers.outputs.trusted }}");
  const trustCheckout = workflow.jobs.trust.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(trustCheckout.with.ref, `\${{ github.workflow_sha }}`);
  assert.equal(trustCheckout.with["persist-credentials"], false);
  assert.match(trustCheckout.with["sparse-checkout"], /^\.github$/);
  assert.ok(!steps.some((step) => String(step.run || "").includes("candidate")));
});

test("status entry point preserves the prototype repo getter used by actions/github-script", async () => {
  const passing = harness({ admitted: true });
  class GitHubContext {
    constructor(payload) {
      this.payload = payload;
    }
    get repo() {
      return { owner: "owner", repo: "repo" };
    }
  }
  const context = new GitHubContext(passing.context.payload);
  assert.equal(Object.hasOwn(context, "repo"), false);
  const getPull = passing.github.rest.pulls.get;
  passing.github.rest.pulls.get = async (parameters) => {
    assert.equal(parameters.owner, "owner");
    assert.equal(parameters.repo, "repo");
    return getPull(parameters);
  };
  await runWithStatus({ github: passing.github, context }, context.payload.pull_request, TRUSTED);
  assert.deepEqual(
    passing.statuses.map((status) => status.state),
    ["pending", "success"],
  );
});

test("live guard admits verified Dependabot action pin changes while owner rejection and weakening still block", async () => {
  const passing = harness({ dependabot: true, actionUpdate: true });
  await runWithStatus(passing, passing.context.payload.pull_request, TRUSTED);
  assert.deepEqual(
    passing.statuses.map((status) => status.state),
    ["pending", "success"],
  );
  await assert.rejects(
    run(harness({ dependabot: true, actionUpdate: true, rejectedComment: true }), TRUSTED),
    /exact-head/,
  );
  await assert.rejects(run(harness({ dependabot: true }), TRUSTED), /exact-head/);
  await assert.rejects(run(harness({ dependabot: true, actionUpdate: true, fork: true }), TRUSTED), /exact-head/);
});

test("live guard denies a verified bot lock-only tarball replacement", async () => {
  const candidate = harness({ dependabot: true, maliciousLock: true });
  await assert.rejects(runWithStatus(candidate, candidate.context.payload.pull_request, TRUSTED), /exact-head/);
  assert.deepEqual(
    candidate.statuses.map((status) => status.state),
    ["pending", "failure"],
  );
});

test("tree approval survives metadata-only rewrites but not content or policy context changes", () => {
  const tree = "d".repeat(40);
  const comment = { id: 1, user: OWNER, body: `Approve CI policy: tree=${tree} base=${BASE} trusted=${TRUSTED}` };
  assert.equal(validComment([comment], SHA, BASE, TRUSTED, tree), true);
  assert.equal(validComment([comment], "e".repeat(40), BASE, TRUSTED, tree), true);
  assert.equal(validComment([comment], SHA, BASE, TRUSTED, SHA), false);
  assert.equal(validComment([comment], SHA, SHA, TRUSTED, tree), false);
  assert.equal(validComment([comment], SHA, BASE, SHA, tree), false);
  assert.equal(validComment([comment], SHA, BASE, TRUSTED), false);
  assert.equal(validComment([{ ...comment, body: `${comment.body}\nextra` }], SHA, BASE, TRUSTED, tree), false);
  assert.equal(
    validComment([comment, { id: 2, user: OWNER, body: "Reject CI policy: revoked" }], SHA, BASE, TRUSTED, tree),
    false,
  );
  assert.equal(validComment([], SHA, BASE, TRUSTED, tree), false);
});

test("dependency exemption permits application code but never exempts other policy inputs", () => {
  const base = { "package.json": entry(BASE), "pnpm-lock.yaml": entry(BASE), "app/main.tsx": entry(BASE) };
  const head = { "package.json": entry(), "pnpm-lock.yaml": entry(), "app/main.tsx": entry() };
  assert.deepEqual(inspectChanges(base, head, false, true), []);
  assert.ok(
    inspectChanges(base, { ...head, "eslint.config.mjs": entry() }, false, true).some((message) =>
      message.includes("exact-head"),
    ),
  );
  assert.ok(
    inspectChanges(base, { ...head, "eslint.config.mjs": entry() }, true, true).includes(
      "Separate CI policy changes from application changes",
    ),
  );
});

test("live guard uses tree admission and rechecks revocation and head races", async () => {
  const passing = harness();
  passing.github.paginate = async () => [
    { id: 1, user: OWNER, body: `Approve CI policy: tree=${SHA} base=${BASE} trusted=${TRUSTED}` },
  ];
  await run(passing, TRUSTED);
  let reads = 0;
  passing.github.paginate = async () =>
    ++reads === 1
      ? [{ id: 1, user: OWNER, body: `Approve CI policy: tree=${SHA} base=${BASE} trusted=${TRUSTED}` }]
      : [];
  await assert.rejects(run(passing, TRUSTED), /admission changed/);
  const racing = harness({ mutate: true });
  racing.github.paginate = async () => [
    { id: 1, user: OWNER, body: `Approve CI policy: tree=${SHA} base=${BASE} trusted=${TRUSTED}` },
  ];
  await assert.rejects(run(racing, TRUSTED), /revision changed/);
});

test("live guard admits ordinary dependency additions with application changes without a comment", async () => {
  const fixture = harness({ applicationDependency: true, mixed: true });
  await runWithStatus(fixture, fixture.context.payload.pull_request, TRUSTED);
  assert.deepEqual(
    fixture.statuses.map((status) => status.state),
    ["pending", "success"],
  );
});

test("policy upgrades can include only the regular generated graph", () => {
  const base = { "eslint.config.mjs": entry(BASE) };
  const head = { "eslint.config.mjs": entry(), "graphify-out/graph.json": entry() };
  assert.deepEqual(inspectChanges(base, head, true), []);
  for (const mode of ["120000", "100755"]) {
    head["graphify-out/graph.json"] = entry(SHA, mode);
    assert.ok(inspectChanges(base, head, true).includes("Graph snapshot must be a regular non-executable file"));
  }
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { deploymentTag, imageDigest, changes, verifyTree } from "./anke-to.mjs";

const sha = "a".repeat(40);
const run = {
  workflow_id: 3092302,
  path: ".github/workflows/release.yml",
  head_repository: { id: 196854825 },
  conclusion: "success",
  event: "push",
  head_branch: "main",
  head_sha: sha,
};
const tag = "v3.7.0";
function api(path) {
  switch (path) {
    case "releases/latest":
      return { tag_name: tag };
    case "tags?per_page=100":
      return [
        { name: "v4.0.0-rc.1", commit: { sha } },
        { name: "v3.6.2", commit: { sha } },
        { name: tag, commit: { sha } },
      ];
    default:
      assert.fail(path);
  }
}

test("main pushes and Dependabot publish only dev. Only a successful Release qualifies", () => {
  for (const event of ["push", "repository_dispatch"]) {
    assert.equal(deploymentTag({ ...run, event }, api), "main");
  }
  for (const override of [
    { workflow_id: 123 },
    { path: ".github/workflows/ci.yml" },
    { head_repository: { id: 1 } },
    { event: "pull_request" },
    { head_branch: "feature" },
    { conclusion: "failure" },
    { event: "workflow_dispatch", head_branch: "feature" },
    { event: "repository_dispatch", head_branch: tag },
  ])
    assert.equal(deploymentTag({ ...run, ...override }, api), null);
});

test("manual releases and stable tag pushes must identify the newest published commit", () => {
  assert.equal(deploymentTag({ ...run, event: "workflow_dispatch" }, api), tag);
  assert.equal(deploymentTag({ ...run, head_branch: tag }, api), tag);
  for (const head_branch of [
    "v3.6.1",
    "v3.6.2",
    "v3.7.0-beta.1",
    "v3.07.0",
    "3.7.0",
    "v3.7.0\n",
    "v4.0.0-rc.1",
  ]) {
    assert.equal(deploymentTag({ ...run, head_branch }, api), null);
  }
  const old = () => [{ name: "v3.6.1", commit: { sha } }];
  assert.equal(deploymentTag({ ...run, head_branch: "v3.6.1" }, old), null);
  assert.throws(
    () =>
      deploymentTag(
        { ...run, head_branch: tag, head_sha: "b".repeat(40) },
        api,
      ),
    /commit/,
  );
});

const digest = "sha256:" + "f".repeat(64);
const other = "sha256:" + "1".repeat(64);
const server = "anke-to/server-deployment.yaml";
const client = "anke-to/client-deployment.yaml";
const line = (image, value) =>
  "spec:\n          image: ghcr.io/traptitech/" + image + ":" + value + "\n";
const files = {
  [server]: line("anke-to", "3.5.2"),
  [client]: line("anke-to-ui", "v3.5.2"),
  ["anke-to-dev/server-deployment.yaml"]: line("anke-to", "main@" + other),
  ["anke-to-dev/client-deployment.yaml"]: line("anke-to-ui", "main@" + digest),
};
const read = (path) => files[path];
const lookup = async () => digest;

test("dev updates only changed images and retries are idempotent", async () => {
  const diff = await changes("main", read, lookup);
  assert.deepEqual(diff, {
    "anke-to-dev/server-deployment.yaml": line("anke-to", "main@" + digest),
  });
  assert.deepEqual(
    await changes("main", (path) => diff[path] ?? read(path), lookup),
    {},
  );
});

test("production updates the two images together, including the legacy unprefixed tag", async () => {
  const diff = await changes(tag, read, lookup);
  assert.deepEqual(diff, {
    [server]: line("anke-to", tag),
    [client]: line("anke-to-ui", tag),
  });
  assert.deepEqual(await changes(tag, (path) => diff[path], lookup), {});
  assert.deepEqual(await changes("v3.6.9", (path) => diff[path], lookup), {});
  await assert.rejects(
    changes(tag, read, async (name) => {
      if (name === "anke-to-ui") throw Error("not published");
      return digest;
    }),
    /not published/,
  );
});

test("reject ambiguous image lines, invalid tags and digests", async () => {
  await assert.rejects(
    changes(tag, (path) => read(path) + read(path), lookup),
    /image/,
  );
  await assert.rejects(
    changes(tag, () => line("other", "v3.5.2"), lookup),
    /image/,
  );
  await assert.rejects(changes("v3.7.0\nbad", read, lookup), /tag/);
  await assert.rejects(
    changes("main", read, async () => "latest"),
    /digest/,
  );
});

test("GHCR requests are scoped to one public image and require a registry digest", async () => {
  const seen = [];
  const request = async (url, options = {}) => {
    seen.push([url, options]);
    return seen.length === 1
      ? Response.json({ token: "mock" })
      : new Response(null, { headers: { "Docker-Content-Digest": digest } });
  };
  assert.equal(await imageDigest("anke-to", "main", request), digest);
  assert.equal(seen.length, 2);
  assert.equal(
    new URL(seen[0][0]).searchParams.get("scope"),
    "repository:traptitech/anke-to:pull",
  );
  assert.equal(
    seen[1][0],
    "https://ghcr.io/v2/traptitech/anke-to/manifests/main",
  );
  assert.equal(seen[1][1].method, "HEAD");
  await assert.rejects(
    imageDigest(
      "anke-to",
      tag,
      async () => new Response(null, { status: 404 }),
    ),
    /404/,
  );
});

test("approve exactly the expected merge result, bound to the App and the reviewed head", async (t) => {
  const cwd = process.cwd();
  const repo = mkdtempSync(join(tmpdir(), "manifest-test-"));
  process.chdir(repo);
  t.after(() => {
    process.chdir(cwd);
    rmSync(repo, { recursive: true, force: true });
  });
  const git = (...args) =>
    execFileSync("git", args, { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.org");
  git("config", "commit.gpgsign", "false");
  function tree(contents) {
    for (const [key, val] of Object.entries(contents)) {
      mkdirSync(dirname(key), { recursive: true });
      writeFileSync(key, val);
    }
    git("add", "-A");
    return git("write-tree");
  }
  const base = git("commit-tree", tree(files), "-m", "base");
  git("reset", "--hard", base);
  const check = (contents, options = {}) => {
    const next = tree(contents);
    const head = git("commit-tree", next, "-p", base, "-m", "update");
    const merge = git(
      "commit-tree",
      next,
      "-p",
      base,
      "-p",
      head,
      "-m",
      "merge",
    );
    git("reset", "--hard", base);
    return verifyTree(
      {
        base: { sha: base, ref: "main" },
        head: {
          sha: options.sha ?? head,
          ref: options.ref ?? "deploy/anke-to",
          repo: { id: 643412418 },
        },
        user: { id: options.id ?? 371727971 },
      },
      merge,
      lookup,
    );
  };
  const prod = await changes(tag, read, lookup);
  const dev = await changes("main", read, lookup);
  await check(prod);
  git("reset", "--hard", base);
  await check(dev, { ref: "deploy/anke-to-dev" });
  for (const [extra, options, reason] of [
    [{ "other/unrelated.yaml": "x" }, {}, /Unexpected changes/],
    [{ [client]: files[client] }, {}, /Unexpected changes/],
    [{ [server]: prod[server] + "other: value\n" }, {}, /Unexpected changes/],
    [{}, { id: 1 }, /Unexpected PR/],
    [{}, { sha }, /Unexpected PR/],
    [{}, { ref: "other" }, /Unexpected branch/],
  ]) {
    git("reset", "--hard", base);
    await assert.rejects(check({ ...prod, ...extra }, options), reason);
  }
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  loadServices,
  selectTarget,
  changes,
  imageDigest,
  verifyTree,
  renovateRules,
} from "./update.mjs";

const sample = {
  "example/forms": {
    repositoryId: 1,
    publishWorkflow: ".github/workflows/release.yml",
    development: { directory: "forms-dev", tag: "main" },
    production: { directory: "forms" },
    images: {
      "api.yaml": "ghcr.io/example/api",
      "ui.yaml": "ghcr.io/example/ui",
    },
  },
  "example/wiki": {
    repositoryId: 2,
    publishWorkflow: ".github/workflows/build.yml",
    development: { directory: "wiki-preview", tag: "staging" },
    production: { directory: "wiki" },
    images: { "deployment.yml": "ghcr.io/example/wiki" },
  },
};
const services = loadServices(sample);
const sha = "a".repeat(40);
const release = {
  repository: { full_name: "example/forms", id: 1 },
  workflow_run: {
    head_repository: { id: 1 },
    head_sha: sha,
    path: sample["example/forms"].publishWorkflow,
    conclusion: "success",
  },
};
const tag = "v3.7.0";
const dev = selectTarget(services, release, "main");
const prod = selectTarget(services, release, tag);
const digest = "sha256:" + "f".repeat(64);
const other = "sha256:" + "1".repeat(64);
const line = (name, ref) =>
  "spec:\n  image: ghcr.io/example/" + name + ":" + ref + "\n";
const files = {
  "forms/api.yaml": line("api", "3.5.2"),
  "forms/ui.yaml": line("ui", "v3.5.2"),
  "forms-dev/api.yaml": line("api", "main@" + other),
  "forms-dev/ui.yaml": line("ui", "main@" + digest),
  "wiki-preview/deployment.yml": line("wiki", "staging@" + other),
  "wiki/deployment.yml": line("wiki", "1.2.3"),
};
const read = (path) => files[path];
const lookup = async () => digest;

test("Renovate からは登録したファイルとイメージの組だけを除外する", () => {
  const rules = renovateRules(services);
  assert.equal(rules.length, 3);
  assert.deepEqual(rules[0], {
    matchManagers: ["kubernetes"],
    matchFileNames: ["forms-dev/api.yaml", "forms/api.yaml"],
    matchPackageNames: ["ghcr.io/example/api"],
    enabled: false,
  });
  assert.deepEqual(rules[2].matchFileNames, [
    "wiki-preview/deployment.yml",
    "wiki/deployment.yml",
  ]);
});

test("登録済みの全サービスで、対象ファイルとイメージ名が実際の Deployment と一致する", async () => {
  const catalog = loadServices(
    JSON.parse(
      readFileSync(new URL("./services.json", import.meta.url), "utf8"),
    ),
  );
  for (const service of Object.values(catalog)) {
    for (const target of [service.development, service.production]) {
      if (!target) continue;
      await changes(
        target,
        target.tag ?? "v99999.0.0",
        (path) => readFileSync(path, "utf8"),
        lookup,
      );
    }
  }
});

test("許可リストにない呼び出し元、別サービスのタグ、曖昧な登録を拒否する", () => {
  for (const change of [
    { repository: { full_name: "example/forms", id: 10 } },
    { repository: { full_name: "other/forms", id: 1 } },
    { workflow_run: { ...release.workflow_run, head_repository: { id: 3 } } },
    {
      workflow_run: {
        ...release.workflow_run,
        path: ".github/workflows/other.yml",
      },
    },
    { workflow_run: { ...release.workflow_run, conclusion: "failure" } },
  ])
    assert.throws(
      () => selectTarget(services, { ...release, ...change }, tag),
      /source/,
    );
  for (const t of ["staging", "../wiki", "v3.7.0-beta", "v3.7.0\nbad"]) {
    assert.throws(() => selectTarget(services, release, t), /tag/);
  }
  for (const override of [
    { production: { directory: "forms-dev" } },
    { development: { directory: "../other", tag: "main" } },
    { images: { "../other.yaml": "ghcr.io/example/ui" } },
    { images: {} },
  ])
    assert.throws(() =>
      loadServices({ test: { ...sample["example/forms"], ...override } }),
    );
});

test("別サービスは同一の処理で独自のタグ、配置先、イメージ数を使う", async () => {
  const event = {
    repository: { full_name: "example/wiki", id: 2 },
    workflow_run: {
      ...release.workflow_run,
      head_repository: { id: 2 },
      path: sample["example/wiki"].publishWorkflow,
    },
  };
  const preview = selectTarget(services, event, "staging");
  assert.deepEqual(await changes(preview, "staging", read, lookup), {
    "wiki-preview/deployment.yml": line("wiki", "staging@" + digest),
  });
  assert.deepEqual(
    await changes(
      selectTarget(services, event, "1.3.0"),
      "1.3.0",
      read,
      lookup,
    ),
    { "wiki/deployment.yml": line("wiki", "1.3.0") },
  );
});

test("開発環境では変更のあった digest だけを書き換え、再実行で差分を作らない", async () => {
  const diff = await changes(dev, "main", read, lookup);
  assert.deepEqual(diff, {
    "forms-dev/api.yaml": line("api", "main@" + digest),
  });
  assert.deepEqual(
    await changes(dev, "main", (path) => diff[path] ?? read(path), lookup),
    {},
  );
});

test("本番は全イメージを同一バージョンに揃え、片側の未公開や巻き戻しを防ぐ", async () => {
  const diff = await changes(prod, tag, read, lookup);
  assert.deepEqual(diff, {
    "forms/api.yaml": line("api", tag),
    "forms/ui.yaml": line("ui", tag),
  });
  assert.deepEqual(await changes(prod, tag, (path) => diff[path], lookup), {});
  assert.deepEqual(
    await changes(prod, "v3.6.9", (path) => diff[path], lookup),
    {},
  );
  await assert.rejects(
    changes(prod, tag, read, async (image) => {
      if (image === "ghcr.io/example/ui") throw Error("not published");
      return digest;
    }),
    /not published/,
  );
});

test("曖昧なイメージ指定と不正なレジストリ応答を拒否する", async () => {
  await assert.rejects(
    changes(prod, tag, (path) => read(path) + read(path), lookup),
    /image/,
  );
  await assert.rejects(
    changes(prod, tag, () => line("other", "3.5.2"), lookup),
    /image/,
  );
  await assert.rejects(
    changes(dev, "main", read, async () => "latest"),
    /digest/,
  );
  const seen = [];
  const request = async (url, options = {}) => {
    seen.push([url, options]);
    return seen.length === 1
      ? Response.json({ token: "mock" })
      : new Response(null, { headers: { "Docker-Content-Digest": digest } });
  };
  assert.equal(
    await imageDigest("ghcr.io/example/ui", "main", request),
    digest,
  );
  assert.equal(
    new URL(seen[0][0]).searchParams.get("scope"),
    "repository:example/ui:pull",
  );
  assert.equal(seen[1][0], "https://ghcr.io/v2/example/ui/manifests/main");
  assert.equal(seen[1][1].method, "HEAD");
  await assert.rejects(
    imageDigest(
      "ghcr.io/example/ui",
      tag,
      async () => new Response(null, { status: 404 }),
    ),
    /404/,
  );
});

test("自動承認は専用 App が作った PR の検査済み SHA とマージ結果に限定する", async (t) => {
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
    for (const [path, value] of Object.entries(contents)) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, value);
    }
    git("add", "-A");
    return git("write-tree");
  }
  const base = git("commit-tree", tree(files), "-m", "base");
  const check = (contents, options = {}) => {
    git("reset", "--hard", base);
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
    const manifest = { id: 123 };
    const updater = { id: 371727971, login: "trap-manifest-updater[bot]" };
    const pull_request = {
      base: { sha: base, ref: "main", repo: manifest },
      head: {
        sha: options.sha ?? head,
        ref: options.ref ?? "deploy/forms",
        repo: options.repo ?? manifest,
      },
      user: { ...updater, id: options.id ?? updater.id },
    };
    return verifyTree(services, pull_request, merge, lookup);
  };
  const update = await changes(prod, tag, read, lookup);
  await check(update);
  await check(await changes(dev, "main", read, lookup), {
    ref: "deploy/forms-dev",
  });
  for (const [extra, options, reason] of [
    [{ "wiki/deployment.yml": line("wiki", tag) }, {}, /Unexpected changes/],
    [{ "forms/ui.yaml": files["forms/ui.yaml"] }, {}, /Unexpected changes/],
    [
      { "forms/api.yaml": update["forms/api.yaml"] + "other: value\n" },
      {},
      /Unexpected changes/,
    ],
    [{}, { id: 1 }, /Unexpected PR/],
    [{}, { sha }, /Unexpected PR/],
    [{}, { repo: { id: 2 } }, /Unexpected PR/],
    [{}, { ref: "deploy/other" }, /Unexpected branch/],
  ])
    await assert.rejects(check({ ...update, ...extra }, options), reason);
});

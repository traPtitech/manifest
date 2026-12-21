import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  loadServices,
  selectTarget,
  changes,
  imageDigest,
  planUpdate,
  publish,
  createCommit,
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
    id: 1234,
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

const snapshot = (head, overrides = {}) => ({
  head,
  read(path) {
    if (path === ".github/image-updates/services.json")
      return JSON.stringify(sample);
    return overrides[path] ?? read(path);
  },
});
const api = { lookup, tagCommit: () => sha };
const base = "b".repeat(40);
const newer = "c".repeat(40);

test("登録したファイルの image 行だけを、1回の main 更新にまとめる", async () => {
  const comment = "# " + files["forms/api.yaml"].split("\n")[1] + "\n";
  const before = comment + files["forms/api.yaml"] + "replicas: 3\n";
  const input = await planUpdate(
    snapshot(base, { "forms/api.yaml": before }),
    release,
    tag,
    api,
  );
  assert.deepEqual(input.branch, {
    repositoryNameWithOwner: "traPtitech/manifest",
    branchName: "main",
  });
  assert.equal(input.expectedHeadOid, base);
  assert.match(input.message.body, /example\/forms\/actions\/runs\/1234/);
  assert.deepEqual(Object.keys(input.fileChanges), ["additions"]);
  const decoded = Object.fromEntries(
    input.fileChanges.additions.map(({ path, contents }) => [
      path,
      Buffer.from(contents, "base64").toString(),
    ]),
  );
  assert.deepEqual(decoded, {
    "forms/api.yaml": comment + line("api", tag) + "replicas: 3\n",
    "forms/ui.yaml": line("ui", tag),
  });
  const update = await planUpdate(snapshot(base), release, "main", { lookup });
  assert.deepEqual(
    update.fileChanges.additions.map((f) => f.path),
    ["forms-dev/api.yaml"],
  );
});

test("公開コミットが異なるタグを拒否し、差分がないときは書き込まない", async () => {
  await assert.rejects(
    planUpdate(snapshot(base), release, tag, {
      ...api,
      tagCommit: () => newer,
    }),
    /commit/,
  );
  const current = snapshot(base, {
    "forms-dev/api.yaml": line("api", "main@" + digest),
  });
  await publish(
    () => planUpdate(current, release, "main", api),
    () => assert.fail("unexpected commit"),
  );
});

test("main が進んだら最新の内容を読み直し、別の変更を残す", async () => {
  const states = [
    snapshot(base),
    snapshot(newer, {
      "forms/api.yaml": files["forms/api.yaml"] + "replicas: 5\n",
    }),
  ];
  const heads = [];
  const result = await publish(
    () => planUpdate(states.shift(), release, tag, api),
    async (input) => {
      heads.push(input.expectedHeadOid);
      if (heads.length === 1) throw Error("stale head");
      const apiFile = input.fileChanges.additions.find(
        (f) => f.path === "forms/api.yaml",
      );
      assert.match(
        Buffer.from(apiFile.contents, "base64").toString(),
        /replicas: 5/,
      );
      return "committed";
    },
  );
  assert.deepEqual(heads, [base, newer]);
  assert.equal(result, "committed");
});

test("競合相手の新しいリリースを戻さず、同じベースでエラーを繰り返さない", async () => {
  const states = [
    snapshot(base),
    snapshot(newer, {
      "forms/api.yaml": line("api", "v4.0.0"),
      "forms/ui.yaml": line("ui", "v4.0.0"),
    }),
  ];
  let calls = 0;
  const failed = async () => {
    calls++;
    throw Error("rejected");
  };
  await publish(() => planUpdate(states.shift(), release, tag, api), failed);
  assert.equal(calls, 1);
  await assert.rejects(
    publish(() => planUpdate(snapshot(base), release, tag, api), failed),
    /rejected/,
  );
  assert.equal(calls, 2);
  let version = 0;
  await assert.rejects(
    publish(
      () =>
        planUpdate(snapshot(String(++version).repeat(40)), release, tag, api),
      failed,
    ),
    /rejected/,
  );
  assert.equal(calls, 5);
});

test("GraphQL で親 SHA を指定し、HTTP 200 でもエラーを見逃さない", async () => {
  const input = await planUpdate(snapshot(base), release, tag, api);
  const committed = "https://github.com/traPtitech/manifest/commit/" + newer;
  const request = async (url, options) => {
    assert.equal(url, "https://api.github.com/graphql");
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, "Bearer test-token");
    const { query, variables } = JSON.parse(options.body);
    assert.match(query, /createCommitOnBranch/);
    assert.deepEqual(variables, { input });
    return Response.json({
      data: { createCommitOnBranch: { commit: { url: committed } } },
    });
  };
  assert.equal(await createCommit(input, "test-token", request), committed);
  for (const response of [
    Response.json({ errors: [{ message: "rejected" }] }),
    new Response(null, { status: 403 }),
    Response.json({ data: {} }),
  ]) {
    await assert.rejects(
      createCommit(input, "test-token", async () => response),
    );
  }
});

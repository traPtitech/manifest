import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = execFileSync(
  "yq",
  [
    "-r",
    '.templates[] | select(.name == "deploy-images").command',
    "sakura-dev-ops-bot/config/config.yaml",
  ],
  { encoding: "utf8" },
);
const digest = "a".repeat(64);

function runDeploy(args, files) {
  const root = mkdtempSync(join(tmpdir(), "deploy-test-"));
  const bin = join(root, "bin");
  const fixture = join(root, "fixture");
  mkdirSync(bin);
  mkdirSync(fixture);
  for (const [path, contents] of Object.entries(files)) {
    writeFileSync(join(fixture, path), contents);
  }
  const mocks = {
    apk: "exit 0",
    crane: `case "$1" in
      auth) cat >/dev/null ;;
      ls) printf '%s\\n' 1.2.2 1.2.3 ;;
      digest) case "$2" in *missing*) exit 1;; esac; echo sha256:${digest} ;;
    esac`,
    git: `case "$1" in
      clone) mkdir -p "$7"; cp -R "$TEST_FIXTURE"/. "$7" ;;
      config|add|commit) exit 0 ;;
      diff) exit 1 ;;
      push) cp -R . "$TEST_OUTPUT"; touch "$TEST_PUSHED" ;;
    esac`,
  };
  for (const [name, body] of Object.entries(mocks)) {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  }
  const output = join(root, "output");
  const pushed = join(root, "pushed");
  const result = spawnSync("sh", ["-s", "--", ...args], {
    input: script,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_PAT: "test",
      TEST_FIXTURE: fixture,
      TEST_OUTPUT: output,
      TEST_PUSHED: pushed,
    },
  });
  return { root, output, pushed, result };
}

test("latest の digest を更新してタグを維持する", () => {
  const run = runDeploy(["latest", "app.yaml=ghcr.io/traptitech/example"], {
    "app.yaml": `image: ghcr.io/traptitech/example:latest@sha256:${"b".repeat(64)}\n`,
  });
  try {
    assert.equal(run.result.status, 0, run.result.stderr);
    assert.equal(
      readFileSync(join(run.output, "app.yaml"), "utf8"),
      `image: ghcr.io/traptitech/example:latest@sha256:${digest}\n`,
    );
    assert.ok(existsSync(run.pushed));
  } finally {
    rmSync(run.root, { recursive: true, force: true });
  }
});

test("複数イメージの一つが取得できなければ push しない", () => {
  const run = runDeploy(
    [
      "stable",
      "app.yaml=ghcr.io/traptitech/example,missing.yaml=ghcr.io/traptitech/missing",
      "1.2.3",
    ],
    {
      "app.yaml": "image: ghcr.io/traptitech/example:1.2.2\n",
    },
  );
  try {
    assert.notEqual(run.result.status, 0);
    assert.ok(!existsSync(run.pushed));
  } finally {
    rmSync(run.root, { recursive: true, force: true });
  }
});

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const stable = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const digest = /^sha256:[0-9a-f]{64}$/;
// 自動反映の導入前に存在したリリースは再実行しても反映しない。
const previousRelease = "v3.6.1";

function newer(a, b) {
  const left = a.slice(1).split(".").map(BigInt);
  const right = b.slice(1).split(".").map(BigInt);
  const i = left.findIndex((n, i) => n !== right[i]);
  return i !== -1 && left[i] > right[i];
}

export function deploymentTag(run, api) {
  if (
    run.workflow_id !== 3092302 ||
    run.path !== ".github/workflows/release.yml" ||
    run.head_repository?.id !== 196854825 ||
    run.conclusion !== "success"
  )
    return null;

  let tag = run.head_branch;
  if (tag === "main") {
    if (["push", "repository_dispatch"].includes(run.event)) return "main";
    if (run.event !== "workflow_dispatch") return null;
    tag = api("releases/latest").tag_name;
  } else if (run.event !== "push") return null;

  if (!stable.test(tag) || !newer(tag, previousRelease)) return null;
  // タグの直接 push では GitHub Release がない。両経路とも同じタグとコミットを照合する。
  const tags = api("tags?per_page=100");
  if (tags.some(({ name }) => stable.test(name) && newer(name, tag)))
    return null;
  if (tags.find(({ name }) => name === tag)?.commit.sha !== run.head_sha)
    throw Error("Release tag does not match the published commit");
  return tag;
}

export async function imageDigest(image, tag, request = fetch) {
  const repo = "traptitech/" + image;
  const auth = await request(
    "https://ghcr.io/token?service=ghcr.io&scope=repository:" + repo + ":pull",
  );
  if (!auth.ok) throw Error("GHCR auth: " + auth.status);
  const { token } = await auth.json();
  const manifest = await request(
    "https://ghcr.io/v2/" + repo + "/manifests/" + tag,
    {
      method: "HEAD",
      headers: {
        Authorization: "Bearer " + token,
        Accept:
          "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
      },
    },
  );
  if (!manifest.ok) throw Error(image + ":" + tag + ": " + manifest.status);
  return manifest.headers.get("docker-content-digest");
}

function imageLine(yaml, image) {
  const prefix = "image: ghcr.io/traptitech/" + image + ":";
  const lines = yaml
    .split("\n")
    .filter((line) => line.trimStart().startsWith(prefix));
  if (lines.length !== 1) throw Error("Expected one image for " + image);
  const line = lines[0];
  const value = line.trimStart().slice(prefix.length);
  return {
    value,
    replace: (next) => yaml.replace(line, line.slice(0, -value.length) + next),
  };
}

export async function changes(tag, read, lookup = imageDigest) {
  const dev = tag === "main";
  if (!dev && !stable.test(tag)) throw Error("Invalid tag");
  const dir = dev ? "anke-to-dev/" : "anke-to/";
  const files = Object.entries({ server: "anke-to", client: "anke-to-ui" }).map(
    ([component, image]) => {
      const path = dir + component + "-deployment.yaml";
      const { value, replace } = imageLine(read(path), image);
      // 旧サーバーイメージのタグには v が付いていない。
      const current = dev || value.startsWith("v") ? value : "v" + value;
      if (
        dev
          ? !/^main@sha256:[a-f0-9]{64}$/.test(current)
          : !stable.test(current)
      )
        throw Error("Unexpected image: " + value);
      return { path, image, current, replace };
    },
  );

  if (
    !dev &&
    (!newer(tag, previousRelease) || files.some((f) => !newer(tag, f.current)))
  )
    return {};
  const updates = {};
  await Promise.all(
    files.map(async ({ path, image, current, replace }) => {
      const hash = await lookup(image, tag);
      if (!digest.test(hash)) throw Error("Invalid digest for " + image);
      const next = dev ? "main@" + hash : tag;
      if (next !== current) updates[path] = replace(next);
    }),
  );
  return updates;
}

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8" }).trimEnd();
const read = (path) => readFileSync(path, "utf8");

function write(updates) {
  for (const [path, content] of Object.entries(updates))
    writeFileSync(path, content);
}

// PR のコードは実行しない。base に許可した変更だけを適用し、マージ結果のツリー全体と照合する。
export async function verifyTree(pr, merge, lookup = imageDigest) {
  if (
    pr.user.id !== 371727971 ||
    pr.head.repo.id !== 643412418 ||
    pr.base.ref !== "main" ||
    git("rev-parse", "HEAD") !== pr.base.sha ||
    git("rev-parse", merge + "^1") !== pr.base.sha ||
    git("rev-parse", merge + "^2") !== pr.head.sha
  )
    throw Error("Unexpected PR or merge parents");
  let tag;
  if (pr.head.ref === "deploy/anke-to-dev") tag = "main";
  else if (pr.head.ref === "deploy/anke-to") {
    tag = imageLine(
      git("show", merge + ":anke-to/server-deployment.yaml"),
      "anke-to",
    ).value;
    if (!stable.test(tag)) throw Error("Expected a stable tag");
  } else throw Error("Unexpected branch");

  const updates = await changes(tag, read, lookup);
  if (!Object.keys(updates).length) throw Error("No eligible image update");
  write(updates);
  git("add", "--", ...Object.keys(updates));
  if (git("write-tree") !== git("rev-parse", merge + "^{tree}"))
    throw Error("Unexpected changes in PR");
}

async function main() {
  const event = JSON.parse(read(process.env.GITHUB_EVENT_PATH));
  if (process.argv[2] === "review") {
    await verifyTree(event.pull_request, process.env.GITHUB_SHA);
    return;
  }

  const tag = deploymentTag(event.workflow_run, (path) =>
    JSON.parse(
      execFileSync("gh", ["api", "repos/traPtitech/anke-to/" + path], {
        encoding: "utf8",
      }),
    ),
  );
  if (!tag) return console.log("No eligible release");
  const updates = await changes(tag, read);
  if (!Object.keys(updates).length)
    return console.log("Images already current:", tag);
  write(updates);
  const dir = tag === "main" ? "anke-to-dev" : "anke-to";
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    "directory=" + dir + "\ntag=" + tag + "\n",
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

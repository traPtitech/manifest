import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const updaterBotId = 371727971; // GitHub App のユーザー trap-manifest-updater[bot]
const stable = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const read = (path) => readFileSync(path, "utf8");
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8" }).trimEnd();

// 更新と承認で同じ登録表を使う。ディレクトリは更新 PR のブランチ名にも使う。
export function loadServices(services) {
  const directories = new Set();
  const registered = {};
  for (const [name, service] of Object.entries(services)) {
    const { repositoryId, publishWorkflow, images, development, production } =
      service;
    if (
      !Number.isSafeInteger(repositoryId) ||
      !publishWorkflow ||
      !Object.keys(images).length ||
      !(development || production)
    )
      throw Error("Incomplete service: " + name);
    for (const [file, image] of Object.entries(images)) {
      if (
        !/^[\w-][\w.-]*\.ya?ml$/.test(file) ||
        !/^ghcr\.io\/[a-z0-9_-]+\/[\w.-]+$/.test(image)
      )
        throw Error("Invalid deployment or image: " + file);
    }
    if (
      development &&
      (!/^[\w][\w.-]*$/.test(development.tag ?? "") ||
        stable.test(development.tag))
    )
      throw Error("Invalid development tag: " + name);
    if (production?.tag) throw Error("Production uses a release tag: " + name);
    for (const target of [development, production].filter(Boolean)) {
      if (
        !/^[\w-]+$/.test(target.directory ?? "") ||
        directories.has(target.directory)
      )
        throw Error("Invalid or duplicate directory: " + target.directory);
      directories.add(target.directory);
    }
    registered[name] = {
      repositoryId,
      publishWorkflow,
      development: development && { ...development, images },
      production: production && { ...production, images },
    };
  }
  return registered;
}

export function selectTarget(services, event, tag) {
  const { repository, workflow_run: run } = event;
  const service = services[repository.full_name];
  if (
    !service ||
    service.repositoryId !== repository.id ||
    run.head_repository?.id !== repository.id ||
    run.path !== service.publishWorkflow ||
    run.conclusion !== "success"
  )
    throw Error("Unexpected source");
  const target =
    service.development?.tag === tag
      ? service.development
      : stable.test(tag) && service.production;
  if (!target) throw Error("Invalid image tag");
  return target;
}

export function renovateRules(services) {
  return Object.values(services).flatMap(({ development, production }) => {
    const targets = [development, production].filter(Boolean);
    return Object.entries(targets[0].images).map(([file, image]) => ({
      matchManagers: ["kubernetes"],
      matchFileNames: targets.map((target) => target.directory + "/" + file),
      matchPackageNames: [image],
      enabled: false,
    }));
  });
}

export async function imageDigest(image, tag, request = fetch) {
  const repo = image.slice("ghcr.io/".length);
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
  const prefix = "image: " + image + ":";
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

export async function changes(target, tag, readFile, lookup = imageDigest) {
  const dev = Boolean(target.tag);
  if (dev ? tag !== target.tag : !stable.test(tag)) throw Error("Invalid tag");
  const files = Object.entries(target.images).map(([file, image]) => {
    const path = target.directory + "/" + file;
    const { value, replace } = imageLine(readFile(path), image);
    if (
      dev
        ? !value.startsWith(tag + "@") ||
          !digest.test(value.slice(tag.length + 1))
        : !stable.test(value)
    )
      throw Error("Unexpected image: " + value);
    return { path, image, value, replace };
  });
  if (!dev) {
    // 既存のタグは v の有無にかかわらずバージョンとして比較する。
    const version = (value) => value.replace(/^v/, "");
    if (
      files.some(
        (f) =>
          version(tag).localeCompare(version(f.value), "en", {
            numeric: true,
          }) <= 0,
      )
    )
      return {};
  }

  const updates = {};
  await Promise.all(
    files.map(async ({ path, image, value, replace }) => {
      const hash = await lookup(image, tag);
      if (!digest.test(hash)) throw Error("Invalid digest for " + image);
      const next = dev ? tag + "@" + hash : tag;
      if (next !== value) updates[path] = replace(next);
    }),
  );
  return updates;
}

function write(updates) {
  for (const [path, contents] of Object.entries(updates))
    writeFileSync(path, contents);
}

function reviewTarget(services, branch) {
  for (const { development, production } of Object.values(services)) {
    for (const target of [development, production].filter(Boolean)) {
      if (branch === "deploy/" + target.directory) return target;
    }
  }
  throw Error("Unexpected branch");
}

// PR のコードは実行しない。base に許可した変更だけを適用し、マージ結果のツリー全体と照合する。
export async function verifyTree(services, pr, merge, lookup = imageDigest) {
  if (
    pr.user.id !== updaterBotId ||
    pr.head.repo.id !== pr.base.repo.id ||
    pr.base.ref !== "main" ||
    git("rev-parse", "HEAD") !== pr.base.sha ||
    git("rev-parse", merge + "^1") !== pr.base.sha ||
    git("rev-parse", merge + "^2") !== pr.head.sha
  )
    throw Error("Unexpected PR or merge parents");

  const target = reviewTarget(services, pr.head.ref);
  const [file, image] = Object.entries(target.images)[0];
  const tag =
    target.tag ??
    imageLine(git("show", merge + ":" + target.directory + "/" + file), image)
      .value;
  const updates = await changes(target, tag, read, lookup);
  if (!Object.keys(updates).length) throw Error("No eligible image update");
  write(updates);
  git("add", "--", ...Object.keys(updates));
  if (git("write-tree") !== git("rev-parse", merge + "^{tree}"))
    throw Error("Unexpected changes in PR");
}

async function main() {
  const services = loadServices(
    JSON.parse(read(".github/image-updates/services.json")),
  );
  if (process.argv[2] === "renovate") {
    console.log(JSON.stringify({ packageRules: renovateRules(services) }));
    return;
  }
  const event = JSON.parse(read(process.env.GITHUB_EVENT_PATH));
  if (process.argv[2] === "review")
    return verifyTree(services, event.pull_request, process.env.GITHUB_SHA);

  const tag = process.env.IMAGE_TAG;
  const target = selectTarget(services, event, tag);
  if (!target.tag) {
    const ref =
      "repos/" + event.repository.full_name + "/commits/refs/tags/" + tag;
    const commit = execFileSync("gh", ["api", ref, "--jq", ".sha"], {
      encoding: "utf8",
    }).trim();
    if (commit !== event.workflow_run.head_sha)
      throw Error("Tag does not match the published commit");
  }
  const updates = await changes(target, tag, read);
  const files = Object.keys(updates);
  if (!files.length) return console.log("Images already current:", tag);
  write(updates);
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    "directory=" +
      target.directory +
      "\ntag=" +
      tag +
      "\nfiles<<FILES\n" +
      files.join("\n") +
      "\nFILES\n",
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

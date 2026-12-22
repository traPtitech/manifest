import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const stable = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const read = (path) => readFileSync(path, "utf8");

// 複数のサービスから同じディレクトリを更新できないようにする。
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
  const lines = yaml.split("\n");
  const matches = lines.flatMap((line, i) =>
    line.trimStart().startsWith(prefix) ? [i] : [],
  );
  if (matches.length !== 1) throw Error("Expected one image for " + image);
  const line = lines[matches[0]];
  const value = line.trimStart().slice(prefix.length);
  return {
    value,
    replace(next) {
      lines[matches[0]] = line.slice(0, -value.length) + next;
      return lines.join("\n");
    },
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

const catalog = ".github/image-updates/services.json";

// 実行するコードは固定 SHA のまま、登録表と Deployment は同じ main の Git オブジェクトから読む。
function snapshot() {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
  git(
    "fetch",
    "--quiet",
    "--no-tags",
    "--depth=1",
    "origin",
    "refs/heads/main",
  );
  const head = git("rev-parse", "FETCH_HEAD").trim();
  return {
    head,
    read(path) {
      if (!git("ls-tree", head, "--", path).startsWith("100644 blob "))
        throw Error("Expected regular file: " + path);
      return git("show", head + ":" + path);
    },
  };
}

function tagCommit(repo, tag) {
  const ref = "repos/" + repo + "/commits/refs/tags/" + tag;
  return execFileSync("gh", ["api", ref, "--jq", ".sha"], {
    encoding: "utf8",
  }).trim();
}

export async function planUpdate(
  { head, read },
  event,
  tag,
  api = { tagCommit },
) {
  const services = loadServices(JSON.parse(read(catalog)));
  const target = selectTarget(services, event, tag);
  const repo = event.repository.full_name;
  if (!target.tag && api.tagCommit(repo, tag) !== event.workflow_run.head_sha)
    throw Error("Tag does not match the published commit");

  // 作業ツリーのファイルは取り込まない。変更した登録済みのファイルだけを送る。
  const updates = await changes(target, tag, read, api.lookup);
  const additions = Object.entries(updates).map(([path, yaml]) => ({
    path,
    contents: Buffer.from(yaml).toString("base64"),
  }));
  if (!additions.length) return null;
  return {
    branch: {
      repositoryNameWithOwner: "traPtitech/manifest",
      branchName: "main",
    },
    expectedHeadOid: head,
    message: {
      headline: "chore(" + target.directory + "): update images to " + tag,
      body:
        "https://github.com/" + repo + "/actions/runs/" + event.workflow_run.id,
    },
    fileChanges: { additions },
  };
}

export async function createCommit(input, token, request = fetch) {
  if (!token) throw Error("Missing GitHub App token");
  const response = await request("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: `mutation($input: CreateCommitOnBranchInput!) {
        createCommitOnBranch(input: $input) { commit { url } }
      }`,
      variables: { input },
    }),
  });
  if (!response.ok) throw Error("GitHub: " + response.status);
  const { data, errors } = await response.json();
  if (errors?.length) throw Error(errors[0].message);
  const url = data?.createCommitOnBranch?.commit?.url;
  if (!url) throw Error("Missing commit URL");
  return url;
}

export async function publish(plan, send) {
  let update = await plan();
  for (let attempt = 1; update; attempt++) {
    try {
      return await send(update);
    } catch (error) {
      // 同時に別の変更が入ったときだけ最新の main から作り直す。
      if (attempt >= 3) throw error;
      const previous = update.expectedHeadOid;
      update = await plan();
      if (update?.expectedHeadOid === previous) throw error;
    }
  }
}

async function main() {
  const command = process.argv[2];
  if (command === "renovate") {
    const services = loadServices(JSON.parse(read(catalog)));
    console.log(JSON.stringify({ packageRules: renovateRules(services) }));
    return;
  }
  const event = JSON.parse(read(process.env.GITHUB_EVENT_PATH));
  const plan = () => planUpdate(snapshot(), event, process.env.IMAGE_TAG);
  if (command === "check") {
    if (await plan())
      appendFileSync(process.env.GITHUB_OUTPUT, "changed=true\n");
    else console.log("Images already current");
    return;
  }
  if (command !== "push") throw Error("Unknown command");
  const url = await publish(plan, (input) =>
    createCommit(input, process.env.APP_TOKEN),
  );
  console.log(url ?? "Images already current");
  if (url && process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      "[manifest の更新コミット](" + url + ")\n",
    );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

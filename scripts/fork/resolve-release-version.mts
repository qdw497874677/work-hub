#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Release metadata is read from Git and printed before CI installs dependencies.
// Read-only preview: node scripts/fork/resolve-release-version.mts [version] [--tag-push]
import * as NodeChildProcess from "node:child_process";
import { compareSemverVersions, parseSemver } from "../../packages/shared/src/semver.ts";

const fail = (message: string): never => {
  throw new Error(message);
};
const git = (...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  }).trimEnd();
const canonicalVersion =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function parseVersion(version: string) {
  const match = canonicalVersion.exec(version);
  const parsed = match && parseSemver(version);
  if (
    !parsed ||
    ![parsed.major, parsed.minor, parsed.patch].every(Number.isSafeInteger) ||
    parsed.prerelease.some((part) => /^0\d+$/.test(part))
  ) {
    return null;
  }
  return parsed;
}

try {
  const [input = "", option = "", ...extra] = process.argv.slice(2);
  if (extra.length || (option && option !== "--tag-push") || (option && !input)) {
    fail("usage: node scripts/fork/resolve-release-version.mts [version] [--tag-push]");
  }
  const requested = input.replace(/^v/, "");
  if (input && (!requested || !parseVersion(requested))) fail(`invalid version '${input}'`);
  if (git("rev-parse", "--is-shallow-repository") !== "false") fail("full git history is required");

  // T3 tags the source before bumping its manifests. Its tag names can also exist in the fork.
  const official = git(
    "ls-remote",
    "--tags",
    "https://github.com/pingdotgg/t3code.git",
    "refs/tags/v*",
  );
  const reachable = new Set(git("rev-list", "HEAD").split("\n"));
  let t3Version = "";
  let t3Commit = "";
  for (const line of official.split("\n")) {
    // For annotated tags only the peeled ^{} entry can be a reachable commit.
    const match = /^([0-9a-f]+)\trefs\/tags\/v(\d+\.\d+\.\d+)(?:\^\{\})?$/.exec(line);
    if (!match) continue;
    const [, commit = "", version = ""] = match;
    if (!reachable.has(commit) || !parseVersion(version)) continue;
    if (!t3Version || compareSemverVersions(version, t3Version) > 0) {
      t3Version = version;
      t3Commit = commit;
    }
  }
  const upstream =
    parseVersion(t3Version) ?? fail("no official T3 stable tag is reachable from HEAD");
  const { major, minor, patch } = upstream;
  const base = patch * 100;
  if (!Number.isSafeInteger(base + 99)) fail("T3 version exceeds supported numeric range");

  const refs = git("for-each-ref", "--format=%(refname:strip=2)", "refs/tags");
  const tags = (refs ? refs.split("\n") : []).flatMap((tag) => {
    if (!tag.startsWith("v")) return [];
    const version = tag.slice(1);
    const parsed = parseVersion(version);
    return parsed ? [{ tag, version, parsed }] : [];
  });
  const previous = tags.filter(({ version }) => !(option && version === requested));
  let maxSub = 0;
  let newest = previous[0];
  for (const entry of previous) {
    const { tag, version, parsed } = entry;
    if (!newest || compareSemverVersions(version, newest.version) > 0) newest = entry;
    if (parsed.prerelease.length) continue;
    if (compareSemverVersions(version, `${major}.${minor}.${base + 99}`) > 0) {
      fail(`tag ${tag} is newer than the reachable T3 baseline`);
    }
    if (parsed.major === major && parsed.minor === minor && parsed.patch > base) {
      maxSub = Math.max(maxSub, parsed.patch - base);
    }
  }
  if (maxSub >= 99) fail("subrelease overflow (1..99 exhausted)");
  const sub = maxSub + 1;
  const next = `${major}.${minor}.${base + sub}`;
  const version = requested || next;
  if (version.split("-", 1)[0] !== next)
    fail(`requested v${version} is not the next version v${next}`);
  if (newest && compareSemverVersions(newest.version, version) > 0) {
    fail(`tag ${newest.tag} is newer than v${version}`);
  }

  if (option) {
    if (!tags.some((tag) => tag.version === version)) fail(`tag v${version} does not exist`);
    if (
      git("rev-parse", "--verify", `refs/tags/v${version}^{commit}`) !== git("rev-parse", "HEAD")
    ) {
      fail(`tag v${version} does not point to HEAD`);
    }
  } else if (tags.some((tag) => tag.version === version)) {
    fail(`tag v${version} already exists`);
  }
  console.log(
    `version=${version}\ntag=v${version}\nt3_version=${t3Version}\nt3_commit=${t3Commit}\nsubrelease=${sub}`,
  );
} catch (error) {
  console.error(`release version: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

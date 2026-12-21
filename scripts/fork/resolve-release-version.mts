#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Release metadata is read from Git and printed before CI installs dependencies.
// Read-only preview: node scripts/fork/resolve-release-version.mts [version] [--tag-push]
import * as NodeChildProcess from "node:child_process";
import { compareSemverVersions, parseSemver } from "../../packages/shared/src/semver.ts";

const fail = (message: string): never => {
  throw new Error(message);
};
const git = (...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, { encoding: "utf8" }).trimEnd();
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

  const candidates = git(
    "log",
    "--topo-order",
    "--format=%H %s",
    "--extended-regexp",
    "--grep=^chore\\(release\\): prepare v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$",
    "HEAD",
  );
  let t3Version = "";
  let t3Commit = "";
  for (const line of candidates ? candidates.split("\n") : []) {
    const [commit = "", , , version = ""] = line.split(" ");
    const manifest = JSON.parse(git("show", `${commit}:apps/server/package.json`));
    if (manifest.name === "t3" && manifest.version === version.slice(1)) {
      t3Version = version.slice(1);
      t3Commit = commit;
      break;
    }
  }
  const upstream = parseVersion(t3Version) ?? fail("no valid reachable T3 release commit found");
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

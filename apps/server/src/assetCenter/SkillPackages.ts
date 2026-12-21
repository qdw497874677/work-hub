// oxlint-disable-next-line effecttsgo/node-builtin-import -- The package digest uses Node's streaming SHA-256 implementation.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Safe package replacement needs lstat, no-follow opens, exclusive writes, and rename.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The native filesystem adapter resolves and checks host paths.
import * as NodePath from "node:path";
import { parse as parseYaml } from "yaml";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  SkillPackageError,
  type SkillPackageBundle,
  type SkillPackageCommand,
  type SkillPackageInfo,
  type SkillPackageResult,
  type SkillPackageSource,
} from "@t3tools/contracts";
import { PackageArchiveError, readPackageArchive } from "./PackageArchive.ts";
import * as ServerConfig from "../config.ts";

export class SkillPackages extends Context.Service<
  SkillPackages,
  {
    readonly list: Effect.Effect<readonly SkillPackageInfo[], SkillPackageError>;
    readonly execute: (
      command: SkillPackageCommand,
    ) => Effect.Effect<SkillPackageResult, SkillPackageError>;
  }
>()("work-hub/assetCenter/SkillPackages") {}

type Package = { info: SkillPackageInfo; bundle: SkillPackageBundle; readme: string };
type RecordData = { current: Package; previous?: Package; installed: boolean };
const maxBytes = 2 * 1024 * 1024;
const maxFiles = 256;
const validName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// oxlint-disable-next-line effecttsgo/extends-native-error -- This adapter's fixed validation errors are mapped to the service's typed error.
class PackageFailure extends Error {}
const fail = (message: string): never => {
  throw new PackageFailure(message);
};

function validatePath(path: string) {
  if (
    !path ||
    path.length > 512 ||
    path.includes("\\") ||
    path.includes("\0") ||
    path.startsWith("/") ||
    path
      .split("/")
      .some(
        (p) =>
          !p ||
          p.length > 255 ||
          p === "." ||
          p === ".." ||
          /[\x00-\x1f\x7f<>:"|?*]/u.test(p) ||
          /[. ]$/u.test(p) ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(p) ||
          p.toLowerCase() === ".git",
      ) ||
    /^[A-Za-z]:/.test(path)
  )
    fail("Unsafe package path.");
}

function makePackage(bundle: SkillPackageBundle, source: string): Package {
  if (!bundle.files.length || bundle.files.length > maxFiles) fail("Invalid package file count.");
  let total = 0;
  let encodedTotal = 0;
  const seen = new Set<string>();
  const files = bundle.files
    .map(({ path, data, executable }) => {
      validatePath(path);
      if (seen.has(path.toLowerCase())) fail("Duplicate package path.");
      seen.add(path.toLowerCase());
      encodedTotal += data.length;
      if (encodedTotal > Math.ceil(maxBytes / 3) * 4 + maxFiles * 4)
        fail("Package exceeds size limit.");
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data))
        fail("Invalid base64 package data.");
      const bytes = Buffer.from(data, "base64");
      if (bytes.toString("base64") !== data) fail("Invalid base64 package data.");
      total += bytes.length;
      if (total > maxBytes) fail("Package exceeds size limit.");
      return { path, data, ...(executable ? { executable: true } : {}) };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const file of files) {
    const parts = file.path.toLowerCase().split("/");
    for (let i = 1; i < parts.length; i++)
      if (seen.has(parts.slice(0, i).join("/"))) fail("Conflicting package paths.");
  }
  const skill = files.find((f) => f.path === "SKILL.md");
  if (!skill) return fail("Package must contain SKILL.md at its root.");
  if (skill.data.length > 44_000) return fail("SKILL.md exceeds size limit.");
  const readme = Buffer.from(skill.data, "base64").toString("utf8");
  const match = /^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(readme);
  if (!match) return fail("SKILL.md must contain frontmatter.");
  const metadata: unknown = parseYaml(match[1] ?? "");
  if (
    !metadata ||
    typeof metadata !== "object" ||
    !("name" in metadata) ||
    !("description" in metadata) ||
    typeof metadata.name !== "string" ||
    typeof metadata.description !== "string" ||
    !validName.test(metadata.name) ||
    metadata.name.length > 64 ||
    !metadata.description.trim() ||
    metadata.description.length > 1024
  )
    return fail("Invalid skill name or description.");
  const version = NodeCrypto.createHash("sha256").update(JSON.stringify(files)).digest("hex");
  return {
    info: {
      name: metadata.name,
      description: metadata.description,
      version,
      source,
      files: files.map((f) => f.path),
      installed: false,
    },
    bundle: { kind: "bundle", files },
    readme,
  };
}

async function readDirectory(root: string, windows: boolean): Promise<SkillPackageBundle> {
  if (!NodePath.isAbsolute(root)) return fail("Package path must be absolute.");
  if ((await NodeFSP.realpath(root)) !== NodePath.resolve(root))
    return fail("Package path must not contain links.");
  const files: { path: string; data: string; executable?: boolean }[] = [];
  let total = 0;
  let bytes = 0;
  async function walk(dir: string, prefix: string): Promise<void> {
    const stat = await NodeFSP.lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      fail("Package contains a link or non-directory.");
    const names = await NodeFSP.readdir(dir);
    if (names.length === 0) fail("Package contains an empty directory.");
    for (const name of names) {
      if (++total > maxFiles * 4) fail("Package exceeds limits.");
      const relative = prefix ? `${prefix}/${name}` : name;
      validatePath(relative);
      const path = NodePath.join(dir, name);
      const entry = await NodeFSP.lstat(path);
      if (entry.isSymbolicLink()) fail("Package contains a link.");
      if (entry.isDirectory()) await walk(path, relative);
      else if (entry.isFile() && entry.nlink === 1) {
        if (files.length >= maxFiles || entry.size > maxBytes - bytes)
          fail("Package exceeds limits.");
        const handle = await NodeFSP.open(
          path,
          NodeFSP.constants.O_RDONLY | NodeFSP.constants.O_NOFOLLOW,
        );
        try {
          const actual = await handle.stat();
          if (
            !actual.isFile() ||
            actual.dev !== entry.dev ||
            actual.ino !== entry.ino ||
            actual.size > maxBytes
          )
            fail("Package changed while reading.");
          const buffer = Buffer.alloc(maxBytes - bytes + 1);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          const data = buffer.subarray(0, bytesRead);
          bytes += data.length;
          if (bytes > maxBytes) fail("Package exceeds limits.");
          const after = await handle.stat();
          if (
            after.size !== data.length ||
            after.mtimeMs !== actual.mtimeMs ||
            after.mode !== actual.mode
          )
            fail("Package changed while reading.");
          files.push({
            path: relative,
            data: data.toString("base64"),
            ...(!windows && (actual.mode & 0o111) !== 0 ? { executable: true } : {}),
          });
        } finally {
          await handle.close();
        }
      } else fail("Package contains unsupported files.");
    }
  }
  await walk(root, "");
  return { kind: "bundle", files };
}

async function load(source: SkillPackageSource, windows: boolean): Promise<Package> {
  if (source.kind === "bundle") return makePackage(source, "bundle");
  if (source.kind === "directory")
    return makePackage(await readDirectory(source.path, windows), "directory");
  return makePackage(await readPackageArchive(source), source.kind);
}

async function exists(path: string): Promise<boolean> {
  try {
    await NodeFSP.lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function createService(
  skillsRoot: string,
  metadataRoot: string,
  windows: boolean,
): SkillPackages["Service"] {
  let queue = Promise.resolve();
  async function serialized<A>(f: () => Promise<A>): Promise<A> {
    const next = queue.then(f, f);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  async function prepare() {
    for (const root of [skillsRoot, metadataRoot]) {
      const resolved = NodePath.resolve(root);
      const parsed = NodePath.parse(resolved);
      let current = parsed.root;
      for (const part of resolved.slice(parsed.root.length).split(NodePath.sep).filter(Boolean)) {
        current = NodePath.join(current, part);
        try {
          await NodeFSP.mkdir(current, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        const stat = await NodeFSP.lstat(current);
        if (!stat.isDirectory() || stat.isSymbolicLink())
          fail("Skill roots must not contain links.");
      }
      if ((await NodeFSP.realpath(root)) !== resolved) fail("Skill roots must not contain links.");
    }
  }
  const metaPath = (name: string) => NodePath.join(metadataRoot, `${name}.json`);
  const skillPath = (name: string) => NodePath.join(skillsRoot, name);
  async function matches(path: string, pkg: Package) {
    const actual = await readDirectory(path, windows);
    if (windows) {
      const executable = new Map(pkg.bundle.files.map((file) => [file.path, file.executable]));
      return (
        makePackage(
          {
            kind: "bundle",
            files: actual.files.map((file) => ({
              ...file,
              ...(executable.get(file.path) ? { executable: true } : {}),
            })),
          },
          pkg.info.source,
        ).info.version === pkg.info.version
      );
    }
    return makePackage(actual, pkg.info.source).info.version === pkg.info.version;
  }
  async function readRecord(name: string): Promise<RecordData | undefined> {
    if (!validName.test(name) || name.length > 64) return fail("Invalid skill name.");
    const path = metaPath(name);
    if (!(await exists(path))) return undefined;
    const stat = await NodeFSP.lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 7 * maxBytes)
      return fail("Invalid skill metadata.");
    const record: RecordData & { installationPath?: unknown } = JSON.parse(
      await NodeFSP.readFile(path, "utf8"),
    );
    const current = makePackage(record.current.bundle, record.current.info.source);
    if (
      current.info.name !== name ||
      current.info.version !== record.current.info.version ||
      record.installationPath !== skillPath(name) ||
      typeof record.installed !== "boolean"
    )
      return fail("Invalid skill metadata.");
    const previous =
      record.previous && makePackage(record.previous.bundle, record.previous.info.source);
    if (
      previous &&
      (previous.info.name !== name || previous.info.version !== record.previous?.info.version)
    )
      return fail("Invalid skill metadata.");
    return { current, ...(previous ? { previous } : {}), installed: record.installed };
  }
  function info(record: RecordData): SkillPackageInfo {
    return {
      ...record.current.info,
      installed: record.installed,
      installationPath: skillPath(record.current.info.name),
      ...(record.previous ? { previousVersion: record.previous.info.version } : {}),
    };
  }
  async function verify(record: RecordData) {
    const path = skillPath(record.current.info.name);
    if (!record.installed) {
      if (await exists(path)) fail("Unmanaged skill conflicts with this package.");
      return;
    }
    if (!(await matches(path, record.current))) fail("Installed skill has changed.");
  }
  async function save(record: RecordData) {
    const path = metaPath(record.current.info.name);
    const temp = `${path}.${NodeCrypto.randomUUID()}.tmp`;
    try {
      await NodeFSP.writeFile(
        temp,
        JSON.stringify({ ...record, installationPath: skillPath(record.current.info.name) }),
        { flag: "wx", mode: 0o600 },
      );
      await NodeFSP.rename(temp, path);
    } finally {
      await NodeFSP.rm(temp, { force: true });
    }
  }
  async function materialize(pkg: Package, path: string) {
    await NodeFSP.mkdir(path, { mode: 0o700 });
    for (const file of pkg.bundle.files) {
      const target = NodePath.join(path, ...file.path.split("/"));
      await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true, mode: 0o700 });
      await NodeFSP.writeFile(target, Buffer.from(file.data, "base64"), {
        flag: "wx",
        mode: file.executable ? 0o700 : 0o600,
      });
      if (!windows) await NodeFSP.chmod(target, file.executable ? 0o700 : 0o600);
    }
    if (!(await matches(path, pkg))) fail("Package verification failed.");
  }
  async function change(old: RecordData | undefined, next: RecordData) {
    const target = skillPath(next.current.info.name);
    if (old) await verify(old);
    else if (await exists(target)) fail("Unmanaged skill conflicts with this package.");
    const parent = NodePath.dirname(skillsRoot);
    if ((await NodeFSP.stat(parent)).dev !== (await NodeFSP.stat(skillsRoot)).dev)
      fail("Skill staging requires the same filesystem.");
    const stage = await NodeFSP.mkdtemp(NodePath.join(parent, ".work-hub-skill-stage-"));
    const tmp = NodePath.join(stage, "new");
    const backup = NodePath.join(stage, "backup");
    let moved = false,
      placed = false;
    try {
      if (next.installed) await materialize(next.current, tmp);
      if (old) await verify(old);
      else if (await exists(target)) fail("Unmanaged skill conflicts with this package.");
      if (old?.installed) {
        await NodeFSP.rename(target, backup);
        moved = true;
        if (!(await matches(backup, old.current))) fail("Installed skill has changed.");
      }
      if (next.installed) {
        await NodeFSP.rename(tmp, target);
        placed = true;
        await verify(next);
      }
      await save(next);
    } catch (error) {
      if (placed) {
        if (!(await matches(target, next.current)))
          fail("Installed skill has changed; backup retained.");
        await NodeFSP.rm(target, { recursive: true, force: true });
      }
      if (moved) await NodeFSP.rename(backup, target);
      throw error;
    } finally {
      await NodeFSP.rm(tmp, { recursive: true, force: true });
      if (!moved || !(await exists(backup))) await NodeFSP.rmdir(stage);
    }
    if (moved) {
      await NodeFSP.rm(backup, { recursive: true, force: true });
      await NodeFSP.rmdir(stage);
    }
  }
  async function run(command: SkillPackageCommand): Promise<SkillPackageResult> {
    await prepare();
    if (command.type === "preview") {
      const pkg = await load(command.source, windows);
      const old = await readRecord(pkg.info.name);
      return {
        skill: {
          ...pkg.info,
          installed: old?.installed ?? false,
          installationPath: skillPath(pkg.info.name),
          ...(old ? { previousVersion: old.current.info.version } : {}),
        },
        readme: pkg.readme,
      };
    }
    if (command.type === "install") {
      const pkg = await load(command.source, windows);
      if (pkg.info.version !== command.version) return fail("Package changed since preview.");
      const old = await readRecord(pkg.info.name);
      if (
        old
          ? old.current.info.version !== command.expectedVersion
          : command.expectedVersion !== undefined
      )
        return fail("Skill version conflict.");
      const previous = old?.current.info.version === pkg.info.version ? old.previous : old?.current;
      const next = { current: pkg, ...(previous ? { previous } : {}), installed: true };
      await change(old, next);
      return { skill: info(next), readme: pkg.readme };
    }
    const old = await readRecord(command.name);
    if (!old || old.current.info.version !== command.expectedVersion)
      return fail("Skill version conflict.");
    await verify(old);
    if (command.type === "export")
      return { skill: info(old), readme: old.current.readme, bundle: old.current.bundle };
    if (command.type === "rollback") {
      if (!old.previous) return fail("No previous version available.");
      const next = { current: old.previous, previous: old.current, installed: true };
      await change(old, next);
      return { skill: info(next), readme: next.current.readme };
    }
    const next = { ...old, installed: command.type === "reinstall" };
    await change(old, next);
    return { skill: info(next), readme: next.current.readme };
  }
  const mapError = (error: unknown) =>
    new SkillPackageError({
      message:
        error instanceof PackageFailure || error instanceof PackageArchiveError
          ? error.message
          : "Skill package operation failed.",
    });
  return SkillPackages.of({
    list: Effect.tryPromise({
      try: () =>
        serialized(async () => {
          if (!(await exists(metadataRoot))) return [];
          if ((await NodeFSP.realpath(metadataRoot)) !== NodePath.resolve(metadataRoot))
            fail("Skill roots must not contain links.");
          const names = await NodeFSP.readdir(metadataRoot);
          const result: SkillPackageInfo[] = [];
          for (const entry of names) {
            if (!entry.endsWith(".json")) continue;
            const record = await readRecord(entry.slice(0, -5));
            if (record) result.push(info(record));
          }
          return result;
        }),
      catch: mapError,
    }),
    execute: Effect.fn("SkillPackages.execute")((command: SkillPackageCommand) =>
      Effect.tryPromise({
        try: () =>
          serialized(async () => {
            await prepare();
            const lock = NodePath.join(
              NodePath.dirname(skillsRoot),
              `.${NodePath.basename(skillsRoot)}.work-hub.lock`,
            );
            try {
              await NodeFSP.mkdir(lock, { mode: 0o700 });
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "EEXIST")
                fail("Skill package operation is locked.");
              throw error;
            }
            try {
              return await run(command);
            } finally {
              await NodeFSP.rmdir(lock);
            }
          }),
        catch: mapError,
      }),
    ),
  });
}

export const layerForRoots = (skillsRoot: string, metadataRoot: string) =>
  Layer.effect(
    SkillPackages,
    Effect.map(HostProcess.Platform, (platform) =>
      createService(skillsRoot, metadataRoot, platform === "win32"),
    ),
  );
export const layer = Layer.effect(
  SkillPackages,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const platform = yield* HostProcess.Platform;
    const home = NodeOS.homedir();
    const native =
      config.devUrl === undefined &&
      NodePath.resolve(config.stateDir) === NodePath.join(home, ".work-hub", "userdata");
    return createService(
      native ? NodePath.join(home, ".agents", "skills") : NodePath.join(config.stateDir, "skills"),
      NodePath.join(config.stateDir, "skill-packages"),
      platform === "win32",
    );
  }),
);

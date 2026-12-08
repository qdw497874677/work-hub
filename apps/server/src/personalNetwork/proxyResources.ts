// @effect-diagnostics nodeBuiltinImport:off -- Descriptor-relative reads enforce the project boundary.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  ProjectId,
  type PersonalNetworkProxyOperation,
  type PersonalNetworkWebProjectsResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TerminalManager from "../terminal/Manager.ts";

const failed = (error: string): PersonalNetworkWebProjectsResult => ({
  ok: false,
  projects: [],
  nextCursor: null,
  error,
});

// Bound both UTF-8 and JSON-escaped representation, including control characters.
function bounded(value: string, bytes: number): string {
  let result = "";
  for (const char of value) {
    const next = result + char;
    if (Buffer.byteLength(next) > bytes || Buffer.byteLength(JSON.stringify(next)) > bytes) break;
    result = next;
  }
  return result;
}

async function readProjectFile(root: string, name: string) {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(name) ||
    NodePath.isAbsolute(name)
  )
    throw new Error("invalid");

  const flags = NodeFS.constants;
  const directory = await NodeFSP.open(root, flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW);
  try {
    const rootStat = await directory.stat();
    const currentRoot = await NodeFSP.lstat(root);
    if (
      !currentRoot.isDirectory() ||
      rootStat.dev !== currentRoot.dev ||
      rootStat.ino !== currentRoot.ino
    )
      throw new Error("root changed");
    const rootPath = await NodeFSP.readlink(`/proc/self/fd/${directory.fd}`);
    const file = await NodeFSP.open(
      `/proc/self/fd/${directory.fd}/${name}`,
      flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      const current = await NodeFSP.lstat(root);
      const actualPath = await NodeFSP.readlink(`/proc/self/fd/${file.fd}`);
      if (
        !stat.isFile() ||
        !current.isDirectory() ||
        rootStat.dev !== current.dev ||
        rootStat.ino !== current.ino ||
        actualPath !== NodePath.join(rootPath, name)
      )
        throw new Error("path changed");
      const buffer = Buffer.alloc(1025);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      const bytes = buffer.subarray(0, Math.min(bytesRead, 1024));
      if (
        bytes.some(
          (byte) => (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) || byte === 127,
        )
      )
        throw new Error("binary");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
        stream: bytesRead > 1024,
      });
      const limited = bounded(text, 3000);
      return { text: limited, truncated: bytesRead > 1024 || limited !== text };
    } finally {
      await file.close();
    }
  } finally {
    await directory.close();
  }
}

export class ProxyResources extends Context.Service<
  ProxyResources,
  {
    readonly read: (
      op: PersonalNetworkProxyOperation,
    ) => Effect.Effect<PersonalNetworkWebProjectsResult>;
  }
>()("work-hub/personalNetwork/proxyResources") {}

const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const terminals = yield* TerminalManager.TerminalManager;
  const platform = yield* HostProcess.Platform;

  const read = Effect.fn("ProxyResources.read")(function* (op: PersonalNetworkProxyOperation) {
    const project = yield* projects.getById(ProjectId.make(op.projectId)).pipe(Effect.option);
    if (
      Option.isNone(project) ||
      Option.isNone(project.value) ||
      project.value.value.deletedAt !== null
    )
      return failed("Project unavailable.");
    const target = project.value.value;
    if (op.type === "files.read") {
      if (platform !== "linux") return failed("File reading is unsupported on this host.");
      const file = yield* Effect.tryPromise({
        try: () => readProjectFile(target.workspaceRoot, op.relativePath),
        catch: () => "File unavailable or not permitted.",
      }).pipe(Effect.option);
      if (Option.isNone(file)) return failed("File unavailable or not permitted.");
      return { ok: true, projects: [], nextCursor: null, error: null, ...file.value };
    }
    const page = yield* projections
      .getProjectThreadLineage({ projectId: target.id })
      .pipe(Effect.option);
    if (Option.isNone(page)) return failed("Project resources unavailable.");
    const entries =
      op.type === "sessions.list"
        ? page.value.nodes.slice(0, 9).map((node) => ({ id: node.threadId, label: node.title }))
        : yield* terminals.listThreadMetadata({
            threadIds: page.value.nodes.map((node) => node.threadId),
            limit: 9,
          });
    const valid = entries.filter(
      (entry) =>
        entry.id.length > 0 &&
        Buffer.byteLength(entry.id) <= 128 &&
        Buffer.byteLength(JSON.stringify(entry.id)) <= 128 &&
        !/[\x00-\x1f\x7f]/.test(entry.id),
    );
    return {
      ok: true,
      projects: [],
      nextCursor: null,
      error: null,
      truncated:
        page.value.nextCursor !== null || entries.length > 8 || valid.length !== entries.length,
      entries: valid.slice(0, 8).map((entry) => ({
        id: entry.id,
        label: bounded(entry.label.replace(/[\x00-\x1f\x7f]/g, " "), 256),
      })),
    };
  });
  return ProxyResources.of({ read });
});

export const layer = Layer.effect(ProxyResources, make);

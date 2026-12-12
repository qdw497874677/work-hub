import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  ProjectId,
  SharedResourceError,
  type SharedResourceAdminCommand,
  type SharedResourceProjectCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PersonalNetwork from "../personalNetwork/runtime.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Registry from "./Registry.ts";
import * as Effective from "./Effective.ts";

const unavailable = () =>
  new SharedResourceError({
    reason: "unavailable",
    detail: "The shared resource authority is unavailable.",
  });
const forbidden = () =>
  new SharedResourceError({ reason: "forbidden", detail: "Permission denied." });

export const make = Effect.fn("SharedResourceManagement.make")(function* (
  session: EnvironmentAuth.AuthenticatedSession,
) {
  const registry = yield* Registry.SharedResourceRegistry;
  const effective = yield* Effective.SharedResourceEffective;
  const projects = yield* ProjectService.ProjectService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const network = yield* PersonalNetwork.PersonalNetwork;
  const admin =
    session.subject === EnvironmentAuth.INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT ||
    session.subject === "desktop-bootstrap";
  const actor = {
    sessionId: session.sessionId,
    admin,
    settingsWrite: session.scopes.includes(AuthSettingsWriteScope),
  };
  const direct = Effect.suspend(() =>
    session.scopes.includes(AuthOrchestrationReadScope) &&
    !network.isRouteSession(session.sessionId) &&
    (admin ||
      session.subject === "one-time-token" ||
      session.subject === EnvironmentAuth.CLOUD_CONNECT_SUBJECT ||
      session.subject === "reusable-dev-token")
      ? Effect.void
      : Effect.fail(forbidden()),
  );
  const targetFor = Effect.fn("SharedResourceManagement.targetFor")(function* (
    projectId: ProjectId,
  ) {
    yield* direct;
    const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
    if (Option.isNone(project))
      return yield* new SharedResourceError({
        reason: "not-found",
        detail: "Project not found in this environment.",
      });
    return { projectId, environmentId: yield* environment.getEnvironmentId };
  });
  const authority = Effect.gen(function* () {
    yield* direct;
    const status = yield* network.getStatus;
    if (status.problem && status.problem !== "not-configured") return yield* unavailable();
    if (status.role !== "member") return null;
    if (!status.enabled || !network.resourcePeer) return yield* unavailable();
    return network.resourcePeer;
  });
  const memberCatalog = (peer: NonNullable<Effect.Success<typeof authority>>) =>
    peer.catalog().pipe(
      Effect.map((shared) => ({
        ...shared,
        canAdmin: false,
        canGrantLocalProjects: actor.admin && actor.settingsWrite,
      })),
    );
  return {
    catalog: Effect.gen(function* () {
      const peer = yield* authority;
      return yield* peer ? memberCatalog(peer) : registry.catalog(actor);
    }),
    preview: Effect.fn("SharedResourceManagement.preview")(function* (
      assetId: string,
      version: number,
    ) {
      const peer = yield* authority;
      return yield* peer
        ? peer.preview(assetId, version)
        : registry.preview(actor, assetId, version);
    }),
    project: Effect.fn("SharedResourceManagement.project")(function* (projectId: ProjectId) {
      const target = yield* targetFor(projectId);
      const peer = yield* authority;
      if (!peer) return yield* registry.project(actor, target);
      const access = yield* registry.projectAccess(actor, target);
      if (!access.canRead) return yield* forbidden();
      return { ...(yield* peer.project(projectId)), canEdit: access.canEdit };
    }),
    administer: Effect.fn("SharedResourceManagement.administer")(function* (
      command: SharedResourceAdminCommand,
    ) {
      const peer = yield* authority;
      if (command.type === "grantProject") {
        if (!actor.admin || !actor.settingsWrite) return yield* forbidden();
        const target = yield* targetFor(ProjectId.make(command.target.projectId));
        if (target.environmentId !== command.target.environmentId) return yield* forbidden();
        const shared = peer ? yield* memberCatalog(peer) : null;
        const local = yield* registry.administer(actor, command);
        return shared ?? local;
      }
      if (peer) return yield* forbidden();
      return yield* registry.administer(actor, command);
    }),
    editProject: Effect.fn("SharedResourceManagement.editProject")(function* (
      projectId: ProjectId,
      command: SharedResourceProjectCommand,
    ) {
      const target = yield* targetFor(projectId);
      const peer = yield* authority;
      if (!peer) return yield* registry.editProject(actor, target, command);
      if (!(yield* registry.projectAccess(actor, target)).canEdit) return yield* forbidden();
      return { ...(yield* peer.editProject(projectId, command)), canEdit: true };
    }),
    available: Effect.fn("SharedResourceManagement.available")(function* (projectId: ProjectId) {
      yield* targetFor(projectId);
      const items = yield* effective.forProject(projectId);
      return items.map(({ assetId, kind, name, version }) => ({ assetId, kind, name, version }));
    }),
  };
});

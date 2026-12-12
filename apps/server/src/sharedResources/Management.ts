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
import { MEMBER_ROUTE_SUBJECT_PREFIX } from "../auth/memberRouteSubject.ts";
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
    const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
    if (Option.isNone(project))
      return yield* new SharedResourceError({
        reason: "not-found",
        detail: "Project not found in this environment.",
      });
    return { projectId, environmentId: yield* environment.getEnvironmentId };
  });
  const authorityFor = Effect.fn("SharedResourceManagement.authorityFor")(function* (
    expected?: string,
  ) {
    yield* direct;
    const status = yield* network.getStatus;
    if (status.problem && status.problem !== "not-configured") return yield* unavailable();
    const peer = status.role === "member" ? network.resourcePeer : undefined;
    if (status.role === "member" && (!status.enabled || !peer)) return yield* unavailable();
    const authority = peer?.authorityKey ?? `local:${yield* environment.getEnvironmentId}`;
    if (expected !== undefined && authority !== expected) {
      return yield* new SharedResourceError({
        reason: "conflict",
        detail: "The resource authority changed. Reload before saving.",
      });
    }
    return { peer, authority };
  });
  const memberCatalog = (
    peer: NonNullable<Effect.Success<ReturnType<typeof authorityFor>>["peer"]>,
  ) =>
    peer.catalog().pipe(
      Effect.map((shared) => ({
        ...shared,
        canAdmin: false,
        canGrantLocalProjects: actor.admin && actor.settingsWrite,
      })),
    );
  return {
    catalog: Effect.gen(function* () {
      const { authority, peer } = yield* authorityFor();
      const value = yield* peer ? memberCatalog(peer) : registry.catalog(actor);
      return { ...value, authority };
    }),
    preview: Effect.fn("SharedResourceManagement.preview")(function* (
      assetId: string,
      version: number,
    ) {
      const { peer } = yield* authorityFor();
      return yield* peer
        ? peer.preview(assetId, version)
        : registry.preview(actor, assetId, version);
    }),
    project: Effect.fn("SharedResourceManagement.project")(function* (projectId: ProjectId) {
      const { peer, authority } = yield* authorityFor();
      const target = yield* targetFor(projectId);
      if (!peer) return { ...(yield* registry.project(actor, target)), authority };
      const access = yield* registry.projectAccess(actor, target);
      if (!access.canRead) return yield* forbidden();
      return { ...(yield* peer.project(projectId)), canEdit: access.canEdit, authority };
    }),
    administer: Effect.fn("SharedResourceManagement.administer")(function* (
      expectedAuthority: string,
      command: SharedResourceAdminCommand,
    ) {
      const { peer, authority } = yield* authorityFor(expectedAuthority);
      if (command.type === "grantProject") {
        if (!actor.admin || !actor.settingsWrite) return yield* forbidden();
        const target = yield* targetFor(ProjectId.make(command.target.projectId));
        if (target.environmentId !== command.target.environmentId) return yield* forbidden();
        const shared = peer ? yield* memberCatalog(peer) : null;
        const local = yield* registry.administer(actor, command);
        return { ...(shared ?? local), authority };
      }
      if (peer) return yield* forbidden();
      return { ...(yield* registry.administer(actor, command)), authority };
    }),
    editProject: Effect.fn("SharedResourceManagement.editProject")(function* (
      projectId: ProjectId,
      expectedAuthority: string,
      command: SharedResourceProjectCommand,
    ) {
      const { peer, authority } = yield* authorityFor(expectedAuthority);
      const target = yield* targetFor(projectId);
      if (!peer) return { ...(yield* registry.editProject(actor, target, command)), authority };
      if (!(yield* registry.projectAccess(actor, target)).canEdit) return yield* forbidden();
      return { ...(yield* peer.editProject(projectId, command)), canEdit: true, authority };
    }),
    available: Effect.fn("SharedResourceManagement.available")(function* (projectId: ProjectId) {
      if (
        !session.subject.startsWith(MEMBER_ROUTE_SUBJECT_PREFIX) ||
        !network.isRouteSession(session.sessionId) ||
        !session.scopes.includes(AuthOrchestrationReadScope)
      )
        yield* direct;
      yield* targetFor(projectId);
      const items = yield* effective.forProject(projectId);
      return items.map(({ assetId, kind, name, version }) => ({ assetId, kind, name, version }));
    }),
  };
});

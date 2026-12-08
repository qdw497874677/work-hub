import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthFilesystemReadScope,
  AuthTerminalReadScope,
  AuthSessionId,
  AuthStandardClientScopes,
  ProjectId,
  type PersonalNetworkWebProjectsInput,
  type PersonalNetworkProxyOperation,
  type PersonalNetworkProxyPolicy,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Sessions from "../persistence/AuthSessions.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Bridge from "./webBridge.ts";
import { ProxyResources } from "./proxyResources.ts";

const entrySession = AuthSessionId.make("entry-session");
const otherSession = AuthSessionId.make("other-session");
const targetSession = AuthSessionId.make("target-session");
const projectId = ProjectId.make("project");
const rename = {
  type: "rename",
  projectId,
  title: "Renamed",
  commandId: "rename-1",
} as const;

const session = (sessionId: AuthSessionId): Sessions.AuthSessionRecord => ({
  sessionId,
  subject: "browser",
  scopes: AuthStandardClientScopes,
  method: "browser-session-cookie",
  client: {
    label: null,
    ipAddress: null,
    userAgent: null,
    deviceType: "unknown",
    os: null,
    browser: null,
  },
  issuedAt: DateTime.makeUnsafe("2020-01-01T00:00:00Z"),
  expiresAt: DateTime.makeUnsafe("2100-01-01T00:00:00Z"),
  lastConnectedAt: null,
  revokedAt: null,
});

const project = {
  id: projectId,
  title: "Original",
  workspaceRoot: "/private/path",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  projectIcon: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
};

function machine(rows: Sessions.AuthSessionRecord[]) {
  const sessions = new Map(rows.map((row) => [row.sessionId, row]));
  const values = new Map<string, Uint8Array>();
  const writes: Projects.ProjectUpdateInput[] = [];
  const reads: PersonalNetworkProxyOperation[] = [];
  const availableProjects = new Map([[projectId, project]]);
  let failSave = false;
  const dependencies = Layer.mergeAll(
    Layer.mock(Sessions.AuthSessionRepository)({
      getById: ({ sessionId }) => Effect.sync(() => Option.fromNullishOr(sessions.get(sessionId))),
    }),
    Layer.mock(Secrets.ServerSecretStore)({
      get: (name) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
      set: (name, value) =>
        Effect.suspend(() =>
          failSave
            ? Effect.fail(new Secrets.SecretStorePersistError({ resource: name, cause: "test" }))
            : Effect.sync(() => {
                values.set(name, Uint8Array.from(value));
              }),
        ),
    }),
    Layer.mock(Projects.ProjectService)({
      listPage: ({ cursor, limit }) =>
        Effect.succeed({
          projects: cursor === 0 && limit === 8 ? [project] : [],
          nextCursor: null,
        }),
      getById: (id) => Effect.sync(() => Option.fromNullishOr(availableProjects.get(id))),
      update: (input) =>
        Effect.sync(() => {
          writes.push(input);
          return { ...project, title: input.title ?? project.title };
        }),
    }),
    Layer.succeed(ProxyResources, {
      read: (op) =>
        Effect.sync(() => {
          reads.push(op);
          return { ok: true, projects: [], nextCursor: null, error: null, entries: [] };
        }),
    }),
  );
  const build = Layer.build(Bridge.layer.pipe(Layer.provide(dependencies))).pipe(
    Effect.map((context) => Context.get(context, Bridge.WebProjectBridge)),
  );
  return {
    sessions,
    writes,
    reads,
    availableProjects,
    build,
    setFailSave: (value: boolean) => {
      failSave = value;
    },
  };
}

const setupBridge = (policy?: PersonalNetworkProxyPolicy) =>
  Effect.gen(function* () {
    const b = machine([session(entrySession), session(otherSession)]);
    const c = machine([session(targetSession), session(otherSession)]);
    const entry = yield* b.build;
    const target = yield* c.build;
    const requested = yield* entry.access("B", true, entrySession, {
      type: "request",
      targetId: "C",
      ...(policy && { managed: true }),
    });
    expect(requested.ok).toBe(true);
    const request = requested.bundle;
    const grantId = requested.grants[0]?.id;
    if (!request || !grantId) throw new Error("request was not created");
    const approved = yield* target.access("C", true, targetSession, {
      type: "approve",
      request,
      expectedEntryId: "B",
      ...(policy && { policy }),
    });
    expect(approved.ok).toBe(true);
    const approval = approved.bundle;
    if (!approval) throw new Error("approval was not created");
    const activated = yield* entry.access("B", true, entrySession, {
      type: "activate",
      requestId: grantId,
      approval,
    });
    expect(activated.ok).toBe(true);
    const input: PersonalNetworkWebProjectsInput = { grantId, operation: rename };
    const packets: string[] = [];
    const responses: string[] = [];
    // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- Dispatch is the production Promise callback boundary between the two bridges.
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const dispatch = async (destination: string, packet: string) => {
      expect(destination).toBe("C");
      packets.push(packet);
      const response = await runPromise(target.receive("C", "B", packet));
      responses.push(response);
      return response;
    };
    return { b, c, entry, target, request, approval, grantId, input, packets, responses, dispatch };
  });
const setup = setupBridge();

describe("web project bridge guards", () => {
  it.live(
    "requires explicit project consent and binds repeated approvals to the approving browser",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const b = machine([session(entrySession)]);
          const c = machine([session(targetSession), session(otherSession)]);
          const entry = yield* b.build;
          const target = yield* c.build;
          const requested = yield* entry.access("B", true, entrySession, {
            type: "request",
            targetId: "C",
            managed: true,
          });
          const request = requested.bundle;
          if (!request) throw new Error("missing request");
          const policy = { projectId, permissions: ["sessions.list"] } as const;
          expect(
            (yield* target.access("C", true, targetSession, {
              type: "approve",
              request,
              expectedEntryId: "B",
            })).ok,
          ).toBe(false);
          expect(
            (yield* target.access("C", false, targetSession, {
              type: "approve",
              request,
              expectedEntryId: "B",
              policy,
            })).ok,
          ).toBe(false);
          expect(
            (yield* target.access("C", true, targetSession, {
              type: "approve",
              request,
              expectedEntryId: "wrong",
              policy,
            })).ok,
          ).toBe(false);
          expect(
            (yield* target.access("C", true, targetSession, {
              type: "approve",
              request,
              expectedEntryId: "B",
              policy: { ...policy, projectId: "missing" },
            })).ok,
          ).toBe(false);
          const approved = yield* target.access("C", true, targetSession, {
            type: "approve",
            request,
            expectedEntryId: "B",
            policy,
          });
          expect(approved.ok).toBe(true);
          expect(
            (yield* target.access("C", true, targetSession, {
              type: "approve",
              request,
              expectedEntryId: "B",
              policy,
            })).bundle,
          ).toBe(approved.bundle);
          expect(
            (yield* target.access("C", true, otherSession, {
              type: "approve",
              request,
              expectedEntryId: "B",
              policy,
            })).ok,
          ).toBe(false);
          expect(
            (yield* target.access("C", true, targetSession, {
              type: "approve",
              request,
              expectedEntryId: "B",
              policy: { ...policy, permissions: ["terminals.list"] },
            })).ok,
          ).toBe(false);
          const legacy = yield* entry.access("B", true, entrySession, {
            type: "request",
            targetId: "C",
          });
          if (!legacy.bundle) throw new Error("missing legacy request");
          expect(
            (yield* target.access("C", true, targetSession, {
              type: "approve",
              request: legacy.bundle,
              expectedEntryId: "B",
              policy,
            })).ok,
          ).toBe(false);
          expect(c.reads).toEqual([]);
        }),
      ),
  );

  it.live(
    "enforces managed permissions, project and protocol boundaries without calling resources",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* setupBridge({ projectId, permissions: ["sessions.list"] });
          const execute = (operation: PersonalNetworkWebProjectsInput["operation"]) =>
            h.entry.execute("B", entrySession, { grantId: h.grantId, operation }, h.dispatch);
          expect((yield* execute({ type: "sessions.list", projectId })).ok).toBe(true);
          expect(h.c.reads).toEqual([{ type: "sessions.list", projectId }]);
          for (const operation of [
            { type: "sessions.list", projectId: "other" },
            { type: "terminals.list", projectId },
            { type: "files.read", projectId, relativePath: "readme.txt" },
            { type: "list", cursor: 0 },
            rename,
          ] as const)
            expect((yield* execute(operation)).ok).toBe(false);
          expect(h.c.reads).toHaveLength(1);
          expect(h.c.writes).toHaveLength(0);
          const legacy = yield* setup;
          expect(
            (yield* legacy.entry.execute(
              "B",
              entrySession,
              { grantId: legacy.grantId, operation: { type: "sessions.list", projectId } },
              legacy.dispatch,
            )).ok,
          ).toBe(false);
          expect(legacy.c.reads).toEqual([]);
        }),
      ),
  );

  it.live("checks live native scopes on both browsers for every managed operation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* setupBridge({
          projectId,
          permissions: ["sessions.list", "files.read", "terminals.list"],
        });
        const cases = [
          { operation: { type: "sessions.list", projectId }, scopes: [AuthOrchestrationReadScope] },
          {
            operation: { type: "files.read", projectId, relativePath: "readme.txt" },
            scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
          },
          {
            operation: { type: "terminals.list", projectId },
            scopes: [AuthOrchestrationReadScope, AuthTerminalReadScope],
          },
        ] as const;
        for (const { operation, scopes } of cases) {
          for (const [machine, id] of [
            [h.b, entrySession],
            [h.c, targetSession],
          ] as const) {
            for (const missing of scopes) {
              machine.sessions.set(id, {
                ...session(id),
                scopes: scopes.filter((scope) => scope !== missing),
              });
              expect(
                (yield* h.entry.execute(
                  "B",
                  entrySession,
                  { grantId: h.grantId, operation },
                  h.dispatch,
                )).ok,
              ).toBe(false);
              expect(h.c.reads).toHaveLength(0);
            }
            machine.sessions.set(id, session(id));
          }
        }
        for (const [machine, id] of [
          [h.b, entrySession],
          [h.c, targetSession],
        ] as const) {
          machine.sessions.set(id, {
            ...session(id),
            revokedAt: DateTime.makeUnsafe("2021-01-01T00:00:00Z"),
          });
          expect(
            (yield* h.entry.execute(
              "B",
              entrySession,
              { grantId: h.grantId, operation: cases[0].operation },
              h.dispatch,
            )).ok,
          ).toBe(false);
          machine.sessions.set(id, {
            ...session(id),
            expiresAt: DateTime.makeUnsafe("2021-01-01T00:00:00Z"),
          });
          expect(
            (yield* h.entry.execute(
              "B",
              entrySession,
              { grantId: h.grantId, operation: cases[0].operation },
              h.dispatch,
            )).ok,
          ).toBe(false);
          machine.sessions.set(id, session(id));
        }
        expect(h.c.reads).toEqual([]);
      }),
    ),
  );

  it.live("persists managed consent and revocation and exposes only scoped grant evidence", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const policy = { projectId, permissions: ["sessions.list"] } as const;
        const h = yield* setupBridge(policy);
        const entry = yield* h.b.build;
        const target = yield* h.c.build;
        const bList = yield* entry.access("B", true, entrySession, { type: "list" });
        const cList = yield* target.access("C", true, targetSession, { type: "list" });
        expect(bList.grants).toEqual([
          expect.objectContaining({ id: h.grantId, state: "active", managed: true, policy }),
        ]);
        expect(cList.grants).toEqual([
          expect.objectContaining({ id: h.grantId, state: "approved", managed: true, policy }),
        ]);
        for (const list of [bList, cList]) {
          expect(list.bundle).toBeNull();
          expect(Object.keys(list.grants[0] ?? {}).sort()).toEqual([
            "entryId",
            "expiresAt",
            "id",
            "managed",
            "policy",
            "state",
            "targetId",
          ]);
        }
        expect((yield* entry.access("B", true, otherSession, { type: "list" })).grants).toEqual([]);
        expect((yield* target.access("C", true, otherSession, { type: "list" })).grants).toEqual(
          cList.grants,
        );
        const input = {
          grantId: h.grantId,
          operation: { type: "sessions.list", projectId },
        } as const;
        // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- Dispatch is the production Promise callback boundary between the two bridges.
        const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
        const dispatch = (_destination: string, packet: string) =>
          runPromise(target.receive("C", "B", packet));
        expect((yield* entry.execute("B", entrySession, input, dispatch)).ok).toBe(true);
        h.c.setFailSave(true);
        expect((yield* entry.execute("B", entrySession, input, h.dispatch)).ok).toBe(false);
        expect(h.c.reads).toHaveLength(1);
        h.c.setFailSave(false);
        expect(
          (yield* target.access("C", true, targetSession, { type: "revoke", grantId: h.grantId }))
            .ok,
        ).toBe(true);
        const rebuilt = yield* h.c.build;
        expect(
          (yield* rebuilt.access("C", true, targetSession, {
            type: "approve",
            request: h.request,
            expectedEntryId: "B",
            policy,
          })).ok,
        ).toBe(false);
        expect((yield* entry.execute("B", entrySession, input, h.dispatch)).ok).toBe(false);
        expect(h.c.reads).toHaveLength(1);
      }),
    ),
  );
  it.live("executes a signed rename once and rejects its replay after target reconstruction", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* setup;
        const result = yield* h.entry.execute("B", entrySession, h.input, h.dispatch);
        expect(result).toEqual({
          ok: true,
          projects: [{ id: projectId, title: "Renamed" }],
          nextCursor: null,
          error: null,
        });
        expect(h.c.writes).toHaveLength(1);
        expect(h.c.writes[0]).toMatchObject({ projectId, title: "Renamed" });
        expect(h.responses).toHaveLength(1);
        const packet = h.packets[0];
        if (!packet) throw new Error("no packet dispatched");
        const rebuilt = yield* h.c.build;
        expect((yield* Effect.result(rebuilt.receive("C", "B", packet)))._tag).toBe("Failure");
        expect(h.c.writes).toHaveLength(1);
        const listed = yield* h.entry.execute(
          "B",
          entrySession,
          {
            grantId: h.grantId,
            operation: { type: "list", cursor: 0 },
          },
          h.dispatch,
        );
        expect(listed).toEqual({
          ok: true,
          projects: [{ id: projectId, title: "Original" }],
          nextCursor: null,
          error: null,
        });
      }),
    ),
  );

  it.live("fails closed if the target cannot persist the nonce", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* setup;
        h.c.setFailSave(true);
        const result = yield* h.entry.execute("B", entrySession, h.input, h.dispatch);
        expect(result.ok).toBe(false);
        expect(h.c.writes).toHaveLength(0);
        const packet = h.packets[0];
        if (!packet) throw new Error("no packet dispatched");
        h.c.setFailSave(false);
        yield* h.target.receive("C", "B", packet);
        expect(h.c.writes).toHaveLength(1);
      }),
    ),
  );

  it.live("rechecks the approving session, its scopes, and the entry session binding", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* setup;
        const deniedOther = yield* h.entry.execute("B", otherSession, h.input, h.dispatch);
        expect(deniedOther.ok).toBe(false);
        expect(h.packets).toHaveLength(0);
        const original = session(targetSession);
        for (const changed of [
          { ...original, revokedAt: DateTime.makeUnsafe("2021-01-01T00:00:00Z") },
          { ...original, scopes: [AuthOrchestrationReadScope] },
          { ...original, method: "bearer-access-token" as const },
        ]) {
          h.c.sessions.set(targetSession, changed);
          expect((yield* h.entry.execute("B", entrySession, h.input, h.dispatch)).ok).toBe(false);
        }
        h.c.sessions.delete(targetSession);
        h.c.sessions.set(otherSession, session(otherSession));
        expect((yield* h.entry.execute("B", entrySession, h.input, h.dispatch)).ok).toBe(false);
        expect(h.c.writes).toHaveLength(0);
      }),
    ),
  );

  it.live("revocation prevents old requests and approvals from resurrecting access", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* setup;
        expect(
          (yield* h.target.access("C", true, targetSession, { type: "revoke", grantId: h.grantId }))
            .ok,
        ).toBe(true);
        const rebuilt = yield* h.c.build;
        expect(
          (yield* rebuilt.access("C", true, targetSession, {
            type: "approve",
            request: h.request,
            expectedEntryId: "B",
          })).ok,
        ).toBe(false);
        expect(
          (yield* h.entry.access("B", true, entrySession, {
            type: "activate",
            requestId: h.grantId,
            approval: h.approval,
          })).ok,
        ).toBe(true);
        expect((yield* h.entry.execute("B", entrySession, h.input, h.dispatch)).ok).toBe(false);
        expect(h.c.writes).toHaveLength(0);
      }),
    ),
  );

  it.live("requires browser cookies for access on both machines", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* setup;
        h.b.sessions.set(otherSession, { ...session(otherSession), method: "dpop-access-token" });
        expect(
          (yield* h.entry.access("B", true, otherSession, { type: "request", targetId: "C" })).ok,
        ).toBe(false);
        h.c.sessions.set(targetSession, {
          ...session(targetSession),
          method: "bearer-access-token",
        });
        expect((yield* h.target.access("C", true, targetSession, { type: "list" })).ok).toBe(false);
        expect((yield* h.entry.execute("B", entrySession, h.input, h.dispatch)).ok).toBe(false);
        expect(h.c.writes).toHaveLength(0);
      }),
    ),
  );
});

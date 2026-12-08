// @effect-diagnostics nodeBuiltinImport:off -- Native command receipts require a stable namespace per delegation.
import * as NodeCrypto from "node:crypto";
import {
  AuthStandardClientScopes,
  AuthSessionId,
  CommandId,
  ProjectId,
  PersonalNetworkProxyPolicy,
  personalNetworkOperationScopes,
  type AuthEnvironmentScope,
  type PersonalNetworkWebAccessInput,
  type PersonalNetworkWebAccessResult,
  type PersonalNetworkWebProjectsInput,
  type PersonalNetworkWebProjectsResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Sessions from "../persistence/AuthSessions.ts";
import * as Projects from "../project/ProjectService.ts";
import { ProxyResources } from "./proxyResources.ts";
import {
  approveWebRequest,
  checkWebApproval,
  checkWebCall,
  checkWebResult,
  createWebRequest,
  signWebCall,
  signWebResult,
  webCallGrantId,
  webRequestInfo,
  type WebOperation,
  type WebReply,
} from "./webGrant.ts";

const KEY = "personal-network-web-grants-v1";
const Grant = Schema.Struct({
  id: Schema.String,
  entryId: Schema.String,
  targetId: Schema.String,
  session: AuthSessionId,
  state: Schema.Literals(["pending", "active", "approved"]),
  request: Schema.String,
  approval: Schema.NullOr(Schema.String),
  privateKey: Schema.String,
  expiresAt: Schema.Int,
  managed: Schema.optionalKey(Schema.Boolean),
  policy: Schema.optionalKey(PersonalNetworkProxyPolicy),
});
type Grant = typeof Grant.Type;
const Vault = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    grants: Schema.Array(Grant).check(Schema.isMaxLength(64)),
    used: Schema.Array(Schema.Struct({ key: Schema.String, until: Schema.Int })).check(
      Schema.isMaxLength(2048),
    ),
  }),
);
type Vault = typeof Vault.Type;
const encode = Schema.encodeEffect(Vault);
const decode = Schema.decodeUnknownEffect(Vault);
const reject = (message: string) => Effect.fail(message);
const invalid = "Invalid, expired, or mismatched browser authorization.";
const proof = <A>(fn: () => A) => Effect.try({ try: fn, catch: () => invalid });
const denied = (error: string): WebReply => ({ ok: false, projects: [], nextCursor: null, error });
const failedAccess = (error: string): PersonalNetworkWebAccessResult => ({
  ok: false,
  error,
  bundle: null,
  grants: [],
});
const projectView = (p: { id: string; title: string }) => ({ id: p.id, title: p.title });
type Dispatch = (target: string, packet: string) => Promise<string>;

const make = Effect.gen(function* () {
  const secrets = yield* Secrets.ServerSecretStore;
  const sessions = yield* Sessions.AuthSessionRepository;
  const projects = yield* Projects.ProjectService;
  const resources = yield* ProxyResources;
  const platform = yield* HostProcess.Platform;
  const mutex = yield* Semaphore.make(1);
  const locked = mutex.withPermits(1);
  const load = Effect.fn("WebProjectBridge.load")(function* (now: number) {
    const data = yield* secrets
      .get(KEY)
      .pipe(Effect.mapError(() => "Could not read saved browser access."));
    if (Option.isNone(data)) return { version: 1, grants: [], used: [] } satisfies Vault;
    if (data.value.length > 2 * 1024 * 1024) return yield* reject("Invalid saved browser access.");
    const state = yield* decode(new TextDecoder().decode(data.value)).pipe(
      Effect.mapError(() => "Invalid saved browser access."),
    );
    return {
      ...state,
      grants: state.grants.filter((g) => g.expiresAt > now),
      used: state.used.filter((r) => r.until > now),
    };
  });
  const save = (state: Vault) =>
    encode(state).pipe(
      Effect.flatMap((text) => secrets.set(KEY, new TextEncoder().encode(text))),
      Effect.mapError(() => "Could not save browser access. No new operation was admitted."),
    );
  const authorize = Effect.fn("WebProjectBridge.authorize")(function* (
    id: AuthSessionId,
    scopes: readonly AuthEnvironmentScope[],
    now: number,
  ) {
    const row = yield* sessions
      .getById({ sessionId: id })
      .pipe(Effect.mapError(() => "Could not verify the paired browser session."));
    if (
      Option.isNone(row) ||
      row.value.method !== "browser-session-cookie" ||
      row.value.revokedAt !== null ||
      row.value.expiresAt.epochMilliseconds <= now ||
      !scopes.every((s) => row.value.scopes.includes(s))
    )
      return yield* reject(
        "A current paired browser session with the required permissions is necessary.",
      );
  });
  const replace = (vault: Vault, row: Grant) => ({
    ...vault,
    grants: [...vault.grants.filter((g) => g.id !== row.id), row],
  });
  const access = Effect.fn("WebProjectBridge.access")(
    function* (
      id: string,
      enabled: boolean,
      session: AuthSessionId,
      input: PersonalNetworkWebAccessInput,
    ) {
      const now = yield* Clock.currentTimeMillis;
      yield* authorize(session, AuthStandardClientScopes, now);
      let vault: Vault = yield* load(now);
      let bundle: string | null = null;
      if (input.type !== "list" && input.type !== "revoke" && !enabled)
        return yield* reject("Enable the enrolled personal network first.");
      if (input.type === "request") {
        if (input.targetId === id) return yield* reject("Choose another machine.");
        const previous = vault.grants.find(
          (g) =>
            g.state === "pending" &&
            g.entryId === id &&
            g.targetId === input.targetId &&
            Boolean(g.managed) === Boolean(input.managed) &&
            g.session === session,
        );
        if (previous) bundle = previous.request;
        else {
          if (vault.grants.length >= 64) return yield* reject("Too many active browser grants.");
          const next = yield* proof(() => createWebRequest(id, input.targetId, now, input.managed));
          const info = yield* proof(() => webRequestInfo(next.request));
          vault = replace(vault, { ...next, ...info, state: "pending", session, approval: null });
          bundle = next.request;
        }
      } else if (input.type === "approve") {
        const info = yield* proof(() => webRequestInfo(input.request));
        if (
          info.targetId !== id ||
          info.managed !== (input.policy !== undefined) ||
          info.entryId === id ||
          info.entryId !== input.expectedEntryId ||
          info.expiresAt <= now ||
          vault.used.some((r) => r.key === `revoked:${info.id}`)
        )
          return yield* reject(invalid);
        if (input.policy) {
          if (input.policy.permissions.includes("files.read") && platform !== "linux")
            return yield* reject("Project text file access is not supported on this target.");
          const project = yield* projects
            .getById(ProjectId.make(input.policy.projectId))
            .pipe(Effect.mapError(() => "Could not verify the target project."));
          if (Option.isNone(project) || project.value.deletedAt !== null)
            return yield* reject("Choose an existing project on this target.");
        }
        const previous = vault.grants.find((g) => g.id === info.id);
        if (previous) {
          if (
            previous.state !== "approved" ||
            previous.request !== input.request ||
            previous.session !== session ||
            (input.policy &&
              (previous.policy?.projectId !== input.policy.projectId ||
                previous.policy.permissions.length !== input.policy.permissions.length ||
                !input.policy.permissions.every((p) => previous.policy?.permissions.includes(p))))
          )
            return yield* reject(invalid);
          bundle = previous.approval;
        } else {
          if (vault.grants.length >= 64) return yield* reject("Too many active browser grants.");
          const next = yield* proof(() => approveWebRequest(input.request, id, now, input.policy));
          vault = replace(vault, {
            ...next,
            targetId: id,
            state: "approved",
            session,
            managed: info.managed,
            ...(input.policy && { policy: input.policy }),
          });
          bundle = next.approval;
        }
      } else if (input.type === "activate") {
        const g = vault.grants.find(
          (g) => g.id === input.requestId && g.entryId === id && g.session === session,
        );
        if (!g || g.state === "approved" || (g.state === "active" && g.approval !== input.approval))
          return yield* reject(invalid);
        const { expiresAt, policy } = yield* proof(() =>
          checkWebApproval(g.request, input.approval, now),
        );
        vault = replace(vault, {
          ...g,
          state: "active",
          approval: input.approval,
          expiresAt,
          ...(policy && { policy }),
        });
      } else if (input.type === "revoke") {
        const g = vault.grants.find((g) => g.id === input.grantId);
        if (
          !g ||
          (g.state === "approved" ? g.targetId !== id : g.session !== session || g.entryId !== id)
        )
          return yield* reject(invalid);
        const { expiresAt } = yield* proof(() => webRequestInfo(g.request));
        vault = {
          ...vault,
          grants: vault.grants.filter((r) => r.id !== g.id),
          used:
            expiresAt > now
              ? [...vault.used, { key: `revoked:${g.id}`, until: expiresAt }]
              : vault.used,
        };
      }
      if (input.type !== "list") yield* save(vault);
      const grants = vault.grants
        .filter((g) =>
          g.state === "approved" ? g.targetId === id : g.entryId === id && g.session === session,
        )
        .map(({ id, entryId, targetId, state, expiresAt, managed, policy }) => ({
          id,
          entryId,
          targetId,
          state,
          expiresAt,
          ...(managed && { managed }),
          ...(policy && { policy }),
        }));
      return { ok: true, error: null, bundle, grants } satisfies PersonalNetworkWebAccessResult;
    },
    Effect.uninterruptible,
    locked,
    Effect.catch((error) => Effect.succeed(failedAccess(error))),
  );

  const projection = Effect.fn("WebProjectBridge.projectOperation")(
    function* (grantId: string, op: WebOperation) {
      if (op.type === "files.read" || op.type === "sessions.list" || op.type === "terminals.list")
        return yield* resources.read(op);
      if (op.type === "list") {
        const page = yield* projects.listPage({ cursor: op.cursor, limit: 8 });
        return {
          ok: true,
          projects: page.projects.map(projectView),
          nextCursor: page.nextCursor,
          error: null,
        };
      }
      const id = ProjectId.make(op.projectId);
      if (op.type === "read") {
        const p = yield* projects.getById(id);
        return Option.isNone(p)
          ? denied("Project not found.")
          : { ok: true, projects: [projectView(p.value)], nextCursor: null, error: null };
      }
      const digest = NodeCrypto.createHash("sha256")
        .update(grantId)
        .update("\0")
        .update(op.commandId)
        .digest("hex");
      const p = yield* projects.update({
        projectId: id,
        title: op.title,
        commandId: CommandId.make(`pn-web:${digest}`),
      });
      return { ok: true, projects: [projectView(p)], nextCursor: null, error: null };
    },
    Effect.orElseSucceed(() => denied("The target could not complete the project operation.")),
  );

  // Reserve on disk before execution. A lost response or restart must not re-admit the signed packet.
  const receive = Effect.fn("WebProjectBridge.receive")(function* (
    id: string,
    source: string,
    packet: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const hint = yield* proof(() => webCallGrantId(packet));
    const vault = yield* load(now);
    const g = vault.grants.find(
      (r) => r.id === hint && r.state === "approved" && r.targetId === id && r.entryId === source,
    );
    if (!g?.approval) return yield* reject(invalid);
    const approval = g.approval;
    const call = yield* proof(() => checkWebCall(packet, g.request, approval, source, id, now));
    yield* authorize(g.session, personalNetworkOperationScopes(call.op), now);
    const replay = `${g.id}:${call.nonce}`;
    if (vault.used.length >= 1984 || vault.used.some((r) => r.key === replay))
      return yield* reject(invalid);
    yield* save({ ...vault, used: [...vault.used, { key: replay, until: call.expiresAt }] });
    const result = yield* projection(g.id, call.op);
    return yield* proof(() => signWebResult(packet, g.privateKey, result));
  }, locked);
  const ready = Effect.fn("WebProjectBridge.ready")(function* (
    id: string,
    session: AuthSessionId,
    input: PersonalNetworkWebProjectsInput,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* authorize(session, personalNetworkOperationScopes(input.operation), now);
    const vault = yield* load(now);
    const grant = vault.grants.find(
      (g) =>
        g.id === input.grantId && g.state === "active" && g.entryId === id && g.session === session,
    );
    if (!grant?.approval) return yield* reject(invalid);
    return { ...grant, approval: grant.approval, now };
  }, locked);
  const execute = Effect.fn("WebProjectBridge.execute")(
    function* (
      id: string,
      session: AuthSessionId,
      input: PersonalNetworkWebProjectsInput,
      dispatch: Dispatch,
    ) {
      const grant = yield* ready(id, session, input);
      const packet = yield* proof(() =>
        signWebCall(grant.request, grant.approval, grant.privateKey, input.operation, grant.now),
      );
      const response = yield* Effect.tryPromise({
        try: () => dispatch(grant.targetId, packet),
        catch: () =>
          "Target offline or access refused; verify the target state before retrying a write.",
      });
      const current = yield* ready(id, session, input);
      if (current.approval !== grant.approval) return yield* reject(invalid);
      return yield* proof(() => checkWebResult(packet, response, grant.approval));
    },
    Effect.catch((error) => Effect.succeed(denied(error))),
  );
  return { access, receive, execute };
});

export class WebProjectBridge extends Context.Service<
  WebProjectBridge,
  Effect.Success<typeof make>
>()("work-hub/personalNetwork/webBridge/WebProjectBridge") {}
export const layer = Layer.effect(WebProjectBridge, make);
export const accessOffline = (): PersonalNetworkWebAccessResult =>
  failedAccess("Browser access requires an enrolled personal network.");
export const projectsOffline = (): PersonalNetworkWebProjectsResult =>
  denied("Personal network unavailable.");

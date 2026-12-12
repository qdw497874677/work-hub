import {
  SharedResourceAdminCommand,
  SharedResourceError,
  SharedResourceProjectCommand,
  type SharedResourceCatalog,
  type SharedResourcePin,
  type SharedResourceProject,
  type SharedResourceTarget,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

type Actor = {
  readonly sessionId: string;
  readonly admin: boolean;
  readonly settingsWrite: boolean;
};
type Resolved = ReadonlyArray<{
  readonly assetId: string;
  readonly name: string;
  readonly kind: "skill" | "instruction";
  readonly version: number;
  readonly body: string;
}>;
type ProjectRow = {
  readonly revision: number;
  readonly list_id: string | null;
  readonly pins: string;
};
type ListRow = {
  readonly id: string;
  readonly name: string;
  readonly revision: number;
  readonly pins: string;
};

const isSharedResourceError = Schema.is(SharedResourceError);
const isAdminCommand = Schema.is(SharedResourceAdminCommand);
const isProjectCommand = Schema.is(SharedResourceProjectCommand);
const MAX_PINNED_BODY_JSON_BYTES = 256 * 1024;

export class SharedResourceRegistry extends Context.Service<
  SharedResourceRegistry,
  {
    readonly catalog: (actor: Actor) => Effect.Effect<SharedResourceCatalog, SharedResourceError>;
    readonly preview: (
      actor: Actor,
      assetId: string,
      version: number,
    ) => Effect.Effect<{ readonly body: string }, SharedResourceError>;
    readonly peerCatalog: () => Effect.Effect<SharedResourceCatalog, SharedResourceError>;
    readonly peerRevision: () => Effect.Effect<number, SharedResourceError>;
    readonly peerPreview: (
      assetId: string,
      version: number,
    ) => Effect.Effect<{ readonly body: string }, SharedResourceError>;
    readonly peerProject: (
      target: SharedResourceTarget,
    ) => Effect.Effect<SharedResourceProject, SharedResourceError>;
    readonly peerEditProject: (
      target: SharedResourceTarget,
      command: SharedResourceProjectCommand,
    ) => Effect.Effect<SharedResourceProject, SharedResourceError>;
    readonly peerResolve: (
      target: SharedResourceTarget,
    ) => Effect.Effect<
      { readonly project: SharedResourceProject; readonly items: Resolved },
      SharedResourceError
    >;
    readonly projectAccess: (
      actor: Actor,
      target: SharedResourceTarget,
    ) => Effect.Effect<
      { readonly canRead: boolean; readonly canEdit: boolean },
      SharedResourceError
    >;
    readonly project: (
      actor: Actor,
      target: SharedResourceTarget,
    ) => Effect.Effect<SharedResourceProject, SharedResourceError>;
    readonly administer: (
      actor: Actor,
      command: SharedResourceAdminCommand,
    ) => Effect.Effect<SharedResourceCatalog, SharedResourceError>;
    readonly editProject: (
      actor: Actor,
      target: SharedResourceTarget,
      command: SharedResourceProjectCommand,
    ) => Effect.Effect<SharedResourceProject, SharedResourceError>;
    readonly resolve: (
      target: SharedResourceTarget,
    ) => Effect.Effect<Resolved, SharedResourceError>;
  }
>()("work-hub/sharedResources/Registry/SharedResourceRegistry") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const unavailable = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((error) =>
        isSharedResourceError(error)
          ? error
          : new SharedResourceError({
              reason: "unavailable",
              detail: "Shared resource storage is unavailable.",
            }),
      ),
    );
  const forbidden = () =>
    new SharedResourceError({ reason: "forbidden", detail: "Permission denied." });
  const conflict = () =>
    new SharedResourceError({ reason: "conflict", detail: "Revision conflict." });
  const missing = () =>
    new SharedResourceError({ reason: "not-found", detail: "Resource not found." });
  const invalid = () =>
    new SharedResourceError({ reason: "invalid", detail: "Invalid resource command." });
  const storedPins = Schema.Array(
    Schema.Struct({
      assetId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/)),
      version: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 })),
    }),
  ).check(Schema.isMaxLength(32));
  const pinsJson = Schema.fromJsonString(storedPins);
  const decodePins = Effect.fnUntraced(function* (value: string) {
    const pins = yield* Schema.decodeEffect(pinsJson)(value).pipe(
      Effect.mapError(
        () =>
          new SharedResourceError({
            reason: "unavailable",
            detail: "Shared resource storage is unavailable.",
          }),
      ),
    );
    if (new Set(pins.map((pin) => pin.assetId)).size !== pins.length)
      return yield* new SharedResourceError({
        reason: "unavailable",
        detail: "Shared resource storage is unavailable.",
      });
    return pins;
  });
  const encodePins = Schema.encodeEffect(pinsJson);

  const getList = Effect.fnUntraced(function* (id: string) {
    const [row] =
      yield* sql<ListRow>`SELECT id, name, revision, pins FROM shared_resource_lists WHERE id = ${id}`;
    if (!row) return yield* missing();
    return row;
  });
  const getProject = Effect.fnUntraced(function* (target: SharedResourceTarget) {
    const [row] =
      yield* sql<ProjectRow>`SELECT revision, list_id, pins FROM shared_resource_projects WHERE environment_id = ${target.environmentId} AND project_id = ${target.projectId}`;
    return row ?? { revision: 0, list_id: null, pins: "[]" };
  });
  const canProject = Effect.fnUntraced(function* (actor: Actor, target: SharedResourceTarget) {
    if (actor.admin) return true;
    const rows =
      yield* sql`SELECT 1 FROM shared_resource_project_grants WHERE session_id = ${actor.sessionId} AND environment_id = ${target.environmentId} AND project_id = ${target.projectId}`;
    return rows.length > 0;
  });
  const canList = Effect.fnUntraced(function* (actor: Actor, id: string) {
    if (actor.admin) return true;
    const rows =
      yield* sql`SELECT 1 FROM shared_resource_list_grants WHERE session_id = ${actor.sessionId} AND list_id = ${id}`;
    return rows.length > 0;
  });
  const validatePins = Effect.fnUntraced(function* (
    pins: readonly SharedResourcePin[],
    requireActive = true,
  ) {
    const seen = new Set<string>();
    for (const pin of pins) {
      if (pin.version === 0 || seen.has(pin.assetId)) return yield* invalid();
      seen.add(pin.assetId);
    }
    const encoded = yield* encodePins(pins);
    const [row] = yield* sql<{
      count: number;
      bytes: number;
    }>`SELECT COUNT(*) AS count, COALESCE(SUM(CASE WHEN v.revoked = 0 THEN length(CAST(json_quote(v.body) AS BLOB)) ELSE 0 END), 0) AS bytes FROM json_each(${encoded}) p JOIN shared_resource_versions v ON v.asset_id = json_extract(p.value, '$.assetId') AND v.version = json_extract(p.value, '$.version') AND (v.revoked = 0 OR ${requireActive ? 0 : 1} = 1)`;
    if (row?.count !== pins.length) return yield* invalid();
    if (row.bytes > MAX_PINNED_BODY_JSON_BYTES)
      return yield* new SharedResourceError({
        reason: "invalid",
        detail:
          "Pinned resource bodies exceed the 256 KiB encoded limit. Remove pins or publish smaller versions.",
      });
  });
  const bumpPeerRevision = Effect.fnUntraced(function* () {
    const rows =
      yield* sql`UPDATE shared_resource_authority_revision SET revision = revision + 1 WHERE singleton = 1 AND revision < 9007199254740991 RETURNING revision`;
    if (rows.length !== 1)
      return yield* new SharedResourceError({
        reason: "unavailable",
        detail: "Shared resource authority revision is unavailable.",
      });
  });
  const readProject = Effect.fnUntraced(function* (target: SharedResourceTarget, canEdit: boolean) {
    const row = yield* getProject(target);
    const list = row.list_id === null ? null : yield* getList(row.list_id);
    return {
      target,
      revision: row.revision,
      listId: row.list_id,
      listRevision: list?.revision ?? 0,
      pins: yield* decodePins(list?.pins ?? row.pins),
      canEdit,
    };
  });
  const readCatalog = Effect.fnUntraced(function* (actor: Actor | undefined) {
    const assets = yield* sql<{
      id: string;
      name: string;
      kind: "skill" | "instruction";
    }>`SELECT id, name, kind FROM shared_resource_assets ORDER BY id`;
    const versions = yield* sql<{
      asset_id: string;
      version: number;
      revoked: number;
    }>`SELECT asset_id, version, revoked FROM shared_resource_versions ORDER BY version`;
    const lists =
      yield* sql<ListRow>`SELECT id, name, revision, pins FROM shared_resource_lists ORDER BY id`;
    const versionUsage = actor?.admin
      ? yield* sql<{
          asset_id: string;
          version: number;
          environmentId: string;
          projectId: string;
        }>`SELECT json_extract(p.value, '$.assetId') AS asset_id, json_extract(p.value, '$.version') AS version, project.environment_id AS environmentId, project.project_id AS projectId FROM shared_resource_projects project LEFT JOIN shared_resource_lists list ON list.id = project.list_id JOIN json_each(CASE WHEN project.list_id IS NULL THEN project.pins ELSE list.pins END) p ORDER BY project.environment_id, project.project_id`
      : [];
    const grants =
      actor && !actor.admin
        ? yield* sql<{
            list_id: string;
          }>`SELECT list_id FROM shared_resource_list_grants WHERE session_id = ${actor.sessionId}`
        : [];
    const maintained = new Set(grants.map((grant) => grant.list_id));
    const bindings = actor?.admin
      ? yield* sql<{
          list_id: string;
          environmentId: string;
          projectId: string;
        }>`SELECT list_id, environment_id AS environmentId, project_id AS projectId FROM shared_resource_projects WHERE list_id IS NOT NULL ORDER BY environment_id, project_id`
      : actor
        ? yield* sql<{
            list_id: string;
            environmentId: string;
            projectId: string;
          }>`SELECT p.list_id, p.environment_id AS environmentId, p.project_id AS projectId FROM shared_resource_projects p JOIN shared_resource_list_grants g ON g.list_id = p.list_id WHERE g.session_id = ${actor.sessionId} ORDER BY p.environment_id, p.project_id`
        : [];
    const output: SharedResourceCatalog["lists"][number][] = [];
    for (const list of lists) {
      const maintain = !!actor && (actor.admin || maintained.has(list.id));
      const usage = maintain
        ? bindings
            .filter((binding) => binding.list_id === list.id)
            .map(({ environmentId, projectId }) => ({ environmentId, projectId }))
        : [];
      output.push({
        id: list.id,
        name: list.name,
        revision: list.revision,
        pins: yield* decodePins(list.pins),
        canMaintain: maintain && !!actor?.settingsWrite,
        usage,
      });
    }
    return {
      canAdmin: !!actor?.admin && actor.settingsWrite,
      canGrantLocalProjects: !!actor?.admin && actor.settingsWrite,
      assets: assets.map((asset) => ({
        ...asset,
        versions: versions
          .filter((version) => version.asset_id === asset.id)
          .map((version) => ({
            version: version.version,
            revoked: !!version.revoked,
            ...(actor?.admin
              ? {
                  usage: versionUsage
                    .filter((use) => use.asset_id === asset.id && use.version === version.version)
                    .map(({ environmentId, projectId }) => ({ environmentId, projectId })),
                }
              : {}),
          })),
      })),
      lists: output,
    };
  });
  const catalog = Effect.fn("SharedResourceRegistry.catalog")(function* (actor: Actor) {
    return yield* unavailable(sql.withTransaction(readCatalog(actor)));
  });
  const project = Effect.fn("SharedResourceRegistry.project")(function* (
    actor: Actor,
    target: SharedResourceTarget,
  ) {
    return yield* unavailable(
      sql.withTransaction(
        Effect.gen(function* () {
          if (!(yield* canProject(actor, target))) return yield* forbidden();
          return yield* readProject(target, actor.settingsWrite);
        }),
      ),
    );
  });
  const readPreview = Effect.fnUntraced(function* (
    assetId: string,
    version: number,
    admin: boolean,
  ) {
    const [row] = yield* sql<{
      body: string;
    }>`SELECT body FROM shared_resource_versions WHERE asset_id = ${assetId} AND version = ${version} AND (revoked = 0 OR ${admin ? 1 : 0} = 1)`;
    if (!row) return yield* missing();
    return row;
  });
  const preview = Effect.fn("SharedResourceRegistry.preview")(
    (actor: Actor, assetId: string, version: number) =>
      unavailable(readPreview(assetId, version, actor.admin)),
  );
  const peerCatalog = Effect.fn("SharedResourceRegistry.peerCatalog")(() =>
    unavailable(sql.withTransaction(readCatalog(undefined))),
  );
  const peerRevision = Effect.fn("SharedResourceRegistry.peerRevision")(() =>
    unavailable(
      Effect.gen(function* () {
        const [row] = yield* sql<{
          revision: number;
        }>`SELECT revision FROM shared_resource_authority_revision WHERE singleton = 1`;
        if (!row || !Number.isSafeInteger(row.revision) || row.revision < 0)
          return yield* new SharedResourceError({
            reason: "unavailable",
            detail: "Shared resource authority revision is unavailable.",
          });
        return row.revision;
      }),
    ),
  );
  const peerPreview = Effect.fn("SharedResourceRegistry.peerPreview")(
    (assetId: string, version: number) => unavailable(readPreview(assetId, version, false)),
  );
  const peerProject = Effect.fn("SharedResourceRegistry.peerProject")(
    (target: SharedResourceTarget) => unavailable(sql.withTransaction(readProject(target, false))),
  );
  const projectAccess = Effect.fn("SharedResourceRegistry.projectAccess")(function* (
    actor: Actor,
    target: SharedResourceTarget,
  ) {
    return yield* unavailable(
      Effect.gen(function* () {
        const canRead = yield* canProject(actor, target);
        return { canRead, canEdit: canRead && actor.settingsWrite };
      }),
    );
  });
  const administer = Effect.fn("SharedResourceRegistry.administer")(function* (
    actor: Actor,
    command: SharedResourceAdminCommand,
  ) {
    return yield* unavailable(
      sql.withTransaction(
        Effect.gen(function* () {
          if (!isAdminCommand(command)) return yield* invalid();
          if (
            !actor.settingsWrite ||
            (!actor.admin &&
              (command.type !== "updateList" || !(yield* canList(actor, command.listId))))
          )
            return yield* forbidden();
          switch (command.type) {
            case "publish": {
              const [asset] = yield* sql<{
                name: string;
                kind: string;
              }>`SELECT name, kind FROM shared_resource_assets WHERE id = ${command.assetId}`;
              const [latest] = yield* sql<{
                version: number;
              }>`SELECT COALESCE(MAX(version), 0) AS version FROM shared_resource_versions WHERE asset_id = ${command.assetId}`;
              if ((latest?.version ?? 0) !== command.expectedVersion) return yield* conflict();
              if (command.expectedVersion === 2_147_483_647) return yield* invalid();
              if (asset && (asset.name !== command.name || asset.kind !== command.kind))
                return yield* invalid();
              if (!asset)
                yield* sql`INSERT INTO shared_resource_assets (id, name, kind) VALUES (${command.assetId}, ${command.name}, ${command.kind})`;
              yield* sql`INSERT INTO shared_resource_versions (asset_id, version, body) VALUES (${command.assetId}, ${command.expectedVersion + 1}, ${command.body})`;
              break;
            }
            case "revoke": {
              const rows =
                yield* sql`UPDATE shared_resource_versions SET revoked = 1 WHERE asset_id = ${command.assetId} AND version = ${command.version} RETURNING version`;
              if (!rows.length) return yield* missing();
              break;
            }
            case "createList": {
              const existing =
                yield* sql`SELECT 1 FROM shared_resource_lists WHERE id = ${command.listId}`;
              if (existing.length) return yield* conflict();
              yield* validatePins(command.pins);
              const pins = yield* encodePins(command.pins);
              yield* sql`INSERT INTO shared_resource_lists (id, name, revision, pins) VALUES (${command.listId}, ${command.name}, 0, ${pins})`;
              break;
            }
            case "updateList": {
              const list = yield* getList(command.listId);
              if (list.revision !== command.expectedRevision) return yield* conflict();
              if (list.revision === 2_147_483_647) return yield* invalid();
              yield* validatePins(command.pins);
              const pins = yield* encodePins(command.pins);
              yield* sql`UPDATE shared_resource_lists SET revision = revision + 1, pins = ${pins} WHERE id = ${command.listId}`;
              break;
            }
            case "grantProject":
            case "grantList": {
              if (command.type === "grantList") yield* getList(command.listId);
              if (command.allow) {
                const now = DateTime.formatIso(yield* DateTime.now);
                const recipients =
                  yield* sql`SELECT 1 FROM auth_sessions WHERE session_id = ${command.sessionId} AND subject IN ('one-time-token', 'cloud-connect', 'reusable-dev-token', 'administrative-bootstrap', 'desktop-bootstrap') AND revoked_at IS NULL AND expires_at > ${now}`;
                if (!recipients.length) return yield* invalid();
              }
              if (command.type === "grantProject") {
                if (command.allow)
                  yield* sql`INSERT OR IGNORE INTO shared_resource_project_grants VALUES (${command.sessionId}, ${command.target.environmentId}, ${command.target.projectId})`;
                else
                  yield* sql`DELETE FROM shared_resource_project_grants WHERE session_id = ${command.sessionId} AND environment_id = ${command.target.environmentId} AND project_id = ${command.target.projectId}`;
              } else {
                if (command.allow)
                  yield* sql`INSERT OR IGNORE INTO shared_resource_list_grants VALUES (${command.sessionId}, ${command.listId})`;
                else
                  yield* sql`DELETE FROM shared_resource_list_grants WHERE session_id = ${command.sessionId} AND list_id = ${command.listId}`;
              }
              break;
            }
          }
          if (command.type !== "grantList" && command.type !== "grantProject")
            yield* bumpPeerRevision();
          return yield* readCatalog(actor);
        }),
      ),
    );
  });
  const writeProject = Effect.fnUntraced(function* (
    target: SharedResourceTarget,
    command: SharedResourceProjectCommand,
    canEdit: boolean,
  ) {
    if (!isProjectCommand(command)) return yield* invalid();
    const row = yield* getProject(target);
    if (row.revision !== command.expectedRevision) return yield* conflict();
    if (row.revision === 2_147_483_647) return yield* invalid();
    let listId: string | null = null;
    let pins: readonly SharedResourcePin[];
    switch (command.type) {
      case "setPins":
        if (row.list_id !== null) return yield* invalid();
        pins = command.pins;
        yield* validatePins(pins);
        break;
      case "bind": {
        const previousList = row.list_id === null ? null : yield* getList(row.list_id);
        if ((previousList?.revision ?? 0) !== command.expectedPreviousListRevision)
          return yield* conflict();
        const list = yield* getList(command.listId);
        if (list.revision !== command.expectedListRevision) return yield* conflict();
        yield* validatePins(yield* decodePins(list.pins));
        pins = [];
        listId = list.id;
        break;
      }
      case "detach": {
        if (row.list_id === null) return yield* invalid();
        const list = yield* getList(row.list_id);
        if (list.revision !== command.expectedListRevision) return yield* conflict();
        pins = yield* decodePins(list.pins);
        yield* validatePins(pins, false);
        break;
      }
    }
    const encoded = yield* encodePins(pins);
    yield* sql`INSERT INTO shared_resource_projects (environment_id, project_id, revision, list_id, pins) VALUES (${target.environmentId}, ${target.projectId}, ${row.revision + 1}, ${listId}, ${encoded}) ON CONFLICT (environment_id, project_id) DO UPDATE SET revision = excluded.revision, list_id = excluded.list_id, pins = excluded.pins`;
    yield* bumpPeerRevision();
    return yield* readProject(target, canEdit);
  });
  const editProject = Effect.fn("SharedResourceRegistry.editProject")(function* (
    actor: Actor,
    target: SharedResourceTarget,
    command: SharedResourceProjectCommand,
  ) {
    return yield* unavailable(
      sql.withTransaction(
        Effect.gen(function* () {
          if (!actor.settingsWrite || !(yield* canProject(actor, target)))
            return yield* forbidden();
          return yield* writeProject(target, command, true);
        }),
      ),
    );
  });
  const peerEditProject = Effect.fn("SharedResourceRegistry.peerEditProject")(
    (target: SharedResourceTarget, command: SharedResourceProjectCommand) =>
      unavailable(sql.withTransaction(writeProject(target, command, false))),
  );
  // Callers resolve at most 32 pins in one SQLite query, preserving their order.
  const readResolved = Effect.fnUntraced(function* (pins: readonly SharedResourcePin[]) {
    const encoded = yield* encodePins(pins);
    return yield* sql<Resolved[number]>`
        SELECT a.id AS assetId, a.name, a.kind, v.version, v.body
        FROM json_each(${encoded}) p
        JOIN shared_resource_assets a ON a.id = json_extract(p.value, '$.assetId')
        JOIN shared_resource_versions v ON v.asset_id = a.id AND v.version = json_extract(p.value, '$.version')
        WHERE v.revoked = 0 ORDER BY CAST(p.key AS INTEGER)
      `;
  });
  const resolve = Effect.fn("SharedResourceRegistry.resolve")((target: SharedResourceTarget) =>
    unavailable(
      sql.withTransaction(
        Effect.gen(function* () {
          const project = yield* readProject(target, false);
          yield* validatePins(project.pins, false);
          return yield* readResolved(project.pins);
        }),
      ),
    ),
  );
  const peerResolve = Effect.fn("SharedResourceRegistry.peerResolve")(
    (target: SharedResourceTarget) =>
      unavailable(
        sql.withTransaction(
          Effect.gen(function* () {
            const project = yield* readProject(target, false);
            yield* validatePins(project.pins, false);
            return { project, items: yield* readResolved(project.pins) };
          }),
        ),
      ),
  );
  return SharedResourceRegistry.of({
    catalog,
    preview,
    project,
    administer,
    editProject,
    resolve,
    peerCatalog,
    peerRevision,
    peerPreview,
    peerProject,
    peerEditProject,
    peerResolve,
    projectAccess,
  });
});

export const layer = Layer.effect(SharedResourceRegistry, make);

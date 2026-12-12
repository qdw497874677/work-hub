import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import migration from "../persistence/Migrations/144_SharedResources.ts";
import revisionMigration from "../persistence/Migrations/145_SharedResourceAuthorityRevision.ts";
import * as Registry from "./Registry.ts";

const admin = { sessionId: "admin", admin: true, settingsWrite: true };
const alice = { sessionId: "alice", admin: false, settingsWrite: true };
const target = { environmentId: "env", projectId: "project" };
const other = { environmentId: "env", projectId: "other" };

const test = <A, E>(
  effect: Effect.Effect<A, E, Registry.SharedResourceRegistry | SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE auth_sessions (session_id TEXT PRIMARY KEY, subject TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT)`;
    yield* sql`INSERT INTO auth_sessions VALUES ('alice', 'one-time-token', '9999-01-01', NULL)`;
    yield* sql`INSERT INTO auth_sessions VALUES ('mcp', 'mcp-client', '9999-01-01', NULL)`;
    yield* sql`INSERT INTO auth_sessions VALUES ('revoked', 'one-time-token', '9999-01-01', '2020-01-01')`;
    yield* sql`INSERT INTO auth_sessions VALUES ('internal', 'internal-agent', '9999-01-01', NULL)`;
    yield* sql`INSERT INTO auth_sessions VALUES ('expired', 'one-time-token', '1970-01-01', NULL)`;
    yield* sql`INSERT INTO auth_sessions VALUES ('cli', 'cli-issued-session', '9999-01-01', NULL)`;
    yield* migration;
    yield* revisionMigration;
    return yield* effect.pipe(Effect.provide(Registry.layer));
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

describe("SharedResourceRegistry", () => {
  it.effect("enforces exact grants and keeps catalog private", () =>
    test(
      Effect.gen(function* () {
        const registry = yield* Registry.SharedResourceRegistry;
        assert.deepStrictEqual(yield* registry.project(admin, target), {
          target,
          revision: 0,
          listId: null,
          listRevision: 0,
          pins: [],
          canEdit: true,
        });
        yield* registry.administer(admin, {
          type: "publish",
          assetId: "a",
          name: "A",
          kind: "skill",
          expectedVersion: 0,
          body: "secret",
        });
        yield* registry.administer(admin, {
          type: "createList",
          listId: "list",
          name: "List",
          pins: [{ assetId: "a", version: 1 }],
        });
        yield* registry.editProject(admin, target, {
          type: "bind",
          expectedRevision: 0,
          expectedPreviousListRevision: 0,
          listId: "list",
          expectedListRevision: 0,
        });
        const denied = yield* Effect.result(registry.project(alice, target));
        assert.isTrue(Result.isFailure(denied));
        if (Result.isFailure(denied)) assert.strictEqual(denied.failure.reason, "forbidden");
        yield* registry.administer(admin, {
          type: "grantProject",
          sessionId: alice.sessionId,
          target,
          allow: true,
        });
        const readOnly = { ...alice, settingsWrite: false };
        assert.strictEqual((yield* registry.project(readOnly, target)).canEdit, false);
        assert.isTrue(
          Result.isFailure(
            yield* Effect.result(
              registry.editProject(readOnly, target, {
                type: "detach",
                expectedRevision: 1,
                expectedListRevision: 0,
              }),
            ),
          ),
        );
        assert.isTrue(Result.isFailure(yield* Effect.result(registry.project(alice, other))));
        const catalog = yield* registry.catalog(alice);
        assert.strictEqual(catalog.canAdmin, false);
        assert.strictEqual(catalog.canGrantLocalProjects, false);
        assert.deepStrictEqual(catalog.assets[0]?.versions, [{ version: 1, revoked: false }]);
        const adminCatalog = yield* registry.catalog(admin);
        assert.strictEqual(adminCatalog.canAdmin, true);
        assert.strictEqual(adminCatalog.canGrantLocalProjects, true);
        const readOnlyAdminCatalog = yield* registry.catalog({ ...admin, settingsWrite: false });
        assert.strictEqual(readOnlyAdminCatalog.canAdmin, false);
        assert.strictEqual(readOnlyAdminCatalog.canGrantLocalProjects, false);
        assert.deepStrictEqual(catalog.lists[0]?.usage, []);
        assert.isFalse(JSON.stringify(catalog).includes("secret"));
        assert.deepStrictEqual(yield* registry.preview(alice, "a", 1), { body: "secret" });
        yield* registry.administer(admin, { type: "revoke", assetId: "a", version: 1 });
        assert.deepStrictEqual((yield* registry.catalog(alice)).assets[0]?.versions, [
          { version: 1, revoked: true },
        ]);
        assert.isTrue(Result.isFailure(yield* Effect.result(registry.preview(alice, "a", 1))));
        assert.deepStrictEqual(yield* registry.preview(admin, "a", 1), { body: "secret" });
        yield* registry.administer(admin, {
          type: "grantProject",
          sessionId: alice.sessionId,
          target,
          allow: false,
        });
        assert.isTrue(Result.isFailure(yield* Effect.result(registry.project(alice, target))));
      }),
    ),
  );

  it.effect("uses CAS, copies detached pins, and never resolves revoked versions", () =>
    test(
      Effect.gen(function* () {
        const registry = yield* Registry.SharedResourceRegistry;
        yield* registry.administer(admin, {
          type: "publish",
          assetId: "a",
          name: "A",
          kind: "instruction",
          expectedVersion: 0,
          body: "first",
        });
        yield* registry.administer(admin, {
          type: "createList",
          listId: "list",
          name: "List",
          pins: [{ assetId: "a", version: 1 }],
        });
        yield* registry.editProject(admin, target, {
          type: "bind",
          expectedRevision: 0,
          expectedPreviousListRevision: 0,
          listId: "list",
          expectedListRevision: 0,
        });
        yield* registry.editProject(admin, other, {
          type: "bind",
          expectedRevision: 0,
          expectedPreviousListRevision: 0,
          listId: "list",
          expectedListRevision: 0,
        });
        yield* registry.editProject(admin, target, {
          type: "detach",
          expectedRevision: 1,
          expectedListRevision: 0,
        });
        yield* registry.administer(admin, {
          type: "publish",
          assetId: "a",
          name: "A",
          kind: "instruction",
          expectedVersion: 1,
          body: "second",
        });
        const duplicate = yield* Effect.result(
          registry.administer(admin, {
            type: "publish",
            assetId: "a",
            name: "A",
            kind: "instruction",
            expectedVersion: 1,
            body: "collision",
          }),
        );
        assert.isTrue(Result.isFailure(duplicate));
        if (Result.isFailure(duplicate)) assert.strictEqual(duplicate.failure.reason, "conflict");
        yield* registry.administer(admin, {
          type: "updateList",
          listId: "list",
          expectedRevision: 0,
          pins: [{ assetId: "a", version: 2 }],
        });
        const adminView = yield* registry.catalog(admin);
        assert.deepStrictEqual(adminView.assets[0]?.versions[0]?.usage, [target]);
        assert.deepStrictEqual(adminView.assets[0]?.versions[1]?.usage, [other]);
        assert.isUndefined((yield* registry.catalog(alice)).assets[0]?.versions[0]?.usage);
        assert.isUndefined((yield* registry.peerCatalog()).assets[0]?.versions[0]?.usage);
        const staleBind = yield* Effect.result(
          registry.editProject(admin, other, {
            type: "bind",
            expectedRevision: 1,
            expectedPreviousListRevision: 0,
            listId: "list",
            expectedListRevision: 1,
          }),
        );
        assert.isTrue(Result.isFailure(staleBind));
        if (Result.isFailure(staleBind)) assert.strictEqual(staleBind.failure.reason, "conflict");
        assert.strictEqual((yield* registry.resolve(target))[0]?.body, "first");
        assert.strictEqual((yield* registry.resolve(other))[0]?.body, "second");
        assert.isTrue(
          Result.isFailure(
            yield* Effect.result(
              registry.administer(admin, {
                type: "updateList",
                listId: "list",
                expectedRevision: 0,
                pins: [],
              }),
            ),
          ),
        );
        assert.isTrue(
          Result.isFailure(
            yield* Effect.result(
              registry.editProject(admin, target, {
                type: "setPins",
                expectedRevision: 1,
                pins: [],
              }),
            ),
          ),
        );
        yield* registry.administer(admin, { type: "revoke", assetId: "a", version: 1 });
        assert.deepStrictEqual(yield* registry.resolve(target), []);
        assert.isTrue(
          Result.isFailure(
            yield* Effect.result(
              registry.editProject(admin, target, {
                type: "setPins",
                expectedRevision: 2,
                pins: [{ assetId: "a", version: 1 }],
              }),
            ),
          ),
        );
        assert.deepStrictEqual((yield* registry.project(admin, target)).pins, [
          { assetId: "a", version: 1 },
        ]);
        yield* registry.administer(admin, { type: "revoke", assetId: "a", version: 2 });
        const detached = yield* registry.editProject(admin, other, {
          type: "detach",
          expectedRevision: 1,
          expectedListRevision: 1,
        });
        assert.deepStrictEqual(detached.pins, [{ assetId: "a", version: 2 }]);
        assert.isTrue(
          Result.isFailure(
            yield* Effect.result(
              registry.editProject(
                admin,
                { environmentId: "env", projectId: "third" },
                {
                  type: "bind",
                  expectedRevision: 0,
                  expectedPreviousListRevision: 0,
                  listId: "list",
                  expectedListRevision: 1,
                },
              ),
            ),
          ),
        );
      }),
    ),
  );

  it.effect(
    "limits list grants to the named list and project grants to the exact compound target",
    () =>
      test(
        Effect.gen(function* () {
          const registry = yield* Registry.SharedResourceRegistry;
          const first = { environmentId: "a:b", projectId: "c" };
          const second = { environmentId: "a", projectId: "b:c" };
          yield* registry.administer(admin, {
            type: "createList",
            listId: "one",
            name: "One",
            pins: [],
          });
          yield* registry.administer(admin, {
            type: "createList",
            listId: "two",
            name: "Two",
            pins: [],
          });
          yield* registry.administer(admin, {
            type: "grantList",
            sessionId: "alice",
            listId: "one",
            allow: true,
          });
          yield* registry.administer(admin, {
            type: "grantProject",
            sessionId: "alice",
            target: first,
            allow: true,
          });
          yield* registry.editProject(alice, first, {
            type: "bind",
            expectedRevision: 0,
            expectedPreviousListRevision: 0,
            listId: "one",
            expectedListRevision: 0,
          });
          assert.deepStrictEqual(
            (yield* registry.catalog(alice)).lists.find((list) => list.id === "one")?.usage,
            [first],
          );
          yield* registry.administer(alice, {
            type: "updateList",
            listId: "one",
            expectedRevision: 0,
            pins: [],
          });
          assert.isTrue(
            Result.isFailure(
              yield* Effect.result(
                registry.administer(alice, {
                  type: "updateList",
                  listId: "two",
                  expectedRevision: 0,
                  pins: [],
                }),
              ),
            ),
          );
          assert.isTrue(Result.isFailure(yield* Effect.result(registry.project(alice, second))));
          assert.isTrue(
            Result.isFailure(
              yield* Effect.result(
                registry.administer(admin, {
                  type: "grantList",
                  sessionId: "unknown",
                  listId: "one",
                  allow: true,
                }),
              ),
            ),
          );
          assert.isTrue(
            Result.isFailure(
              yield* Effect.result(
                registry.administer(admin, {
                  type: "grantList",
                  sessionId: "mcp",
                  listId: "one",
                  allow: true,
                }),
              ),
            ),
          );
          assert.isTrue(
            Result.isFailure(
              yield* Effect.result(
                registry.administer(admin, {
                  type: "grantList",
                  sessionId: "revoked",
                  listId: "one",
                  allow: true,
                }),
              ),
            ),
          );
          for (const sessionId of ["internal", "expired", "cli"]) {
            assert.isTrue(
              Result.isFailure(
                yield* Effect.result(
                  registry.administer(admin, {
                    type: "grantList",
                    sessionId,
                    listId: "one",
                    allow: true,
                  }),
                ),
              ),
            );
          }
          yield* registry.administer(admin, {
            type: "grantList",
            sessionId: "alice",
            listId: "one",
            allow: false,
          });
          assert.deepStrictEqual(
            (yield* registry.catalog(alice)).lists.find((list) => list.id === "one")?.usage,
            [],
          );
          assert.isTrue(
            Result.isFailure(
              yield* Effect.result(
                registry.administer(alice, {
                  type: "updateList",
                  listId: "one",
                  expectedRevision: 1,
                  pins: [],
                }),
              ),
            ),
          );
          assert.isTrue(
            Result.isFailure(
              yield* Effect.result(
                registry.administer(
                  { ...admin, settingsWrite: false },
                  { type: "createList", listId: "three", name: "Three", pins: [] },
                ),
              ),
            ),
          );
        }),
      ),
  );

  it.effect("keeps trusted peer views scoped and derives member access separately", () =>
    test(
      Effect.gen(function* () {
        const registry = yield* Registry.SharedResourceRegistry;
        yield* registry.administer(admin, {
          type: "publish",
          assetId: "a",
          name: "A",
          kind: "skill",
          expectedVersion: 0,
          body: "one",
        });
        yield* registry.administer(admin, {
          type: "createList",
          listId: "list",
          name: "List",
          pins: [{ assetId: "a", version: 1 }],
        });
        yield* registry.peerEditProject(target, {
          type: "bind",
          expectedRevision: 0,
          expectedPreviousListRevision: 0,
          listId: "list",
          expectedListRevision: 0,
        });
        assert.deepStrictEqual(yield* registry.projectAccess(alice, target), {
          canRead: false,
          canEdit: false,
        });
        yield* registry.administer(admin, {
          type: "grantProject",
          sessionId: "alice",
          target,
          allow: true,
        });
        assert.deepStrictEqual(yield* registry.projectAccess(alice, target), {
          canRead: true,
          canEdit: true,
        });
        assert.deepStrictEqual(
          yield* registry.projectAccess({ ...alice, settingsWrite: false }, target),
          { canRead: true, canEdit: false },
        );
        assert.deepStrictEqual((yield* registry.peerCatalog()).lists[0]?.usage, []);
        assert.strictEqual((yield* registry.peerProject(target)).canEdit, false);
        const snapshot = yield* registry.peerResolve(target);
        assert.strictEqual(snapshot.project.canEdit, false);
        assert.strictEqual(snapshot.items[0]?.body, "one");
        yield* registry.administer(admin, { type: "revoke", assetId: "a", version: 1 });
        assert.isTrue(Result.isFailure(yield* Effect.result(registry.peerPreview("a", 1))));
        assert.deepStrictEqual((yield* registry.peerResolve(target)).items, []);
      }),
    ),
  );

  it.effect("serializes competing CAS edits and preserves the winning value", () =>
    test(
      Effect.gen(function* () {
        const registry = yield* Registry.SharedResourceRegistry;
        yield* registry.administer(admin, {
          type: "createList",
          listId: "list",
          name: "List",
          pins: [],
        });
        const results = yield* Effect.all(
          [
            Effect.result(
              registry.administer(admin, {
                type: "updateList",
                listId: "list",
                expectedRevision: 0,
                pins: [],
              }),
            ),
            Effect.result(
              registry.administer(admin, {
                type: "updateList",
                listId: "list",
                expectedRevision: 0,
                pins: [],
              }),
            ),
          ],
          { concurrency: "unbounded" },
        );
        assert.strictEqual(results.filter(Result.isSuccess).length, 1);
        assert.strictEqual(results.filter(Result.isFailure).length, 1);
        assert.strictEqual((yield* registry.catalog(admin)).lists[0]?.revision, 1);
      }),
    ),
  );

  it.effect("enforces the encoded body budget atomically for lists and project pins", () =>
    test(
      Effect.gen(function* () {
        const registry = yield* Registry.SharedResourceRegistry;
        const pins: Array<{ assetId: string; version: number }> = [];
        const body = `字\\"${"\u0001".repeat(32764)}z`;
        const nearBody = `${"\u0001".repeat(10924)}z`;
        for (let i = 0; i < 32; i++) {
          const assetId = `asset-${i}`;
          yield* registry.administer(admin, {
            type: "publish",
            assetId,
            name: assetId,
            kind: "skill",
            expectedVersion: 0,
            body,
          });
          pins.push({ assetId, version: 1 });
        }
        yield* registry.administer(admin, {
          type: "publish",
          assetId: "near-limit",
          name: "Near",
          kind: "skill",
          expectedVersion: 0,
          body: nearBody,
        });
        const large = yield* Effect.result(
          registry.administer(admin, { type: "createList", listId: "large", name: "Large", pins }),
        );
        assert.isTrue(Result.isFailure(large));
        if (Result.isFailure(large)) {
          assert.strictEqual(large.failure.reason, "invalid");
          assert.include(large.failure.detail, "256 KiB");
        }
        assert.isFalse((yield* registry.catalog(admin)).lists.some((list) => list.id === "large"));
        const smallPins = [pins[0]!, { assetId: "near-limit", version: 1 }];
        assert.strictEqual(
          Buffer.byteLength(JSON.stringify(body)) + Buffer.byteLength(JSON.stringify(nearBody)),
          256 * 1024 - 3,
        );
        yield* registry.administer(admin, {
          type: "createList",
          listId: "small",
          name: "Small",
          pins: smallPins,
        });
        const failed = yield* Effect.result(
          registry.administer(admin, {
            type: "updateList",
            listId: "small",
            expectedRevision: 0,
            pins,
          }),
        );
        assert.isTrue(Result.isFailure(failed));
        assert.deepStrictEqual(
          (yield* registry.catalog(admin)).lists.find((list) => list.id === "small")?.pins,
          smallPins,
        );
        assert.isTrue(
          Result.isFailure(
            yield* Effect.result(
              registry.editProject(admin, target, { type: "setPins", expectedRevision: 0, pins }),
            ),
          ),
        );
        assert.strictEqual((yield* registry.project(admin, target)).revision, 0);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO shared_resource_lists (id, name, revision, pins) VALUES ('legacy', 'Legacy', 0, ${JSON.stringify(pins)})`;
        assert.isTrue(
          Result.isFailure(
            yield* Effect.result(
              registry.editProject(admin, target, {
                type: "bind",
                expectedRevision: 0,
                expectedPreviousListRevision: 0,
                listId: "legacy",
                expectedListRevision: 0,
              }),
            ),
          ),
        );
        assert.strictEqual((yield* registry.project(admin, target)).revision, 0);
        yield* sql`INSERT INTO shared_resource_projects (environment_id, project_id, revision, list_id, pins) VALUES ('env', 'legacy-project', 1, 'legacy', '[]')`;
        const legacy = { environmentId: "env", projectId: "legacy-project" };
        assert.strictEqual((yield* registry.project(admin, legacy)).pins.length, 32);
        const legacyRead = yield* Effect.result(registry.resolve(legacy));
        assert.isTrue(Result.isFailure(legacyRead));
        if (Result.isFailure(legacyRead)) assert.include(legacyRead.failure.detail, "256 KiB");
        assert.isTrue(Result.isFailure(yield* Effect.result(registry.peerResolve(legacy))));
        yield* registry.administer(admin, {
          type: "updateList",
          listId: "legacy",
          expectedRevision: 0,
          pins: smallPins,
        });
        assert.strictEqual((yield* registry.resolve(legacy)).length, 2);
      }),
    ),
  );

  it.effect("advances peer revision on committed mutations but not rejected writes", () =>
    test(
      Effect.gen(function* () {
        const registry = yield* Registry.SharedResourceRegistry;
        assert.strictEqual(yield* registry.peerRevision(), 0);
        yield* registry.administer(admin, {
          type: "publish",
          assetId: "a",
          name: "A",
          kind: "skill",
          expectedVersion: 0,
          body: "body",
        });
        const published = yield* registry.peerRevision();
        assert.strictEqual(published, 1);
        yield* Effect.result(
          registry.administer(alice, { type: "revoke", assetId: "a", version: 1 }),
        );
        assert.strictEqual(yield* registry.peerRevision(), published);
        yield* registry.administer(admin, {
          type: "createList",
          listId: "list",
          name: "List",
          pins: [{ assetId: "a", version: 1 }],
        });
        const listed = yield* registry.peerRevision();
        assert.strictEqual(listed, published + 1);
        yield* registry.administer(admin, {
          type: "grantProject",
          sessionId: "alice",
          target,
          allow: true,
        });
        assert.strictEqual(yield* registry.peerRevision(), listed);
        yield* registry.peerEditProject(target, {
          type: "bind",
          expectedRevision: 0,
          expectedPreviousListRevision: 0,
          listId: "list",
          expectedListRevision: 0,
        });
        assert.strictEqual(yield* registry.peerRevision(), listed + 1);
        yield* Effect.result(
          registry.peerEditProject(target, {
            type: "detach",
            expectedRevision: 0,
            expectedListRevision: 0,
          }),
        );
        assert.strictEqual(yield* registry.peerRevision(), listed + 1);
        yield* registry.administer(admin, { type: "revoke", assetId: "a", version: 1 });
        assert.strictEqual(yield* registry.peerRevision(), listed + 2);
        yield* registry.administer(admin, {
          type: "updateList",
          listId: "list",
          expectedRevision: 0,
          pins: [],
        });
        assert.strictEqual(yield* registry.peerRevision(), listed + 3);
        yield* registry.editProject(admin, other, {
          type: "setPins",
          expectedRevision: 0,
          pins: [],
        });
        assert.strictEqual(yield* registry.peerRevision(), listed + 4);
      }),
    ),
  );
});

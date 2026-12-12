import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  AuthClientSession,
  EnvironmentId,
  ProjectId,
  SharedResourceAdminCommand,
  SharedResourceCatalog,
  SharedResourcePin,
  SharedResourceProjectCommand,
} from "@t3tools/contracts";
import { AuthAccessReadScope } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { sharedResources } from "../../state/sharedResources";
import { randomUUID } from "../../lib/utils";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery, type EnvironmentQueryView } from "../../state/query";
import { authEnvironment } from "../../state/auth";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSettingsProjectGroups } from "./useSettingsProjectGroups";

type Asset = SharedResourceCatalog["assets"][number];
type List = SharedResourceCatalog["lists"][number];

function deviceSessionLabel(session: AuthClientSession) {
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- client is session metadata, not an RPC client.
  const metadata = session.client;
  return `${metadata.label ?? metadata.deviceType} · ${session.sessionId}`;
}

function PinsEditor({
  assets,
  pins,
  onChange,
}: {
  assets: readonly Asset[];
  pins: readonly SharedResourcePin[];
  onChange: (pins: readonly SharedResourcePin[]) => void;
}) {
  const gt = useGT();
  return (
    <div className="divide-y rounded-md border">
      {assets.length === 0 ? (
        <p className="p-3 text-sm text-muted-foreground">
          <T>No published resources yet.</T>
        </p>
      ) : (
        assets.map((asset) => {
          const pin = pins.find((item) => item.assetId === asset.id);
          const selected = pin ? String(pin.version) : "none";
          return (
            <div key={asset.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
              <div className="min-w-0">
                <div className="font-medium">{asset.name}</div>
                <div className="text-xs text-muted-foreground">
                  {asset.kind === "skill" ? gt`Skill` : gt`Instruction`}
                </div>
              </div>
              <Select
                value={selected}
                onValueChange={(value) => {
                  if (typeof value !== "string") return;
                  const remaining = pins.filter((item) => item.assetId !== asset.id);
                  onChange(
                    value === "none"
                      ? remaining
                      : [...remaining, { assetId: asset.id, version: Number(value) }],
                  );
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Version for ${{ name: asset.name }}`}>
                  <SelectValue>{pin ? `v${pin.version}` : gt`Not included`}</SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  <SelectItem value="none">
                    <T>Not included</T>
                  </SelectItem>
                  {asset.versions.map((version) => (
                    <SelectItem
                      key={version.version}
                      value={String(version.version)}
                      disabled={version.revoked}
                    >
                      v{version.version}
                      {version.revoked ? ` · ${gt`Revoked`}` : ""}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {pin && asset.versions.find((v) => v.version === pin.version)?.revoked ? (
                <p className="w-full text-xs text-destructive">
                  <T>This selected version has been revoked.</T>
                </p>
              ) : null}
            </div>
          );
        })
      )}
    </div>
  );
}

function PinSummary({
  environmentId,
  assets,
  before,
  after,
}: {
  environmentId?: EnvironmentId;
  assets: readonly Asset[];
  before: readonly SharedResourcePin[];
  after: readonly SharedResourcePin[];
}) {
  const gt = useGT();
  const [preview, setPreview] = useState<string | null>(null);
  const ids = new Set([...before.map((p) => p.assetId), ...after.map((p) => p.assetId)]);
  const changes = [...ids].flatMap((id) => {
    const oldPin = before.find((p) => p.assetId === id);
    const newPin = after.find((p) => p.assetId === id);
    if (oldPin?.version === newPin?.version) return [];
    return [
      {
        id,
        name: assets.find((asset) => asset.id === id)?.name ?? id,
        oldPin,
        newPin,
      },
    ];
  });
  return (
    <div className="space-y-1 text-sm">
      {changes.length === 0 ? (
        <p className="text-muted-foreground">
          <T>No version changes.</T>
        </p>
      ) : (
        changes.map(({ id, name, oldPin, newPin }) => (
          <div key={id} className="space-y-2">
            <p>
              {name}: {oldPin ? `v${oldPin.version}` : gt`Not included`} →{" "}
              {newPin ? `v${newPin.version}` : gt`Not included`}
            </p>
            {environmentId && newPin ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => setPreview(preview === id ? null : id)}
              >
                <T>Compare content</T>
              </Button>
            ) : null}
            {environmentId && preview === id ? (
              <div className="grid gap-3 sm:grid-cols-2">
                {oldPin ? (
                  <div>
                    <p className="text-xs text-muted-foreground">{gt`Current version`}</p>
                    <VersionPreview
                      environmentId={environmentId}
                      assetId={id}
                      version={oldPin.version}
                    />
                  </div>
                ) : null}
                {newPin ? (
                  <div>
                    <p className="text-xs text-muted-foreground">{gt`Proposed version`}</p>
                    <VersionPreview
                      environmentId={environmentId}
                      assetId={id}
                      version={newPin.version}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ))
      )}
    </div>
  );
}

function ErrorMessage({ error }: { error: string | null }) {
  return error ? (
    <p role="alert" className="text-sm text-destructive">
      {error}
    </p>
  ) : null;
}
function commandError(result: Parameters<typeof squashAtomCommandFailure>[0], fallback: string) {
  const cause = squashAtomCommandFailure(result);
  return cause instanceof Error ? cause.message : fallback;
}

export function SharedResourcesSettings() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  return (
    <SettingsPageContainer className="gap-6">
      <SettingsSection id="shared-resources" title={gt`Shared resources`} variant="plain">
        <p className="px-3 text-sm text-muted-foreground sm:px-4">
          <T>
            Publish text resources and manage shared lists. Publishing does not change any project.
          </T>
        </p>
        <p className="px-3 pt-2 text-sm text-muted-foreground sm:px-4">
          <T>
            In normal Codex turns, bound instructions apply automatically and selected Skills are
            used only for that turn; offline, only previously applied cached text is available and
            it may be stale until reconnecting.
          </T>
        </p>
      </SettingsSection>
      {!environment ||
      environment.connection.phase !== "connected" ||
      environment.serverConfig?.environment.capabilities.sharedResources !== true ? (
        <p className="px-3 text-sm text-muted-foreground">
          <T>Connect an environment that supports shared resources.</T>
        </p>
      ) : (
        <Catalog
          key={environment.environmentId}
          environmentId={environment.environmentId}
          label={environment.label}
        />
      )}
    </SettingsPageContainer>
  );
}

function VersionPreview({
  environmentId,
  assetId,
  version,
}: {
  environmentId: EnvironmentId;
  assetId: string;
  version: number;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    sharedResources.preview({ environmentId, input: { assetId, version } }),
  );
  if (query.error || query.isPending || !query.data)
    return (
      <p className="text-xs text-muted-foreground" role="status">
        {query.error ?? gt`Loading version content…`}
      </p>
    );
  return (
    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 text-xs">
      {query.data.body}
    </pre>
  );
}

function Catalog({ environmentId, label }: { environmentId: EnvironmentId; label: string }) {
  const gt = useGT();
  const query = useEnvironmentQuery(sharedResources.catalog({ environmentId, input: {} }));
  const catalog = query.error || query.isPending ? null : query.data;
  if (!catalog)
    return (
      <p className="px-3 text-sm text-muted-foreground" role="status">
        {query.error ?? gt`Loading shared resources…`}
      </p>
    );
  return (
    <CatalogContent
      key={catalog.authority}
      environmentId={environmentId}
      label={label}
      catalog={catalog}
      query={query}
    />
  );
}

function CatalogContent({
  environmentId,
  label,
  catalog,
  query,
}: {
  environmentId: EnvironmentId;
  label: string;
  catalog: SharedResourceCatalog & { readonly authority: string };
  query: EnvironmentQueryView<SharedResourceCatalog & { readonly authority: string }>;
}) {
  const gt = useGT();
  const [assetId, setAssetId] = useState("");
  const [preview, setPreview] = useState<{
    assetId: string;
    version: number;
  } | null>(null);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"skill" | "instruction">("skill");
  const [body, setBody] = useState("");
  const [listName, setListName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const administer = useAtomCommand(sharedResources.administer, {
    reportFailure: false,
  });
  const permission = useAtomValue(
    sharedResources.administer.permissionAtom(environmentId, {
      expectedAuthority: catalog?.authority ?? "unavailable",
      command: {
        type: "createList",
        listId: "permission",
        name: "permission",
        pins: [],
      },
    }),
  );
  const canGrantProjectPermission = useAtomValue(
    sharedResources.administer.permissionAtom(environmentId, {
      expectedAuthority: catalog?.authority ?? "unavailable",
      command: {
        type: "grantProject",
        sessionId: "permission",
        target: { environmentId, projectId: "permission" },
        allow: true,
      },
    }),
  );
  const run = async (command: SharedResourceAdminCommand) => {
    if (!catalog || query.error) return false;
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = await administer({
      environmentId,
      input: { expectedAuthority: catalog.authority, command },
    });
    setBusy(false);
    if (AsyncResult.isFailure(result)) {
      setError(
        commandError(
          result,
          gt`The change could not be saved. Review the latest version and try again.`,
        ),
      );
      query.refresh();
      return false;
    }
    setNotice(
      command.type === "publish"
        ? gt`Version published. Existing lists have not changed.`
        : gt`Changes saved.`,
    );
    return true;
  };
  const selectedAsset = catalog.assets.find((asset) => asset.id === assetId);
  const canAdmin = !query.error && catalog.canAdmin && permission;
  const canGrantProject =
    !query.error && catalog.canGrantLocalProjects === true && canGrantProjectPermission;
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 text-xs text-muted-foreground">
        <span>{gt`Environment: ${{ label }}`}</span>
        <Button size="xs" variant="outline" onClick={query.refresh} disabled={query.isPending}>
          <T>Refresh</T>
        </Button>
      </div>
      <ErrorMessage error={error} />
      <ErrorMessage error={query.error} />
      {notice ? (
        <p role="status" className="px-3 text-sm text-muted-foreground">
          {notice}
        </p>
      ) : null}
      <SettingsSection title={gt`Asset library`}>
        <div className="space-y-4 px-3 py-3 sm:px-4">
          {catalog.assets.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No published resources yet.</T>
            </p>
          ) : (
            <div className="divide-y rounded-md border">
              {catalog.assets.map((asset) => (
                <div key={asset.id} className="space-y-2 p-3">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="font-medium">{asset.name}</span>
                    <span className="text-xs text-muted-foreground">
                      {asset.kind === "skill" ? gt`Skill` : gt`Instruction`}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {asset.versions.map((version) => (
                      <div
                        key={version.version}
                        className="flex items-center gap-2 text-xs text-muted-foreground"
                      >
                        <span>
                          v{version.version}
                          {version.revoked ? ` · ${gt`Revoked`}` : ""}
                        </span>
                        {!version.revoked ? (
                          <Button
                            size="xs"
                            variant="outline"
                            onClick={() =>
                              setPreview(
                                preview?.assetId === asset.id && preview.version === version.version
                                  ? null
                                  : {
                                      assetId: asset.id,
                                      version: version.version,
                                    },
                              )
                            }
                          >
                            <T>View content</T>
                          </Button>
                        ) : null}
                        {canAdmin && !version.revoked ? (
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onClick={() => {
                              const impact =
                                version.usage
                                  ?.map((target) => `${target.environmentId} / ${target.projectId}`)
                                  .join("\n") ?? "";
                              if (
                                window.confirm(
                                  `${gt`Revoke this version? Projects using it may be affected.`}${impact ? `\n\n${impact}` : ""}`,
                                )
                              )
                                void run({
                                  type: "revoke",
                                  assetId: asset.id,
                                  version: version.version,
                                });
                            }}
                          >
                            <T>Revoke</T>
                          </Button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                  {preview?.assetId === asset.id ? (
                    <VersionPreview
                      environmentId={environmentId}
                      assetId={preview.assetId}
                      version={preview.version}
                    />
                  ) : null}
                </div>
              ))}
            </div>
          )}
          {canAdmin ? (
            <div className="space-y-3 pt-2">
              <h3 className="text-sm font-medium">
                <T>Publish a version</T>
              </h3>
              <Select
                value={assetId || "new"}
                onValueChange={(value) => {
                  if (typeof value === "string") {
                    setAssetId(value === "new" ? "" : value);
                    setName("");
                  }
                }}
              >
                <SelectTrigger aria-label={gt`Resource to publish`}>
                  <SelectValue>{selectedAsset?.name ?? gt`New resource`}</SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  <SelectItem value="new">
                    <T>New resource</T>
                  </SelectItem>
                  {catalog.assets.map((asset) => (
                    <SelectItem key={asset.id} value={asset.id}>
                      {asset.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {!selectedAsset ? (
                <>
                  <Input
                    aria-label={gt`Resource name`}
                    placeholder={gt`Resource name`}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                  <Select
                    value={kind}
                    onValueChange={(value) => {
                      if (value === "skill" || value === "instruction") setKind(value);
                    }}
                  >
                    <SelectTrigger aria-label={gt`Resource type`}>
                      <SelectValue>{kind === "skill" ? gt`Skill` : gt`Instruction`}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="skill">
                        <T>Skill</T>
                      </SelectItem>
                      <SelectItem value="instruction">
                        <T>Instruction</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </>
              ) : null}
              <Textarea
                aria-label={gt`Version content`}
                placeholder={gt`Version content`}
                rows={5}
                value={body}
                onChange={(e) => setBody(e.target.value)}
              />
              <Button
                disabled={busy || !body.trim() || (!selectedAsset && !name.trim())}
                onClick={() =>
                  void (async () => {
                    if (
                      await run({
                        type: "publish",
                        assetId: selectedAsset?.id ?? randomUUID(),
                        name: selectedAsset?.name ?? name.trim(),
                        kind: selectedAsset?.kind ?? kind,
                        expectedVersion: selectedAsset
                          ? Math.max(0, ...selectedAsset.versions.map((v) => v.version))
                          : 0,
                        body: body.trim(),
                      })
                    ) {
                      setBody("");
                      setName("");
                    }
                  })()
                }
              >
                <T>Publish version</T>
              </Button>
            </div>
          ) : null}
        </div>
      </SettingsSection>
      <SettingsSection title={gt`Shared lists`}>
        <div className="space-y-5 px-3 py-3 sm:px-4">
          {catalog.lists.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No shared lists yet.</T>
            </p>
          ) : (
            catalog.lists.map((list) => (
              <SharedListEditor
                environmentId={environmentId}
                key={`${catalog.authority}:${list.id}:${list.revision}`}
                list={list}
                assets={catalog.assets}
                canEdit={!query.error && list.canMaintain && permission}
                busy={busy}
                run={run}
              />
            ))
          )}
          {canAdmin ? (
            <div className="flex flex-wrap gap-2">
              <Input
                aria-label={gt`Shared list name`}
                placeholder={gt`Shared list name`}
                value={listName}
                onChange={(e) => setListName(e.target.value)}
              />
              <Button
                variant="outline"
                disabled={busy || !listName.trim()}
                onClick={() =>
                  void (async () => {
                    if (
                      await run({
                        type: "createList",
                        listId: randomUUID(),
                        name: listName.trim(),
                        pins: [],
                      })
                    )
                      setListName("");
                  })()
                }
              >
                <T>Create shared list</T>
              </Button>
            </div>
          ) : null}
        </div>
      </SettingsSection>
      {canGrantProject || canAdmin ? (
        <ResourceGrants
          key={catalog.authority}
          environmentId={environmentId}
          lists={catalog.lists}
          canGrantProject={canGrantProject}
          canGrantList={canAdmin}
          busy={busy}
          run={run}
        />
      ) : null}
    </>
  );
}

function ResourceGrants({
  environmentId,
  lists,
  canGrantProject,
  canGrantList,
  busy,
  run,
}: {
  environmentId: EnvironmentId;
  lists: readonly List[];
  canGrantProject: boolean;
  canGrantList: boolean;
  busy: boolean;
  run: (command: SharedResourceAdminCommand) => Promise<boolean>;
}) {
  const gt = useGT();
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const sessions = useEnvironmentQuery(
    canRead ? authEnvironment.accessChanges({ environmentId, input: null }) : null,
  );
  const groups = useSettingsProjectGroups();
  const members = groups
    .flatMap((group) => group.memberProjects)
    .filter((member) => member.environmentId === environmentId);
  const [sessionId, setSessionId] = useState("");
  const [targetType, setTargetType] = useState<"project" | "list">("project");
  const activeTargetType =
    targetType === "list" && canGrantList ? "list" : canGrantProject ? "project" : "list";
  const [targetId, setTargetId] = useState("");
  const snapshot =
    !sessions.error && !sessions.isPending && sessions.data?.type === "snapshot"
      ? sessions.data.payload.clientSessions
      : [];
  const session = snapshot.find((item) => item.sessionId === sessionId);
  const member = members.find((item) => `${item.environmentId}:${item.id}` === targetId);
  const list = lists.find((item) => item.id === targetId);
  const change = (allow: boolean) => {
    if (!session || sessions.error) return;
    if (activeTargetType === "project" && canGrantProject && member)
      void run({
        type: "grantProject",
        sessionId: session.sessionId,
        target: { environmentId: member.environmentId, projectId: member.id },
        allow,
      });
    if (activeTargetType === "list" && canGrantList && list)
      void run({ type: "grantList", sessionId: session.sessionId, listId: list.id, allow });
  };
  return (
    <SettingsSection title={gt`Resource access`}>
      <div className="space-y-3 px-3 py-3 sm:px-4">
        <p className="text-sm text-muted-foreground">
          <T>
            Grant or remove access for an authorized device session. Pairing alone does not grant
            resource management access.
          </T>
        </p>
        {!canRead ? (
          <p className="text-sm text-muted-foreground">
            <T>Access to authorized devices is required to manage grants.</T>
          </p>
        ) : (
          <>
            {sessions.error ? <ErrorMessage error={sessions.error} /> : null}
            <Select
              value={sessionId}
              onValueChange={(value) => {
                if (typeof value === "string") setSessionId(value);
              }}
            >
              <SelectTrigger aria-label={gt`Authorized device session`}>
                <SelectValue>
                  {session ? deviceSessionLabel(session) : gt`Choose an authorized device session`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {snapshot.map((item) => (
                  <SelectItem key={item.sessionId} value={item.sessionId}>
                    {deviceSessionLabel(item)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            {canGrantProject && canGrantList ? (
              <Select
                value={activeTargetType}
                onValueChange={(value) => {
                  if (value === "project" || value === "list") {
                    setTargetType(value);
                    setTargetId("");
                  }
                }}
              >
                <SelectTrigger aria-label={gt`Access type`}>
                  <SelectValue>
                    {activeTargetType === "project" ? gt`Project list` : gt`Shared list`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="project">
                    <T>Project list</T>
                  </SelectItem>
                  <SelectItem value="list">
                    <T>Shared list</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            ) : null}
            <Select
              value={targetId}
              onValueChange={(value) => {
                if (typeof value === "string") setTargetId(value);
              }}
            >
              <SelectTrigger aria-label={gt`Access target`}>
                <SelectValue>
                  {activeTargetType === "project"
                    ? member
                      ? `${member.environmentLabel ?? member.environmentId} / ${member.title} · ${member.id}`
                      : gt`Choose a project`
                    : (list?.name ?? gt`Choose a shared list`)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {activeTargetType === "project"
                  ? members.map((item) => (
                      <SelectItem
                        key={`${item.environmentId}:${item.id}`}
                        value={`${item.environmentId}:${item.id}`}
                      >
                        {item.environmentLabel ?? item.environmentId} / {item.title} · {item.id}
                      </SelectItem>
                    ))
                  : lists.map((item) => (
                      <SelectItem key={item.id} value={item.id}>
                        {item.name}
                      </SelectItem>
                    ))}
              </SelectPopup>
            </Select>
            <p className="text-xs text-muted-foreground">
              <T>
                Existing grants are not listed here. These actions grant or remove the selected
                access.
              </T>
            </p>
            <div className="flex gap-2">
              <Button
                size="sm"
                disabled={
                  busy ||
                  !!sessions.error ||
                  !session ||
                  (activeTargetType === "project"
                    ? !canGrantProject || !member
                    : !canGrantList || !list)
                }
                onClick={() => change(true)}
              >
                <T>Grant access</T>
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={
                  busy ||
                  !!sessions.error ||
                  !session ||
                  (activeTargetType === "project"
                    ? !canGrantProject || !member
                    : !canGrantList || !list)
                }
                onClick={() => change(false)}
              >
                <T>Remove access</T>
              </Button>
            </div>
          </>
        )}
      </div>
    </SettingsSection>
  );
}

function SharedListEditor({
  environmentId,
  list,
  assets,
  canEdit,
  busy,
  run,
}: {
  environmentId: EnvironmentId;
  list: List;
  assets: readonly Asset[];
  canEdit: boolean;
  busy: boolean;
  run: (command: SharedResourceAdminCommand) => Promise<boolean>;
}) {
  const gt = useGT();
  const [pins, setPins] = useState<readonly SharedResourcePin[]>(list.pins);
  const [review, setReview] = useState(false);
  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-sm font-medium">{list.name}</h3>
        <p className="text-xs text-muted-foreground">{gt`Revision ${{ revision: list.revision }}`}</p>
      </div>
      {canEdit ? (
        <PinsEditor
          assets={assets}
          pins={pins}
          onChange={(value) => {
            setPins(value);
            setReview(false);
          }}
        />
      ) : (
        <PinSummary assets={assets} before={[]} after={list.pins} />
      )}
      {list.canMaintain ? (
        <div className="text-xs text-muted-foreground">
          <p>
            <T>Used by:</T>
          </p>
          {list.usage.length === 0 ? (
            <p>
              <T>No projects</T>
            </p>
          ) : (
            list.usage.map((target) => (
              <p key={`${target.environmentId}:${target.projectId}`}>
                {target.environmentId} / {target.projectId}
              </p>
            ))
          )}
        </div>
      ) : null}
      {canEdit ? (
        review ? (
          <div className="space-y-3 rounded-md border p-3">
            <h4 className="text-sm font-medium">
              <T>Review changes</T>
            </h4>
            <PinSummary
              environmentId={environmentId}
              assets={assets}
              before={list.pins}
              after={pins}
            />
            <p className="text-xs text-muted-foreground">
              <T>
                These changes affect every project listed above. A conflicting edit must be reviewed
                again.
              </T>
            </p>
            <div className="flex gap-2">
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  void (async () => {
                    if (
                      await run({
                        type: "updateList",
                        listId: list.id,
                        expectedRevision: list.revision,
                        pins,
                      })
                    )
                      setReview(false);
                  })()
                }
              >
                <T>Save shared list</T>
              </Button>
              <Button size="sm" variant="outline" onClick={() => setReview(false)}>
                <T>Back</T>
              </Button>
            </div>
          </div>
        ) : (
          <Button size="sm" variant="outline" onClick={() => setReview(true)}>
            <T>Review changes</T>
          </Button>
        )
      ) : null}
    </div>
  );
}

export function ProjectSharedResources({
  members,
}: {
  members: readonly {
    environmentId: EnvironmentId;
    id: ProjectId;
    title: string;
    environmentLabel?: string | null;
  }[];
}) {
  const gt = useGT();
  const [selectedKey, setSelectedKey] = useState("");
  const selected =
    members.find((member) => `${member.environmentId}:${member.id}` === selectedKey) ??
    (members.length === 1 ? members[0] : undefined);
  return (
    <SettingsSection title={gt`Shared assets`}>
      <div className="space-y-4 px-3 py-3 sm:px-4">
        {members.length > 1 ? (
          <Select
            value={selectedKey}
            onValueChange={(value) => {
              if (typeof value === "string") setSelectedKey(value);
            }}
          >
            <SelectTrigger aria-label={gt`Select an exact project`}>
              <SelectValue>
                {selected
                  ? `${selected.environmentLabel ?? selected.environmentId} / ${selected.title}`
                  : gt`Select a project and environment`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {members.map((member) => (
                <SelectItem
                  key={`${member.environmentId}:${member.id}`}
                  value={`${member.environmentId}:${member.id}`}
                >
                  {member.environmentLabel ?? member.environmentId} / {member.title} · {member.id}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
        {selected ? (
          <ProjectResources key={`${selected.environmentId}:${selected.id}`} member={selected} />
        ) : (
          <p className="text-sm text-muted-foreground">
            <T>Select a project and environment to manage its list.</T>
          </p>
        )}
      </div>
    </SettingsSection>
  );
}

function ProjectResources({
  member,
}: {
  member: {
    environmentId: EnvironmentId;
    id: ProjectId;
    title: string;
    environmentLabel?: string | null;
  };
}) {
  const { environments } = useEnvironments();
  const environment = environments.find((item) => item.environmentId === member.environmentId);
  if (
    !environment ||
    environment.connection.phase !== "connected" ||
    environment.serverConfig?.environment.capabilities.sharedResources !== true
  )
    return (
      <p className="text-sm text-muted-foreground">
        <T>Connect this environment with shared resources support to view its project list.</T>
      </p>
    );
  return <ProjectResourcesConnected member={member} />;
}

function ProjectResourcesConnected({
  member,
}: {
  member: {
    environmentId: EnvironmentId;
    id: ProjectId;
    title: string;
    environmentLabel?: string | null;
  };
}) {
  const gt = useGT();
  const environmentId = member.environmentId;
  const catalogQuery = useEnvironmentQuery(sharedResources.catalog({ environmentId, input: {} }));
  const projectQuery = useEnvironmentQuery(
    sharedResources.project({ environmentId, input: { projectId: member.id } }),
  );
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const edit = useAtomCommand(sharedResources.editProject, {
    reportFailure: false,
  });
  const permission = useAtomValue(
    sharedResources.editProject.permissionAtom(environmentId, {
      projectId: member.id,
      expectedAuthority: projectQuery.error
        ? "unavailable"
        : (projectQuery.data?.authority ?? "unavailable"),
      command: { type: "setPins", expectedRevision: 0, pins: [] },
    }),
  );
  const run = async (command: SharedResourceProjectCommand) => {
    if (
      projectQuery.error ||
      catalogQuery.error ||
      !projectQuery.data ||
      !catalogQuery.data ||
      projectQuery.data.authority !== catalogQuery.data.authority
    )
      return false;
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = await edit({
      environmentId,
      input: { projectId: member.id, expectedAuthority: projectQuery.data.authority, command },
    });
    setBusy(false);
    if (AsyncResult.isFailure(result)) {
      setError(
        commandError(
          result,
          gt`The project list could not be saved. Review the latest changes and try again.`,
        ),
      );
      projectQuery.refresh();
      catalogQuery.refresh();
      return false;
    }
    setNotice(gt`Project selection saved. Runtime application has not been verified.`);
    return true;
  };
  if (
    projectQuery.error ||
    catalogQuery.error ||
    projectQuery.isPending ||
    catalogQuery.isPending ||
    !projectQuery.data ||
    !catalogQuery.data
  )
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {projectQuery.error ?? catalogQuery.error ?? gt`Loading project resources…`}
      </p>
    );
  if (projectQuery.data.authority !== catalogQuery.data.authority)
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {gt`The resource authority changed. Refresh the project and catalog to continue.`}{" "}
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            projectQuery.refresh();
            catalogQuery.refresh();
          }}
        >
          <T>Refresh</T>
        </Button>
      </p>
    );
  return (
    <>
      <p className="text-sm font-medium">
        {member.environmentLabel ?? member.environmentId} / {member.title}
      </p>
      <p className="text-xs text-muted-foreground">
        <T>
          The versions below are intended selections. Runtime application has not been verified.
        </T>
      </p>
      <ErrorMessage error={error} />
      {notice ? (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      ) : null}
      <ProjectListEditor
        environmentId={environmentId}
        key={`${projectQuery.data.authority}:${projectQuery.data.revision}:${projectQuery.data.listRevision}`}
        project={projectQuery.data}
        catalog={catalogQuery.data}
        canEdit={
          projectQuery.data.canEdit &&
          permission &&
          projectQuery.data.authority === catalogQuery.data.authority
        }
        busy={busy}
        run={run}
      />
    </>
  );
}

function ProjectListEditor({
  environmentId,
  project,
  catalog,
  canEdit,
  busy,
  run,
}: {
  environmentId: EnvironmentId;
  project: import("@t3tools/contracts").SharedResourceProject;
  catalog: SharedResourceCatalog;
  canEdit: boolean;
  busy: boolean;
  run: (command: SharedResourceProjectCommand) => Promise<boolean>;
}) {
  const gt = useGT();
  const [pins, setPins] = useState<readonly SharedResourcePin[]>(project.pins);
  const [listId, setListId] = useState("");
  const [review, setReview] = useState(false);
  const currentList = catalog.lists.find((list) => list.id === project.listId);
  const nextList = catalog.lists.find((list) => list.id === listId);
  return (
    <div className="space-y-4">
      <div>
        <p className="text-sm font-medium">
          {project.listId
            ? gt`Using shared list: ${{ name: currentList?.name ?? project.listId }}`
            : gt`Project list`}
        </p>
        <p className="text-xs text-muted-foreground">
          {project.listId
            ? gt`Edit the shared list in Shared resources; changes affect all projects using it.`
            : gt`Changes here affect only this project.`}
        </p>
        {project.listId ? (
          <Link className="text-xs underline underline-offset-2" to="/settings/shared-resources">
            <T>Manage shared lists</T>
          </Link>
        ) : null}
      </div>
      {project.listId || !canEdit ? (
        <div className="space-y-2">
          {project.pins.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No resources selected.</T>
            </p>
          ) : (
            project.pins.map((pin) => {
              const asset = catalog.assets.find((item) => item.id === pin.assetId);
              const version = asset?.versions.find((v) => v.version === pin.version);
              const revoked = version?.revoked;
              return (
                <p key={pin.assetId} className="text-sm">
                  {asset?.name ?? pin.assetId} · v{pin.version}
                  {revoked ? (
                    <span className="text-destructive"> · {gt`Revoked`}</span>
                  ) : !version ? (
                    <span className="text-destructive"> · {gt`Unavailable`}</span>
                  ) : null}
                </p>
              );
            })
          )}
        </div>
      ) : (
        <>
          <PinsEditor assets={catalog.assets} pins={pins} onChange={setPins} />
          <Button
            size="sm"
            disabled={busy}
            onClick={() =>
              void run({
                type: "setPins",
                expectedRevision: project.revision,
                pins,
              })
            }
          >
            <T>Save project list</T>
          </Button>
        </>
      )}
      {canEdit && project.listId ? (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            if (
              window.confirm(
                gt`Copy these version selections to this project? The shared list will not be changed.`,
              )
            )
              void run({
                type: "detach",
                expectedRevision: project.revision,
                expectedListRevision: project.listRevision,
              });
          }}
        >
          <T>Copy as this project's list</T>
        </Button>
      ) : null}
      {canEdit && catalog.lists.length > 0 ? (
        <div className="space-y-3 border-t pt-4">
          <h4 className="text-sm font-medium">
            <T>Use a shared list</T>
          </h4>
          <Select
            value={listId}
            onValueChange={(value) => {
              if (typeof value === "string") {
                setListId(value);
                setReview(false);
              }
            }}
          >
            <SelectTrigger aria-label={gt`Shared list`}>
              <SelectValue>{nextList?.name ?? gt`Choose a shared list`}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {catalog.lists.map((list) => (
                <SelectItem key={list.id} value={list.id}>
                  {list.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          {nextList ? (
            review ? (
              <div className="space-y-3 rounded-md border p-3">
                <h4 className="text-sm font-medium">
                  <T>Review project changes</T>
                </h4>
                <PinSummary
                  environmentId={environmentId}
                  assets={catalog.assets}
                  before={project.pins}
                  after={nextList.pins}
                />
                <p className="text-xs text-muted-foreground">
                  <T>Only this project will switch lists.</T>
                </p>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void run({
                      type: "bind",
                      expectedRevision: project.revision,
                      expectedPreviousListRevision: project.listRevision,
                      listId: nextList.id,
                      expectedListRevision: nextList.revision,
                    })
                  }
                >
                  <T>Use this shared list</T>
                </Button>
              </div>
            ) : (
              <Button size="sm" variant="outline" onClick={() => setReview(true)}>
                <T>Review changes</T>
              </Button>
            )
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

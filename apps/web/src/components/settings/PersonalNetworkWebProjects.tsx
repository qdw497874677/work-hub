import { useAtomValue } from "@effect/atom-react";
import { createPersonalNetworkEnvironmentAtoms } from "@t3tools/client-runtime/state/personalNetwork";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthStandardClientScopes,
  CommandId,
  type EnvironmentId,
  type PersonalNetworkProxyPermission,
  type PersonalNetworkWebAccessInput,
  type PersonalNetworkWebAccessResult,
  type PersonalNetworkWebProjectsInput,
  type PersonalNetworkWebProjectsResult,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useClientSettings } from "../../hooks/useSettings";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { useEnvironmentSessionState } from "../../state/session";
import { useEnvironmentHttpBaseUrl } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { randomUUID } from "../../lib/utils";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Textarea } from "../ui/textarea";
import { SettingsRow } from "./settingsLayout";

const network = createPersonalNetworkEnvironmentAtoms(connectionAtomRuntime);
function isInsecureRemoteOrigin(url: URL) {
  return (
    url.protocol === "http:" &&
    url.hostname !== "localhost" &&
    url.hostname !== "[::1]" &&
    !/^127(?:\.\d{1,3}){3}$/.test(url.hostname)
  );
}
type Grant = PersonalNetworkWebAccessResult["grants"][number];
type Project = PersonalNetworkWebProjectsResult["projects"][number];
type AccessInput = PersonalNetworkWebAccessInput;
type ProjectOperation = PersonalNetworkWebProjectsInput["operation"];

export function PersonalNetworkWebProjects({
  environmentId,
  managedAvailable,
  projectFileReadAvailable,
  online,
}: {
  readonly environmentId: EnvironmentId;
  readonly managedAvailable: boolean;
  readonly projectFileReadAvailable: boolean;
  readonly online: boolean;
}) {
  const session = useEnvironmentSessionState(environmentId);
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const permissions = session.data?.permissions ?? session.data?.scopes;
  const owner =
    !session.hasError &&
    session.data?.authenticated === true &&
    AuthStandardClientScopes.every((scope) => permissions?.includes(scope));
  if (!owner) return null;
  let origins: string[];
  try {
    if (!httpBaseUrl) return null;
    const urls = [new URL(window.location.href), new URL(httpBaseUrl)];
    origins = [...new Set(urls.filter(isInsecureRemoteOrigin).map((url) => url.origin))];
  } catch {
    return null;
  }
  if (origins.length === 0) {
    return (
      <WebProjects
        environmentId={environmentId}
        managedAvailable={managedAvailable}
        projectFileReadAvailable={projectFileReadAvailable}
        online={online}
      />
    );
  }
  return (
    <HttpAccessGate
      key={origins.join("|")}
      origins={origins}
      environmentId={environmentId}
      managedAvailable={managedAvailable}
      projectFileReadAvailable={projectFileReadAvailable}
      online={online}
    />
  );
}

function HttpAccessGate({
  origins,
  environmentId,
  managedAvailable,
  projectFileReadAvailable,
  online,
  onStopOuter,
}: {
  readonly origins: readonly string[];
  readonly environmentId: EnvironmentId;
  readonly managedAvailable: boolean;
  readonly projectFileReadAvailable: boolean;
  readonly online: boolean;
  readonly onStopOuter?: () => void;
}) {
  const gt = useGT();
  const origin = origins[0]!;
  const key = `personal-network-http-ack:${origin}`;
  const [allowed, setAllowed] = useState(() => {
    try {
      return sessionStorage.getItem(key) === "yes";
    } catch {
      return false;
    }
  });
  const [storageError, setStorageError] = useState(false);
  function stop() {
    try {
      sessionStorage.removeItem(key);
    } catch {
      setStorageError(true);
    }
    setAllowed(false);
    onStopOuter?.();
  }
  if (allowed)
    return origins.length > 1 ? (
      <HttpAccessGate
        key={origins[1]}
        origins={origins.slice(1)}
        environmentId={environmentId}
        managedAvailable={managedAvailable}
        projectFileReadAvailable={projectFileReadAvailable}
        online={online}
        onStopOuter={stop}
      />
    ) : (
      <WebProjects
        environmentId={environmentId}
        managedAvailable={managedAvailable}
        projectFileReadAvailable={projectFileReadAvailable}
        online={online}
        onStopHttp={stop}
      />
    );
  return (
    <SettingsRow title={gt`Browser project access`} description={gt`This connection uses HTTP.`}>
      <div className="mt-2 space-y-3 text-sm">
        <p className="break-all font-mono text-xs">{origin}</p>
        <p className="text-muted-foreground">{gt`Network observers could read or alter traffic, including your browser session. Use HTTPS when possible.`}</p>
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            try {
              sessionStorage.setItem(key, "yes");
              setStorageError(false);
              setAllowed(true);
            } catch {
              setStorageError(true);
            }
          }}
        >{gt`Continue over HTTP`}</Button>
        {storageError ? (
          <p
            role="alert"
            className="text-destructive"
          >{gt`Could not save this choice for this tab.`}</p>
        ) : null}
      </div>
    </SettingsRow>
  );
}

function WebProjects({
  environmentId,
  managedAvailable,
  projectFileReadAvailable,
  online,
  onStopHttp,
}: {
  readonly environmentId: EnvironmentId;
  readonly managedAvailable: boolean;
  readonly projectFileReadAvailable: boolean;
  readonly online: boolean;
  readonly onStopHttp?: () => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const access = useAtomCommand(network.webAccess, { reportFailure: false });
  const projectsCommand = useAtomCommand(network.webProjects, { reportFailure: false });
  const [targetId, setTargetId] = useState("");
  const [requestMode, setRequestMode] = useState<"legacy" | "managed">("legacy");
  const [approvalMode, setApprovalMode] = useState<"legacy" | "managed" | "">("");
  const [scopeProjectId, setScopeProjectId] = useState("");
  const [scopePermissions, setScopePermissions] = useState<
    readonly PersonalNetworkProxyPermission[]
  >([]);
  const [request, setRequest] = useState("");
  const [expectedEntryId, setExpectedEntryId] = useState("");
  const [requestId, setRequestId] = useState("");
  const [approval, setApproval] = useState("");
  const [output, setOutput] = useState("");
  const [grants, setGrants] = useState<readonly Grant[]>([]);
  const [grantId, setGrantId] = useState("");
  const [projects, setProjects] = useState<readonly Project[]>([]);
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [projectId, setProjectId] = useState("");
  const [title, setTitle] = useState("");
  const [relativePath, setRelativePath] = useState("");
  const [entries, setEntries] = useState<NonNullable<PersonalNetworkWebProjectsResult["entries"]>>(
    [],
  );
  const [entriesLoaded, setEntriesLoaded] = useState(false);
  const [fileText, setFileText] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const selectedGrant = grants.find((grant) => grant.id === grantId && grant.state === "active");
  const selectedPolicy = selectedGrant?.managed ? selectedGrant.policy : undefined;
  const allScopeOptions: { permission: PersonalNetworkProxyPermission; label: string }[] = [
    { permission: "sessions.list", label: gt`list session titles` },
    { permission: "files.read", label: gt`read project text files` },
    { permission: "terminals.list", label: gt`list existing terminals` },
  ];
  const scopeOptions = allScopeOptions.filter(
    ({ permission }) => permission !== "files.read" || projectFileReadAvailable,
  );
  function clearResults() {
    setProjects([]);
    setNextCursor(null);
    setProjectId("");
    setTitle("");
    setEntries([]);
    setEntriesLoaded(false);
    setFileText(null);
    setTruncated(false);
    setRelativePath("");
  }
  const canAccess = useAtomValue(network.webAccess.permissionAtom(environmentId, { type: "list" }));
  const canProjects = useAtomValue(
    network.webProjects.permissionAtom(environmentId, {
      grantId: grantId || "pending",
      operation: { type: "list", cursor: 0 },
    }),
  );
  const canRename = useAtomValue(
    network.webProjects.permissionAtom(environmentId, {
      grantId: grantId || "pending",
      operation: { type: "rename", projectId: projectId || "pending", title, commandId: "pending" },
    }),
  );
  const canListSessions = useAtomValue(
    network.webProjects.permissionAtom(environmentId, {
      grantId: grantId || "pending",
      operation: { type: "sessions.list", projectId: selectedPolicy?.projectId || "pending" },
    }),
  );
  const canListTerminals = useAtomValue(
    network.webProjects.permissionAtom(environmentId, {
      grantId: grantId || "pending",
      operation: { type: "terminals.list", projectId: selectedPolicy?.projectId || "pending" },
    }),
  );
  const canReadFile = useAtomValue(
    network.webProjects.permissionAtom(environmentId, {
      grantId: grantId || "pending",
      operation: {
        type: "files.read",
        projectId: selectedPolicy?.projectId || "pending",
        relativePath: relativePath || "pending",
      },
    }),
  );

  async function runAccess(input: AccessInput) {
    if (busy || !canAccess || (!online && input.type !== "list" && input.type !== "revoke")) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setOutput("");
    const result = await access({ environmentId, input });
    if (AsyncResult.isFailure(result)) {
      clearResults();
      setGrants([]);
      setGrantId("");
      const cause = squashAtomCommandFailure(result);
      setError(cause instanceof Error ? cause.message : gt`Request failed.`);
    } else if (AsyncResult.isSuccess(result)) {
      if (!result.value.ok) {
        clearResults();
        setGrants([]);
        setGrantId("");
        setError(result.value.error ?? gt`Request failed.`);
      } else {
        if (
          selectedGrant &&
          !result.value.grants.some((grant) => grant.id === grantId && grant.state === "active")
        ) {
          clearResults();
          setGrantId("");
        }
        setGrants(result.value.grants);
        if (result.value.bundle) setOutput(result.value.bundle);
        if (input.type === "request") {
          const pending = result.value.grants.find(
            (grant) =>
              grant.targetId === input.targetId &&
              grant.state === "pending" &&
              Boolean(grant.managed) === Boolean(input.managed),
          );
          if (pending) setRequestId(pending.id);
        }
        if (input.type === "activate") setApproval("");
        if (input.type === "revoke") {
          clearResults();
          if (grantId === input.grantId) setGrantId("");
        }
        setNotice(
          input.type === "revoke"
            ? gt`Access revoked.`
            : result.value.bundle
              ? gt`Public message ready to transfer below.`
              : gt`Done.`,
        );
      }
    }
    setBusy(false);
  }

  async function runProjects(operation: ProjectOperation) {
    const permitted =
      operation.type === "sessions.list"
        ? canListSessions
        : operation.type === "terminals.list"
          ? canListTerminals
          : operation.type === "files.read"
            ? canReadFile
            : operation.type === "rename"
              ? canRename
              : canProjects;
    if (busy || !online || !permitted || !grantId.trim()) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setEntries([]);
    setEntriesLoaded(false);
    setFileText(null);
    setTruncated(false);
    const result = await projectsCommand({
      environmentId,
      input: { grantId: grantId.trim(), operation },
    });
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      clearResults();
      setError(cause instanceof Error ? cause.message : gt`Project request failed.`);
    } else if (AsyncResult.isSuccess(result)) {
      if (!result.value.ok) {
        clearResults();
        setError(result.value.error ?? gt`Project request failed.`);
      } else {
        if (operation.type === "list" || operation.type === "read" || operation.type === "rename")
          setProjects(
            operation.type === "list" && operation.cursor !== 0
              ? [...projects, ...result.value.projects]
              : result.value.projects,
          );
        if (operation.type === "list" || operation.type === "read" || operation.type === "rename")
          setNextCursor(result.value.nextCursor);
        if (operation.type === "read") {
          const project = result.value.projects.find((item) => item.id === operation.projectId);
          setProjectId(project?.id ?? "");
          setTitle(project?.title ?? "");
        }
        if (operation.type === "sessions.list" || operation.type === "terminals.list") {
          setEntries(result.value.entries ?? []);
          setEntriesLoaded(true);
          setTruncated(result.value.truncated ?? false);
        }
        if (operation.type === "files.read") {
          setFileText(result.value.text ?? "");
          setTruncated(result.value.truncated ?? false);
        }
        setNotice(operation.type === "rename" ? gt`Project renamed.` : gt`Results loaded.`);
      }
    }
    setBusy(false);
  }

  return (
    <SettingsRow
      title={gt`Browser project access`}
      description={gt`Manage browser authorization for an approved machine. Access lasts at most 24 hours.`}
    >
      <details className="mt-2 text-sm">
        <summary className="cursor-pointer text-muted-foreground">{gt`Manage browser project access`}</summary>
        <div className="mt-4 space-y-5">
          {onStopHttp ? (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">{gt`Stopping HTTP hides these controls; it does not revoke access.`}</p>
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={onStopHttp}
              >{gt`Stop using HTTP`}</Button>
            </div>
          ) : null}
          <p className="text-xs text-muted-foreground">{gt`Transfer public messages through a trusted channel. Never paste private keys or credentials. Refreshing this browser keeps access unless its native session changes.`}</p>
          <p className="text-xs text-muted-foreground">{gt`The browser machine acts for its paired browser. The target machine owns and approves the permission.`}</p>
          {!online ? <p className="text-xs text-muted-foreground">{gt`Not running`}</p> : null}
          <div className="space-y-2">
            <h4 className="font-medium">{gt`1. Request on the browser machine`}</h4>
            <Field label={gt`Target machine ID`}>
              <Input
                disabled={busy}
                value={targetId}
                onChange={(e) => {
                  setTargetId(e.target.value);
                  clearResults();
                  setGrants([]);
                  setGrantId("");
                  setOutput("");
                  setRequestId("");
                  setError(null);
                  setNotice(null);
                }}
              />
            </Field>
            {managedAvailable ? (
              <fieldset className="space-y-2">
                <legend className="font-medium">{gt`Request access type`}</legend>
                <RadioGroup
                  value={requestMode}
                  onValueChange={(value) => {
                    if (value === "legacy" || value === "managed") setRequestMode(value);
                  }}
                >
                  <label className="flex items-center gap-2">
                    <Radio value="legacy" />
                    {gt`Project-title access`}
                  </label>
                  <label className="flex items-center gap-2">
                    <Radio value="managed" />
                    {gt`Project access via trusted entry`}
                  </label>
                </RadioGroup>
                <p className="text-xs text-muted-foreground">{gt`Project-title access can list, read and rename project titles. Trusted entry access is limited to the project and permissions approved by the target.`}</p>
              </fieldset>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !online || !canAccess || !targetId.trim()}
              onClick={() =>
                void runAccess(
                  requestMode === "managed" && managedAvailable
                    ? { type: "request", targetId: targetId.trim(), managed: true }
                    : { type: "request", targetId: targetId.trim() },
                )
              }
            >{gt`Create request`}</Button>
          </div>
          <div className="space-y-2 border-t pt-4">
            <h4 className="font-medium">{gt`2. Approve on the target machine`}</h4>
            <p className="text-xs text-muted-foreground">{gt`The target administrator must independently verify the browser machine's entry ID from its trusted settings and confirm this is the intended target.`}</p>
            <Field label={gt`Browser machine entry ID`}>
              <Input value={expectedEntryId} onChange={(e) => setExpectedEntryId(e.target.value)} />
            </Field>
            <Field label={gt`Public request`}>
              <Textarea
                rows={3}
                value={request}
                onChange={(e) => {
                  setRequest(e.target.value);
                  setApprovalMode("");
                  setScopeProjectId("");
                  setScopePermissions([]);
                }}
              />
            </Field>
            {managedAvailable ? (
              <fieldset className="space-y-2">
                <legend className="font-medium">{gt`Choose the request type to approve`}</legend>
                <RadioGroup
                  value={approvalMode}
                  onValueChange={(value) => {
                    if (value === "legacy" || value === "managed") {
                      setApprovalMode(value);
                      setScopePermissions([]);
                    }
                  }}
                >
                  <label className="flex items-center gap-2">
                    <Radio value="legacy" />
                    {gt`Project-title access`}
                  </label>
                  <label className="flex items-center gap-2">
                    <Radio value="managed" />
                    {gt`Project access via trusted entry`}
                  </label>
                </RadioGroup>
                <p className="text-xs text-muted-foreground">{gt`An existing project-title grant is never upgraded. To broaden access, approve a new request.`}</p>
                {approvalMode === "managed" ? (
                  <div className="space-y-3 rounded-md border p-3">
                    <Field label={gt`Target project ID`}>
                      <Input
                        value={scopeProjectId}
                        onChange={(e) => setScopeProjectId(e.target.value)}
                      />
                    </Field>
                    <fieldset className="space-y-2">
                      <legend className="font-medium">{gt`Allowed actions`}</legend>
                      {scopeOptions.map(({ permission, label }) => (
                        <label key={permission} className="flex items-center gap-2">
                          <Checkbox
                            checked={scopePermissions.includes(permission)}
                            onCheckedChange={(checked) =>
                              setScopePermissions(
                                checked
                                  ? [...scopePermissions, permission]
                                  : scopePermissions.filter((item) => item !== permission),
                              )
                            }
                          />
                          {label}
                        </label>
                      ))}
                    </fieldset>
                    {projectFileReadAvailable ? (
                      <p className="text-xs text-muted-foreground">{gt`Text file reads are limited to a direct child of the project root, without symlinks, up to 1 KiB.`}</p>
                    ) : null}
                  </div>
                ) : null}
              </fieldset>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              disabled={
                busy ||
                !online ||
                !canAccess ||
                !request.trim() ||
                !expectedEntryId.trim() ||
                (managedAvailable &&
                  (!approvalMode ||
                    (approvalMode === "managed" &&
                      (!scopeProjectId.trim() ||
                        scopePermissions.length === 0 ||
                        (!projectFileReadAvailable && scopePermissions.includes("files.read"))))))
              }
              onClick={() =>
                void runAccess({
                  type: "approve",
                  request: request.trim(),
                  expectedEntryId: expectedEntryId.trim(),
                  ...(managedAvailable && approvalMode === "managed"
                    ? {
                        policy: { projectId: scopeProjectId.trim(), permissions: scopePermissions },
                      }
                    : {}),
                })
              }
            >{gt`Approve request`}</Button>
          </div>
          <div className="space-y-2 border-t pt-4">
            <h4 className="font-medium">{gt`3. Activate on the browser machine`}</h4>
            <Field label={gt`Request ID`}>
              <Input value={requestId} onChange={(e) => setRequestId(e.target.value)} />
            </Field>
            <Field label={gt`Public approval`}>
              <Textarea rows={3} value={approval} onChange={(e) => setApproval(e.target.value)} />
            </Field>
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !online || !canAccess || !requestId.trim() || !approval.trim()}
              onClick={() =>
                void runAccess({
                  type: "activate",
                  requestId: requestId.trim(),
                  approval: approval.trim(),
                })
              }
            >{gt`Activate access`}</Button>
          </div>
          {output ? (
            <Field label={gt`Public message to transfer`}>
              <Textarea
                rows={4}
                readOnly
                value={output}
                onFocus={(e) => e.currentTarget.select()}
              />
            </Field>
          ) : null}
          <div className="space-y-2 border-t pt-4">
            <h4 className="font-medium">{gt`Saved access`}</h4>
            <p className="text-xs text-muted-foreground">{gt`Either machine can revoke access. Removal on the target denies access immediately, even if a saved record remains here.`}</p>
            <Button
              size="xs"
              variant="outline"
              disabled={busy || !canAccess}
              onClick={() => void runAccess({ type: "list" })}
            >{gt`Refresh access`}</Button>
            {grants.map((grant) => (
              <div key={grant.id} className="space-y-2 rounded-md border p-3 text-xs">
                <p className="break-all font-mono">{grant.id}</p>
                <p className="break-all text-muted-foreground">{gt`Entry: ${{ entry: grant.entryId }} · Target: ${{ target: grant.targetId }}`}</p>
                <p className="font-medium">
                  {grant.managed ? gt`Project access via trusted entry` : gt`Project-title access`}
                </p>
                {grant.managed && grant.policy ? (
                  <div className="space-y-1 text-muted-foreground">
                    <p className="break-all">{gt`Project ID: ${{ project: grant.policy.projectId }}`}</p>
                    <ul className="list-inside list-disc">
                      {allScopeOptions
                        .filter(({ permission }) => grant.policy?.permissions.includes(permission))
                        .map(({ permission, label }) => (
                          <li key={permission}>{label}</li>
                        ))}
                    </ul>
                  </div>
                ) : null}
                <p className="text-muted-foreground">
                  {grant.state === "pending"
                    ? gt`Pending`
                    : grant.state === "active"
                      ? gt`Active`
                      : gt`Approved`}
                  {" · "}
                  {gt`Expires ${{ time: formatDateTimeTimestamp(new Date(grant.expiresAt).toISOString(), timestampFormat) }}`}
                </p>
                <div className="flex flex-wrap gap-2">
                  {grant.state === "active" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy || !online}
                      onClick={() => {
                        setGrantId(grant.id);
                        clearResults();
                        setError(null);
                        setNotice(null);
                      }}
                    >{gt`Use access`}</Button>
                  ) : null}
                  {grant.state === "pending" ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy || !online}
                      onClick={() => setRequestId(grant.id)}
                    >{gt`Use request ID`}</Button>
                  ) : null}
                  <Button
                    size="xs"
                    variant="destructive-outline"
                    disabled={busy || !canAccess}
                    onClick={() => void runAccess({ type: "revoke", grantId: grant.id })}
                  >{gt`Revoke`}</Button>
                </div>
              </div>
            ))}
          </div>
          {selectedGrant?.managed ? (
            <div className="space-y-3 border-t pt-4">
              <h4 className="font-medium">{gt`Scoped project access`}</h4>
              {!managedAvailable ? (
                <p className="text-xs text-muted-foreground">{gt`This machine does not support trusted entry access.`}</p>
              ) : selectedPolicy ? (
                <>
                  <p className="break-all text-xs text-muted-foreground">{gt`Project ID: ${{ project: selectedPolicy.projectId }}`}</p>
                  <div className="flex flex-wrap gap-2">
                    {selectedPolicy.permissions.includes("sessions.list") ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy || !online || !canListSessions}
                        onClick={() =>
                          void runProjects({
                            type: "sessions.list",
                            projectId: selectedPolicy.projectId,
                          })
                        }
                      >{gt`List session titles`}</Button>
                    ) : null}
                    {selectedPolicy.permissions.includes("terminals.list") ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy || !online || !canListTerminals}
                        onClick={() =>
                          void runProjects({
                            type: "terminals.list",
                            projectId: selectedPolicy.projectId,
                          })
                        }
                      >{gt`List existing terminals`}</Button>
                    ) : null}
                  </div>
                  {selectedPolicy.permissions.includes("files.read") ? (
                    <div className="space-y-2">
                      <Field label={gt`Relative text file path`}>
                        <Input
                          disabled={busy}
                          value={relativePath}
                          onChange={(e) => {
                            setRelativePath(e.target.value);
                            setFileText(null);
                            setTruncated(false);
                          }}
                        />
                      </Field>
                      <p className="text-xs text-muted-foreground">{gt`Direct child of the project root only; no symlinks. Up to 1 KiB.`}</p>
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy || !online || !canReadFile || !relativePath.trim()}
                        onClick={() =>
                          void runProjects({
                            type: "files.read",
                            projectId: selectedPolicy.projectId,
                            relativePath: relativePath.trim(),
                          })
                        }
                      >{gt`Read project text file`}</Button>
                    </div>
                  ) : null}
                  {entriesLoaded ? (
                    entries.length ? (
                      <ul className="space-y-1 rounded-md border p-3">
                        {entries.map((entry) => (
                          <li key={entry.id}>
                            <span>{entry.label}</span>{" "}
                            <span className="break-all font-mono text-xs text-muted-foreground">
                              {entry.id}
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : !truncated ? (
                      <p className="text-xs text-muted-foreground">{gt`No results.`}</p>
                    ) : null
                  ) : null}
                  {entriesLoaded && truncated ? (
                    <p className="text-xs text-muted-foreground">{gt`Only the first page is shown.`}</p>
                  ) : null}
                  {fileText !== null ? (
                    <div className="space-y-1">
                      <pre className="max-h-64 overflow-auto rounded-md border p-3 text-xs whitespace-pre-wrap break-all">
                        {fileText}
                      </pre>
                      {truncated ? (
                        <p className="text-xs text-muted-foreground">{gt`File content truncated.`}</p>
                      ) : null}
                    </div>
                  ) : null}
                </>
              ) : (
                <p className="text-xs text-muted-foreground">{gt`This grant has no saved project scope.`}</p>
              )}
            </div>
          ) : (
            <div className="space-y-2 border-t pt-4">
              <h4 className="font-medium">{gt`Projects`}</h4>
              <Field label={gt`Grant ID`}>
                <Input
                  value={grantId}
                  disabled={busy}
                  onChange={(e) => {
                    setGrantId(e.target.value);
                    clearResults();
                    setError(null);
                    setNotice(null);
                  }}
                />
              </Field>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy || !online || !canProjects || !grantId.trim()}
                  onClick={() => void runProjects({ type: "list", cursor: 0 })}
                >{gt`Load projects`}</Button>
                {nextCursor !== null ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy || !online || !canProjects}
                    onClick={() => void runProjects({ type: "list", cursor: nextCursor })}
                  >{gt`Load more`}</Button>
                ) : null}
              </div>
              {projects.map((project) => (
                <div
                  key={project.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3"
                >
                  <div className="min-w-0">
                    <p className="break-words font-medium">{project.title}</p>
                    <p className="break-all font-mono text-xs text-muted-foreground">
                      {project.id}
                    </p>
                  </div>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy || !online || !canProjects}
                    onClick={() => void runProjects({ type: "read", projectId: project.id })}
                  >{gt`Read project`}</Button>
                </div>
              ))}
              {projectId ? (
                <div className="space-y-2">
                  <Field label={gt`Project title`}>
                    <Input value={title} onChange={(e) => setTitle(e.target.value)} />
                  </Field>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy || !online || !canRename || !title.trim()}
                    onClick={() =>
                      void runProjects({
                        type: "rename",
                        projectId,
                        title: title.trim(),
                        commandId: CommandId.make(randomUUID()),
                      })
                    }
                  >{gt`Rename project`}</Button>
                </div>
              ) : null}
            </div>
          )}
          {error ? (
            <p role="alert" className="break-words text-sm text-destructive">
              {error}
            </p>
          ) : null}
          {notice ? (
            <p role="status" className="text-sm text-muted-foreground">
              {notice}
            </p>
          ) : null}
        </div>
      </details>
    </SettingsRow>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1.5 text-sm font-medium">
      <span>{label}</span>
      {children}
    </label>
  );
}

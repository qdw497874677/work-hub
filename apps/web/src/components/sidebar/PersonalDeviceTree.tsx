import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronRightIcon, FolderIcon, LaptopIcon } from "lucide-react";
import { useState } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/utils";
import { personalDeviceProjects } from "../Sidebar.logic";

export function PersonalDeviceTree({
  primaryEnvironmentId,
  connectedEnvironmentIds,
  serverConfigs,
  projects,
  threads,
  routeThreadKey,
  onOpenThread,
}: {
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>;
  readonly projects: readonly EnvironmentProject[];
  readonly threads: readonly EnvironmentThreadShell[];
  readonly routeThreadKey: string | null;
  readonly onOpenThread: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const devices = personalDeviceProjects({
    primaryEnvironmentId,
    entries: catalog.entries,
    projects,
    threads,
  });
  const [deviceOverrides, setDeviceOverrides] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const [projectOverrides, setProjectOverrides] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const [projectLimits, setProjectLimits] = useState<ReadonlyMap<string, number>>(() => new Map());
  if (devices.length === 0) return null;

  return (
    <section aria-label={gt`My devices`} className="mt-5">
      <div className="px-2.5 pb-1 text-xs font-medium text-sidebar-muted-foreground">
        <T>My devices</T>
      </div>
      {devices.map((device) => {
        const deviceKey = JSON.stringify([primaryEnvironmentId, device.environmentId]);
        const online = device.online && connectedEnvironmentIds.includes(device.environmentId);
        const label = online
          ? serverConfigs.get(device.environmentId)?.environment.label?.trim() || device.label
          : device.label;
        const expanded = online && (deviceOverrides.get(deviceKey) ?? devices.length === 1);
        return (
          <div key={device.environmentId}>
            <button
              type="button"
              disabled={!online}
              aria-expanded={online ? expanded : undefined}
              onClick={() =>
                setDeviceOverrides((current) => new Map(current).set(deviceKey, !expanded))
              }
              className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm text-sidebar-foreground hover:bg-sidebar-row-hover disabled:cursor-default disabled:text-sidebar-muted-foreground"
            >
              <ChevronRightIcon
                aria-hidden
                className={cn("size-3 shrink-0 transition-transform", expanded && "rotate-90")}
              />
              <LaptopIcon aria-hidden className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{label}</span>
              {!online ? (
                <span className="text-xs">
                  <T>Offline</T>
                </span>
              ) : null}
            </button>
            {expanded ? (
              <div className="pl-3">
                {device.projects.length === 0 ? (
                  <p className="px-5 py-2 text-xs text-sidebar-muted-foreground">
                    <T>No projects yet</T>
                  </p>
                ) : (
                  device.projects.map(({ project, threads: projectThreads }) => {
                    const projectKey = JSON.stringify([
                      primaryEnvironmentId,
                      device.environmentId,
                      project.id,
                    ]);
                    const projectExpanded = projectOverrides.get(projectKey) ?? true;
                    const limit = projectLimits.get(projectKey) ?? 5;
                    const visibleThreads = projectThreads.slice(0, limit);
                    const activeThread = projectThreads
                      .slice(limit)
                      .find(
                        (thread) =>
                          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)) ===
                          routeThreadKey,
                      );
                    return (
                      <div key={projectKey}>
                        <button
                          type="button"
                          aria-expanded={projectExpanded}
                          onClick={() =>
                            setProjectOverrides((current) =>
                              new Map(current).set(projectKey, !projectExpanded),
                            )
                          }
                          className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-sidebar-row-hover"
                        >
                          <ChevronRightIcon
                            aria-hidden
                            className={cn(
                              "size-3 shrink-0 transition-transform",
                              projectExpanded && "rotate-90",
                            )}
                          />
                          <FolderIcon
                            aria-hidden
                            className="size-4 shrink-0 text-sidebar-muted-foreground"
                          />
                          <span className="truncate">{project.title}</span>
                        </button>
                        {projectExpanded ? (
                          <div className="pl-7">
                            {projectThreads.length === 0 ? (
                              <p className="px-2 py-1 text-xs text-sidebar-muted-foreground">
                                <T>No threads yet</T>
                              </p>
                            ) : (
                              [...visibleThreads, ...(activeThread ? [activeThread] : [])].map(
                                (thread) => {
                                  const ref = scopeThreadRef(thread.environmentId, thread.id);
                                  const active = scopedThreadKey(ref) === routeThreadKey;
                                  return (
                                    <button
                                      type="button"
                                      key={scopedThreadKey(ref)}
                                      aria-current={active ? "page" : undefined}
                                      onClick={() => onOpenThread(ref)}
                                      className={cn(
                                        "flex h-8 w-full items-center rounded-md px-2 text-left text-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                                        active &&
                                          "bg-sidebar-row-hover font-medium text-sidebar-foreground",
                                      )}
                                    >
                                      <span className="truncate">{thread.title}</span>
                                    </button>
                                  );
                                },
                              )
                            )}
                            {projectThreads.length > limit ? (
                              <button
                                type="button"
                                onClick={() =>
                                  setProjectLimits((current) =>
                                    new Map(current).set(projectKey, limit + 5),
                                  )
                                }
                                className="h-8 rounded-md px-2 text-xs text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
                              >
                                <T>Show more</T>
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    );
                  })
                )}
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

import type { PersonalClusterMembers, PersonalClusterStatus } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronRightIcon, MonitorIcon } from "lucide-react";

import { useEnvironments } from "../../state/environments";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";

export function PersonalClusterDeviceList({
  environmentLabel,
  status,
  joined,
  running,
  remoteMembers,
  extraRoutes,
  localHasDetails,
  joining,
  canCreate,
  showJoin,
  canJoin,
  onSelectLocal,
  onSelectDevice,
  onCreate,
  onJoin,
}: {
  environmentLabel: string;
  status: PersonalClusterStatus;
  joined: boolean;
  running: boolean;
  remoteMembers: PersonalClusterMembers["members"];
  extraRoutes: readonly string[];
  localHasDetails: boolean;
  joining: boolean;
  canCreate: boolean;
  showJoin: boolean;
  canJoin: boolean;
  onSelectLocal: () => void;
  onSelectDevice: (id: string) => void;
  onCreate: () => void;
  onJoin: () => void;
}) {
  const gt = useGT();
  const environments = useEnvironments();
  const populatedGateway =
    joined && status.role === "gateway" && (status.peerIds.length > 0 || remoteMembers.length > 0);
  const localRole = !joined
    ? gt`Not connected to a network`
    : status.role === "gateway"
      ? gt`Center device`
      : gt`Member`;
  const localContent = (
    <>
      <MonitorIcon className="size-6 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium break-words">{environmentLabel}</span>
        <span className="block text-xs text-muted-foreground">
          {gt`This machine`} · {localRole}
          {joined ? <> · {running ? gt`Online` : gt`Offline`}</> : null}
        </span>
      </span>
    </>
  );

  return (
    <>
      <div className="divide-y">
        {localHasDetails ? (
          <button
            type="button"
            onClick={onSelectLocal}
            className="flex w-full items-center gap-3 py-3 text-left hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring"
          >
            {localContent}
            <ChevronRightIcon
              className="size-4 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
          </button>
        ) : (
          <div className="flex items-center gap-3 py-3">{localContent}</div>
        )}
        {remoteMembers.map((member) => (
          <button
            key={member.id}
            type="button"
            onClick={() => onSelectDevice(member.id)}
            className="flex w-full items-center gap-3 py-3 text-left hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring"
          >
            <MonitorIcon className="size-6 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium break-words">
                {member.label ??
                  environments.environments.find((entry) => entry.environmentId === member.id)
                    ?.label ??
                  gt`Device`}
              </span>
              <span className="block text-xs text-muted-foreground">
                {member.role === "gateway" ? gt`Center device` : gt`Member`} ·{" "}
                {member.connected ? gt`Online` : gt`Offline`}
              </span>
            </span>
            <ChevronRightIcon
              className="size-4 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
          </button>
        ))}
        {extraRoutes.map((id) => (
          <button
            key={id}
            type="button"
            onClick={() => onSelectDevice(id)}
            className="flex w-full items-center gap-3 py-3 text-left hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-ring"
          >
            <MonitorIcon className="size-6 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1 text-sm font-medium break-words">
              {environments.environments.find((entry) => entry.environmentId === id)?.label ?? id}
            </span>
            <ChevronRightIcon
              className="size-4 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
          </button>
        ))}
      </div>
      {!joining &&
      joined &&
      status.role === "member" &&
      remoteMembers.some((member) => member.role === "gateway") ? (
        <p className="text-xs text-muted-foreground">{gt`Select the center device to see its details or leave the network.`}</p>
      ) : null}
      {!joining && (!joined || status.role === "gateway" || (showJoin && !populatedGateway)) ? (
        <div className="-mx-3 divide-y border-t sm:-mx-4">
          {!joined || status.role === "gateway" ? (
            <SettingsRow
              className="rounded-none"
              title={gt`Invite another device`}
              description={gt`Create a link for another computer to join this one.`}
              control={
                <Button size="sm" variant="outline" disabled={!canCreate} onClick={onCreate}>
                  {gt`Invite`}
                </Button>
              }
            />
          ) : null}
          {showJoin && !populatedGateway ? (
            <SettingsRow
              className="rounded-none"
              title={gt`Join with a link`}
              description={gt`Use an invitation from the other computer. It will be the center device.`}
              control={
                <Button size="sm" variant="outline" disabled={!canJoin} onClick={onJoin}>
                  {gt`Join`}
                </Button>
              }
            />
          ) : null}
          {populatedGateway ? (
            <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">{gt`To join a different center device, first remove all other devices, including offline devices.`}</p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

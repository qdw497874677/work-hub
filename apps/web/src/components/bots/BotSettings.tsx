import type { BotDetail, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { T, part, plural, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  BookOpenIcon,
  BotIcon,
  CalendarClockIcon,
  ChevronRightIcon,
  FileTextIcon,
  FolderLockIcon,
  HeartPulseIcon,
  LayersIcon,
  MessagesSquareIcon,
  ShieldAlertIcon,
  UsersIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { runtimeModeConfig } from "../chat/runtimeModeConfig";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { BotActiveWorkers } from "./BotActiveWorkers";
import { BotEmergencyStop, BotPolicySettings } from "./BotOperations";
import { BotProfileForm } from "./BotProfileForm";
import { BotMessagingPanel } from "./BotMessagingPanel";
import { BotTemplateActions } from "./BotTemplates";
import { useBotCommands } from "./botCommands";
import type { BotTemplate } from "./botTemplateCodec";
import { useBotTidyLabels } from "./botTidyStatus";

type Panel = "profile" | "soul" | "workers" | "access" | "template" | "status" | "messaging";

function DirectoryRow({
  icon,
  title,
  value,
  onClick,
  disabled,
}: {
  icon: ReactNode;
  title: string;
  value?: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="flex min-h-12 w-full items-center gap-3 px-3 py-3 text-left text-sm transition-colors first:rounded-t-xl last:rounded-b-xl hover:bg-accent/50 focus-visible:relative focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-50 sm:px-4"
    >
      <span className="shrink-0 text-muted-foreground [&_svg]:size-4">{icon}</span>
      <span className="min-w-0 flex-1 font-medium">{title}</span>
      {value != null ? (
        <span className="max-w-[48%] min-w-0 text-right text-xs break-words text-muted-foreground sm:text-sm">
          {value}
        </span>
      ) : null}
      <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

export function BotSettings({
  environmentId,
  detail,
  modelLabel,
  projects,
  canOpenAssets,
  pendingMemory,
  busy,
  act,
  confirmDestructive,
  onTogglePause,
  onRefresh,
  onRemoved,
  onCopy,
  instructions,
}: {
  environmentId: EnvironmentId;
  detail: BotDetail;
  modelLabel: string;
  projects: readonly { id: ProjectId; title: string }[];
  canOpenAssets: boolean;
  pendingMemory: number;
  busy: boolean;
  act: (action: () => Promise<void>) => Promise<void>;
  confirmDestructive: (prompt: string) => Promise<boolean>;
  onTogglePause: () => void;
  onRefresh: () => Promise<void>;
  onRemoved: () => Promise<void>;
  onCopy: (template: BotTemplate) => void;
  instructions: ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const tidyLabels = useBotTidyLabels();
  const commands = useBotCommands(environmentId);
  const settings = useEnvironmentSettings(environmentId);
  const search = useSearch({ from: "/_chat/bots" });
  const navigate = useNavigate();
  const bot = detail.bot;
  const panel = search.panel;
  const openPanel = (next?: Panel) => {
    void navigate({
      to: "/bots",
      search: { env: environmentId, bot: bot.id, section: "settings", panel: next },
      resetScroll: false,
    });
  };
  const openAssets = () => {
    void navigate({ to: "/assets", search: { env: environmentId, project: detail.homeProjectId } });
  };
  const panelTitle = panel === "profile" ? gt`Profile and model` : gt`Identity and instructions`;

  if (panel) {
    return (
      <div className="max-w-3xl space-y-6">
        <div className="space-y-3">
          <Button variant="ghost" size="sm" onClick={() => openPanel()}>
            <ArrowLeftIcon />
            <T>Back to settings</T>
          </Button>
          {panel === "profile" || panel === "soul" ? (
            <h2 className="px-1 text-lg font-semibold">{panelTitle}</h2>
          ) : null}
        </div>
        {panel === "profile" ? (
          <BotProfileForm
            key={`profile:${bot.id}`}
            variant="settings"
            environmentId={environmentId}
            bot={bot}
            canWrite={commands.canWrite}
            submitLabel={gt`Save changes`}
            onSave={async (values) => {
              await commands.update({ botId: bot.id, ...values });
              await onRefresh();
            }}
          />
        ) : null}
        {panel === "soul" ? instructions : null}
        {panel === "messaging" ? (
          <BotMessagingPanel
            environmentId={environmentId}
            botId={bot.id}
            botName={bot.displayName}
          />
        ) : null}
        {panel === "workers" ? (
          <BotPolicySettings
            key={`policy:${bot.id}`}
            environmentId={environmentId}
            bot={bot}
            onRefresh={onRefresh}
          />
        ) : null}
        {panel === "access" ? (
          <SettingsSection
            title={gt`Project access`}
            description={gt`A separate directory uses a Git worktree or, without Git, an empty folder. Direct access lets workers edit the original directory.`}
          >
            {projects.length === 0 ? (
              <SettingsRow title={gt`No projects in this environment.`} />
            ) : (
              projects.map((project) => {
                const mode =
                  detail.grants.find((grant) => grant.projectId === project.id)?.mode ?? "none";
                return (
                  <SettingsRow
                    key={project.id}
                    title={project.title}
                    control={
                      <div className="w-full sm:w-48">
                        <Select
                          value={mode}
                          disabled={!commands.canWrite || busy}
                          onValueChange={(next) => {
                            if (next !== "none" && next !== "direct" && next !== "worktree") return;
                            void act(async () => {
                              if (
                                next === "direct" &&
                                !(await confirmDestructive(
                                  gt`Allow this bot to work directly in the project directory?`,
                                ))
                              )
                                return;
                              if (next === "none" && mode !== "none") {
                                const active = await commands.activeWorkers({
                                  botId: bot.id,
                                  projectId: project.id,
                                });
                                const count = active.length;
                                if (
                                  !(await confirmDestructive(
                                    gt`Revoke access? ${plural({ count }, { one: part`${{ count }} active worker run will not be stopped.`, other: part`${{ count }} active worker runs will not be stopped.` })}`,
                                  ))
                                )
                                  return;
                              }
                              await commands.setGrant({
                                botId: bot.id,
                                projectId: project.id,
                                mode: next === "none" ? null : next,
                              });
                              await onRefresh();
                            });
                          }}
                        >
                          <SelectTrigger size="sm">
                            <SelectValue>
                              {mode === "direct" ? (
                                <T>Direct access</T>
                              ) : mode === "worktree" ? (
                                <T>Separate directory</T>
                              ) : (
                                <T>No access</T>
                              )}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="none">
                              <T>No access</T>
                            </SelectItem>
                            <SelectItem value="worktree">
                              <T>Separate directory</T>
                            </SelectItem>
                            <SelectItem value="direct">
                              <T>Direct access</T>
                            </SelectItem>
                          </SelectPopup>
                        </Select>
                      </div>
                    }
                  />
                );
              })
            )}
            <div className="px-4 py-3">
              <BotActiveWorkers environmentId={environmentId} botId={bot.id} />
            </div>
          </SettingsSection>
        ) : null}
        {panel === "template" ? (
          <SettingsSection
            title={gt`Template`}
            description={gt`Save or share a copy of the profile fields only.`}
          >
            <SettingsRow
              title={gt`Personal template`}
              control={
                <BotTemplateActions
                  onCopy={onCopy}
                  template={{
                    version: 1,
                    displayName: bot.displayName,
                    avatar: bot.avatar,
                    purpose: bot.purpose,
                  }}
                />
              }
            />
          </SettingsSection>
        ) : null}
        {panel === "status" ? (
          <div className="space-y-6">
            <BotEmergencyStop
              key={`stop:${bot.id}`}
              environmentId={environmentId}
              bot={bot}
              onRefresh={onRefresh}
            />
            <SettingsSection
              title={gt`Bot status`}
              description={gt`Pausing stops new requests. Running work is not stopped.`}
            >
              <SettingsRow
                title={bot.paused ? gt`Bot is paused` : gt`Bot is active`}
                description={
                  bot.paused
                    ? gt`Resume this bot to allow Home chats, rooms, and schedules.`
                    : gt`Pause this bot to temporarily stop new turns and dispatches.`
                }
                control={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!commands.canWrite || busy}
                    onClick={onTogglePause}
                  >
                    {bot.paused ? <T>Resume bot</T> : <T>Pause bot</T>}
                  </Button>
                }
              />
              <SettingsRow
                title={gt`Archive bot`}
                description={gt`Hide this bot without deleting its identity or history. Running workers continue and associated schedules are paused. Restoring leaves the bot paused.`}
                control={
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!commands.canArchive || busy}
                    onClick={() =>
                      void act(async () => {
                        if (
                          !(await confirmDestructive(
                            gt`Archive this bot? Its identity and history are kept. Running workers continue, and associated schedules are paused. Memory upkeep permission will be revoked and pending memory changes will become stale. Restoring leaves the bot paused. To resume memory upkeep, save its strategy again after resuming the bot.`,
                          ))
                        )
                          return;
                        await commands.archive({ botId: bot.id, archived: true });
                        await onRemoved();
                      })
                    }
                  >
                    <T>Archive bot</T>
                  </Button>
                }
              />
              <SettingsRow
                title={gt`Delete bot`}
                description={gt`Removes this bot profile from the environment. Its Home files stay on disk.`}
                control={
                  <Button
                    size="sm"
                    variant="destructive-outline"
                    disabled={!commands.canWrite || busy}
                    onClick={() =>
                      void act(async () => {
                        if (
                          !(await confirmDestructive(
                            gt`Delete this bot? Its Home files will be kept.`,
                          ))
                        )
                          return;
                        await commands.remove({ botId: bot.id });
                        await onRemoved();
                      })
                    }
                  >
                    <T>Delete bot</T>
                  </Button>
                }
              />
            </SettingsSection>
          </div>
        ) : null}
      </div>
    );
  }

  const workerLimit = bot.policy?.workerLimit ?? settings.botWorkerLimit;
  const effectiveLimit = Math.min(
    workerLimit,
    settings.botWorkerLimit,
    settings.botDeviceWorkerLimit,
  );
  const grantedProjects = detail.grants.length;
  const tidyStatus = commands.canTidy && detail.tidyStatus ? tidyLabels[detail.tidyStatus] : null;
  return (
    <div className="max-w-3xl space-y-6">
      <SettingsSection title={gt`Bot`}>
        <DirectoryRow
          icon={<BotIcon />}
          title={gt`Profile and model`}
          value={
            <>
              {modelLabel} · {messages(runtimeModeConfig[bot.runtimeMode].label)}
            </>
          }
          onClick={() => openPanel("profile")}
        />
        <DirectoryRow
          icon={<FileTextIcon />}
          title={gt`Identity and instructions`}
          value="SOUL.md"
          disabled={!commands.canReadHome}
          onClick={() => openPanel("soul")}
        />
        <DirectoryRow
          icon={<BookOpenIcon />}
          title={commands.canTidy ? gt`Memory and upkeep` : gt`Bot memory`}
          value={
            tidyStatus || pendingMemory > 0 ? (
              <>
                {tidyStatus}
                {tidyStatus && pendingMemory > 0 ? " · " : null}
                {pendingMemory > 0 ? gt`${{ count: pendingMemory }} pending` : null}
              </>
            ) : undefined
          }
          disabled={!commands.canTidy && !commands.canReadHome}
          onClick={() =>
            void navigate({
              to: "/bots",
              search: commands.canTidy
                ? { env: environmentId, bot: bot.id, section: "memory", tab: "settings" }
                : { env: environmentId, bot: bot.id, section: "memory", layer: "bot" },
            })
          }
        />
      </SettingsSection>
      <SettingsSection title={gt`Work and access`}>
        <DirectoryRow
          icon={<MessagesSquareIcon />}
          title={gt`Messaging channels`}
          disabled={!commands.canMessaging}
          onClick={() => openPanel("messaging")}
        />
        <DirectoryRow
          icon={<UsersIcon />}
          title={gt`Worker settings`}
          value={
            effectiveLimit < workerLimit
              ? gt`Effective limit: ${{ effectiveLimit }} · Saved limit: ${{ workerLimit }}`
              : gt`Concurrent limit · ${{ limit: effectiveLimit }}`
          }
          onClick={() => openPanel("workers")}
        />
        <DirectoryRow
          icon={<FolderLockIcon />}
          title={gt`Project access`}
          value={grantedProjects}
          onClick={() => openPanel("access")}
        />
        <DirectoryRow
          icon={<LayersIcon />}
          title={gt`Skills and MCP`}
          disabled={!canOpenAssets}
          onClick={openAssets}
        />
        <DirectoryRow
          icon={<CalendarClockIcon />}
          title={gt`Schedules`}
          onClick={() =>
            void navigate({
              to: "/bots",
              search: { env: environmentId, bot: bot.id, section: "schedules" },
            })
          }
        />
      </SettingsSection>
      <SettingsSection title={gt`Manage bot`}>
        <DirectoryRow
          icon={<FileTextIcon />}
          title={gt`Template`}
          onClick={() => openPanel("template")}
        />
        <DirectoryRow
          icon={bot.paused ? <ShieldAlertIcon /> : <HeartPulseIcon />}
          title={gt`Status, pause and emergency stop`}
          value={bot.paused ? gt`Paused` : gt`Active`}
          onClick={() => openPanel("status")}
        />
      </SettingsSection>
    </div>
  );
}

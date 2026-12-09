import type {
  BotProfile,
  EnvironmentId,
  ModelSelection,
  ProviderInstanceId,
  RuntimeMode,
} from "@t3tools/contracts";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { cn } from "../../lib/utils";
import { useEnvironmentProviders } from "../../state/environments";
import { useManagedPolicy } from "../../state/managedPolicy";
import {
  runtimeModeLimitsTarget,
  useProviderRuntimeModeLimits,
} from "../../state/runtimeModeLimits";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import {
  resolveCompatibleRuntimeMode,
  resolveRuntimeModeOptions,
  runtimeModeConfig,
} from "../chat/runtimeModeConfig";
import { SettingsGroup } from "../settings/SettingsGroup";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingsRow,
  SettingsSection,
} from "../settings/settingsLayout";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import {
  BOT_AVATAR_PRESETS,
  botAvatarGlyph,
  botTintClassName,
  resolveBotModelSelection,
  suggestBotHandle,
} from "./botPresentation";

export type BotProfileValues = {
  handle: string;
  displayName: string;
  avatar: string;
  purpose: string;
  modelSelection: ModelSelection;
  runtimeMode: RuntimeMode;
};

const AVATAR_SIZE_CLASS = {
  xs: "size-6 rounded-md text-xs",
  sm: "size-8 rounded-lg text-sm",
  md: "size-10 rounded-xl text-base",
  lg: "size-12 rounded-2xl text-xl",
} as const;

export function BotAvatarBadge({
  bot,
  size = "md",
  className,
}: {
  bot: Pick<BotProfile, "avatar" | "displayName" | "handle"> & { readonly id?: string };
  size?: keyof typeof AVATAR_SIZE_CLASS;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center border font-semibold select-none",
        botTintClassName(bot.id || bot.handle || bot.displayName || "bot"),
        AVATAR_SIZE_CLASS[size],
        className,
      )}
    >
      {botAvatarGlyph(bot)}
    </span>
  );
}

export function NewBotDialog({
  open,
  environmentId,
  canWrite,
  onOpenChange,
  onCreate,
}: {
  open: boolean;
  environmentId: EnvironmentId;
  canWrite: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (values: BotProfileValues) => Promise<void>;
}) {
  const gt = useGT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>New bot</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Give this bot a name, purpose, and model runtime. You can open a chat or grant project
              access right after creating it.
            </T>
          </DialogDescription>
        </DialogHeader>
        <BotProfileForm
          key={open ? `create:${environmentId}` : "create:closed"}
          variant="dialog"
          environmentId={environmentId}
          canWrite={canWrite}
          submitLabel={gt`Create bot`}
          onCancel={() => onOpenChange(false)}
          onSave={onCreate}
        />
      </DialogPopup>
    </Dialog>
  );
}

export function BotProfileForm({
  environmentId,
  bot,
  canWrite,
  variant = "settings",
  submitLabel,
  onSave,
  onCancel,
}: {
  environmentId: EnvironmentId;
  bot?: BotProfile;
  canWrite: boolean;
  variant?: "dialog" | "settings";
  submitLabel?: string;
  onSave: (values: BotProfileValues) => Promise<void>;
  onCancel?: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const settings = useEnvironmentSettings(environmentId);
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const managedPolicy = useManagedPolicy(environmentId);

  const [displayName, setDisplayName] = useState(bot?.displayName ?? "");
  const [handle, setHandle] = useState(bot?.handle ?? "");
  const [handleEdited, setHandleEdited] = useState(Boolean(bot));
  const [avatar, setAvatar] = useState(bot?.avatar ?? "");
  const [purpose, setPurpose] = useState(bot?.purpose ?? "");
  const [pickedModelSelection, setPickedModelSelection] = useState<ModelSelection | null>(
    bot?.modelSelection ?? null,
  );
  const [runtimeMode, setRuntimeMode] = useState<RuntimeMode>(
    bot?.runtimeMode ?? settings.defaultRuntimeMode ?? "approval-required",
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const modelSelection = resolveBotModelSelection({
    settings,
    providers,
    entries,
    current: pickedModelSelection,
  });
  const firstEntry = entries[0];
  const shownInstanceId =
    modelSelection?.instanceId ?? firstEntry?.instanceId ?? ("" as ProviderInstanceId);
  const shownModel = modelSelection?.model ?? "";
  const activeEntry = entries.find((entry) => entry.instanceId === modelSelection?.instanceId);
  const modelOptions = getCustomModelOptionsByInstance(
    settings,
    providers,
    modelSelection?.instanceId,
    modelSelection?.model,
  );
  const providerStatusNote =
    activeEntry && !activeEntry.enabled
      ? gt`${{ provider: activeEntry.displayName }} is turned off.`
      : activeEntry && !activeEntry.isAvailable
        ? gt`${{ provider: activeEntry.displayName }} is unavailable.`
        : modelSelection && !activeEntry
          ? gt`This provider is not available on this environment.`
          : null;

  const { mode: effectiveRuntimeMode, modes: supportedModes } = resolveCompatibleRuntimeMode(
    runtimeMode,
    activeEntry?.snapshot.supportedRuntimeModes,
  );
  const limitsTarget = runtimeModeLimitsTarget(environmentId, activeEntry?.instanceId, null);
  const runtimeLimits = useProviderRuntimeModeLimits(limitsTarget);
  const permissionOptions = resolveRuntimeModeOptions(
    supportedModes,
    managedPolicy,
    messages,
    runtimeLimits,
  );
  const activePermissionOption =
    permissionOptions.find((option) => option.mode === effectiveRuntimeMode) ??
    permissionOptions[0];
  const ActivePermissionIcon = runtimeModeConfig[effectiveRuntimeMode].icon;

  const trimmedHandle = handle.trim();
  const handleValid = /^[a-z][a-z0-9_-]{1,31}$/.test(trimmedHandle);
  const canSubmit =
    canWrite && !busy && displayName.trim().length > 0 && handleValid && modelSelection !== null;

  async function submit() {
    if (!modelSelection || !displayName.trim() || !handleValid) return;
    setBusy(true);
    setError(null);
    try {
      await onSave({
        handle: trimmedHandle,
        displayName: displayName.trim(),
        avatar: avatar.trim(),
        purpose: purpose.trim(),
        modelSelection,
        runtimeMode: effectiveRuntimeMode,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setBusy(false);
  }

  const openProviderSetup = (instanceId?: ProviderInstanceId) => {
    if (variant === "dialog") {
      onCancel?.();
    }
    void navigate({
      to: "/settings/providers",
      search: instanceId ? { environmentId, instanceId } : { environmentId },
    });
  };

  const modelControls =
    entries.length > 0 ? (
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <ProviderModelPicker
            environmentId={environmentId}
            disabled={busy}
            activeInstanceId={shownInstanceId}
            model={shownModel}
            lockedProvider={null}
            instanceEntries={entries}
            modelOptionsByInstance={modelOptions}
            isComposerOwned={false}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            onOpenProviderSetup={(instanceId) => openProviderSetup(instanceId)}
            onInstanceModelChange={(instanceId, model) =>
              setPickedModelSelection(pickModelSelection(modelSelection, instanceId, model))
            }
          />
          {modelSelection && activeEntry && !providerStatusNote ? (
            <TraitsPicker
              provider={activeEntry.driverKind}
              models={activeEntry.models}
              model={modelSelection.model}
              modelOptions={modelSelection.options ?? []}
              allowPromptInjectedEffort={false}
              includePlanAgent={selectsPlanAgent(modelSelection.options)}
              disabled={busy}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              onModelOptionsChange={(options) =>
                setPickedModelSelection(
                  createModelSelection(modelSelection.instanceId, modelSelection.model, options),
                )
              }
            />
          ) : null}
        </div>
        {providerStatusNote ? (
          <p className="text-xs text-muted-foreground">{providerStatusNote}</p>
        ) : null}
      </div>
    ) : (
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-muted-foreground">
          <T>No providers configured on this environment.</T>
        </span>
        <Button type="button" size="xs" variant="outline" onClick={() => openProviderSetup()}>
          <T>Open providers</T>
        </Button>
      </div>
    );

  const permissionControl = (
    <Select<RuntimeMode>
      value={effectiveRuntimeMode}
      disabled={busy}
      onValueChange={(value) => {
        if (value) setRuntimeMode(value);
      }}
    >
      <SelectTrigger size="sm" aria-label={gt`Runtime permissions`}>
        <SelectValue>
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <ActivePermissionIcon aria-hidden="true" className="size-3.5 shrink-0 opacity-80" />
            <span className="truncate">{activePermissionOption?.label}</span>
          </span>
        </SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {permissionOptions.map((option) => {
          const OptionIcon = option.icon;
          return (
            <SelectItem
              key={option.mode}
              value={option.mode}
              disabled={option.disabledReason !== undefined}
            >
              <div className="flex items-start gap-2 py-0.5">
                <OptionIcon
                  aria-hidden="true"
                  className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                />
                <div className="min-w-0">
                  <div className="text-sm font-medium">{option.label}</div>
                  <div className="text-xs text-muted-foreground">
                    {option.disabledReason ?? option.description}
                  </div>
                </div>
              </div>
            </SelectItem>
          );
        })}
      </SelectPopup>
    </Select>
  );

  const avatarPicker = (
    <div className="flex flex-wrap items-center gap-2">
      <BotAvatarBadge
        bot={{
          ...(bot ? { id: bot.id } : {}),
          avatar,
          displayName: displayName || gt`Bot`,
          handle: trimmedHandle || "bot",
        }}
        size="md"
      />
      <div className="flex flex-wrap items-center gap-1">
        {BOT_AVATAR_PRESETS.map((preset) => (
          <Button
            key={preset}
            type="button"
            size="icon-xs"
            variant={avatar === preset ? "secondary" : "ghost"}
            aria-label={gt`Use avatar ${{ preset }}`}
            onClick={() => setAvatar(preset)}
          >
            <span>{preset}</span>
          </Button>
        ))}
      </div>
      <Input
        aria-label={gt`Custom avatar`}
        className="w-28"
        maxLength={64}
        placeholder={gt`Emoji or tag`}
        value={avatar}
        onChange={(event) => setAvatar(event.target.value)}
      />
    </div>
  );

  if (variant === "dialog") {
    return (
      <>
        <DialogPanel>
          <fieldset disabled={busy} className="min-w-0 space-y-5">
            <div className="space-y-1.5">
              <Label>
                <T>Icon</T>
              </Label>
              {avatarPicker}
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="bot-dialog-name">
                  <T>Display name</T>
                </Label>
                <Input
                  id="bot-dialog-name"
                  required
                  maxLength={80}
                  placeholder={gt`e.g. Release Steward`}
                  value={displayName}
                  onChange={(event) => {
                    const nextName = event.target.value;
                    setDisplayName(nextName);
                    if (!handleEdited) setHandle(suggestBotHandle(nextName));
                  }}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="bot-dialog-handle">
                  <T>Handle</T>
                </Label>
                <Input
                  id="bot-dialog-handle"
                  required
                  disabled={Boolean(bot)}
                  pattern={String.raw`[a-z][a-z0-9_\-]{1,31}`}
                  placeholder="release-steward"
                  value={handle}
                  onChange={(event) => {
                    setHandleEdited(true);
                    setHandle(event.target.value.toLowerCase());
                  }}
                />
                {!bot ? (
                  <p className="text-xs text-muted-foreground">
                    <T>Lowercase letters, numbers, - or _. Used for @mentions.</T>
                  </p>
                ) : null}
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="bot-dialog-purpose">
                <T>Purpose</T>
              </Label>
              <Textarea
                id="bot-dialog-purpose"
                rows={3}
                maxLength={4000}
                placeholder={gt`What does this bot focus on and keep track of?`}
                value={purpose}
                onChange={(event) => setPurpose(event.target.value)}
              />
            </div>
            <SettingsGroup className="p-3.5" divided={false}>
              <div className="space-y-4">
                <div className="space-y-1.5">
                  <Label>
                    <T>Model</T>
                  </Label>
                  {modelControls}
                </div>
                <div className="space-y-1.5">
                  <Label>
                    <T>Permissions</T>
                  </Label>
                  {permissionControl}
                </div>
              </div>
            </SettingsGroup>
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </fieldset>
        </DialogPanel>
        <DialogFooter>
          {onCancel ? (
            <DialogClose
              render={<Button type="button" variant="outline" size="sm" disabled={busy} />}
            >
              <T>Cancel</T>
            </DialogClose>
          ) : null}
          <Button type="button" size="sm" disabled={!canSubmit} onClick={() => void submit()}>
            {submitLabel ?? <T>Create bot</T>}
          </Button>
        </DialogFooter>
      </>
    );
  }

  return (
    <form
      className="space-y-6"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <SettingsSection title={gt`Identity & Purpose`}>
        <SettingsRow title={gt`Icon`} description={gt`Shown across threads, rooms, and directory.`}>
          {avatarPicker}
        </SettingsRow>
        <SettingsRow
          title={gt`Display name`}
          control={
            <div className="w-full sm:w-64">
              <Input
                aria-label={gt`Display name`}
                required
                maxLength={80}
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
              />
            </div>
          }
        />
        <SettingsRow
          title={gt`Handle`}
          description={gt`Used for @mentions across threads and groups.`}
          control={
            <div className="w-full sm:w-64">
              <Input
                aria-label={gt`Handle`}
                required
                disabled={Boolean(bot)}
                pattern={String.raw`[a-z][a-z0-9_\-]{1,31}`}
                value={handle}
                onChange={(event) => setHandle(event.target.value.toLowerCase())}
              />
            </div>
          }
        />
        <SettingsRow
          title={gt`Purpose`}
          description={gt`Shared in the bot's context on every conversation turn.`}
        >
          <Textarea
            aria-label={gt`Purpose`}
            rows={3}
            maxLength={4000}
            value={purpose}
            onChange={(event) => setPurpose(event.target.value)}
          />
        </SettingsRow>
      </SettingsSection>

      <SettingsSection title={gt`Model & Permissions`}>
        <SettingsRow
          title={gt`Model`}
          description={gt`Select the provider and model this bot runs on.`}
          control={modelControls}
        />
        <SettingsRow
          title={gt`Runtime permissions`}
          description={gt`Execution mode for new chats, rooms, and scheduled runs.`}
          control={<div className="w-full sm:w-60">{permissionControl}</div>}
        />
      </SettingsSection>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={!canSubmit}>
          {submitLabel ?? <T>Save changes</T>}
        </Button>
        {onCancel ? (
          <Button type="button" size="sm" variant="outline" onClick={onCancel}>
            <T>Cancel</T>
          </Button>
        ) : null}
      </div>
    </form>
  );
}

import type {
  BotProfile,
  EnvironmentId,
  ModelSelection,
  ProviderInstanceId,
  RuntimeMode,
} from "@t3tools/contracts";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { Equal } from "effect";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance, selectsPlanAgent } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { cn } from "../../lib/utils";
import { useEnvironmentProviders, useEnvironments } from "../../state/environments";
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
import { Badge } from "../ui/badge";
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
import { BotTemplates, useBotRoleTemplates } from "./BotTemplates";
import { useBotDraftGuard } from "./useBotDraftGuard";

export type BotProfileValues = {
  handle: string;
  displayName: string;
  avatar: string;
  purpose: string;
  modelSelection: ModelSelection;
  runtimeMode: RuntimeMode;
};
export type BotProfileChanges = Partial<Omit<BotProfileValues, "handle">>;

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
  existingBots = [],
  initialProfile,
  requireModelChoice = false,
  onOpenChange,
  onCreate,
}: {
  open: boolean;
  environmentId: EnvironmentId;
  canWrite: boolean;
  existingBots?: readonly BotProfile[];
  initialProfile?: Pick<BotProfileValues, "handle" | "displayName" | "purpose"> & {
    avatar?: string;
  };
  requireModelChoice?: boolean;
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
            {requireModelChoice ? (
              <T>
                Only display name, icon and purpose are imported. Review them before creating the
                bot.
              </T>
            ) : initialProfile ? (
              <T>
                Review this untrusted suggestion and choose the model and permissions before
                creating the bot.
              </T>
            ) : (
              <T>
                Choose a starting point, then adjust the profile and runtime for this environment.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <BotProfileForm
          key={open ? `create:${environmentId}` : "create:closed"}
          variant="dialog"
          environmentId={environmentId}
          canWrite={canWrite}
          existingBots={existingBots}
          {...(initialProfile === undefined ? {} : { initialProfile })}
          requireModelChoice={requireModelChoice}
          submitLabel={gt`Create bot`}
          onCancel={() => onOpenChange(false)}
          onSave={onCreate}
        />
      </DialogPopup>
    </Dialog>
  );
}

export function BotProfileForm(
  props: {
    environmentId: EnvironmentId;
    canWrite: boolean;
    existingBots?: readonly BotProfile[];
    initialProfile?: Pick<BotProfileValues, "handle" | "displayName" | "purpose"> & {
      avatar?: string;
    };
    requireModelChoice?: boolean;
    submitLabel?: string;
    onCancel?: () => void;
  } & (
    | { variant: "dialog"; bot?: never; onSave: (values: BotProfileValues) => Promise<void> }
    | {
        variant?: "settings";
        bot: BotProfile;
        onSave: (values: BotProfileChanges) => Promise<void>;
      }
  ),
) {
  const {
    environmentId,
    bot,
    existingBots = [],
    initialProfile,
    requireModelChoice = false,
    canWrite,
    variant = "settings",
    submitLabel,
    onCancel,
  } = props;
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const environmentLabel =
    environments.find((entry) => entry.environmentId === environmentId)?.label ?? environmentId;
  const settings = useEnvironmentSettings(environmentId);
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const managedPolicy = useManagedPolicy(environmentId);

  const [displayNameDraft, setDisplayName] = useState<string | null>(
    initialProfile?.displayName ?? null,
  );
  const [handle, setHandle] = useState(bot?.handle ?? initialProfile?.handle ?? "");
  const [handleEdited, setHandleEdited] = useState(Boolean(bot || initialProfile));
  const [avatarDraft, setAvatar] = useState<string | null>(initialProfile?.avatar ?? null);
  const [purposeDraft, setPurpose] = useState<string | null>(initialProfile?.purpose ?? null);
  const displayName = displayNameDraft ?? bot?.displayName ?? "";
  const avatar = avatarDraft ?? bot?.avatar ?? "";
  const purpose = purposeDraft ?? bot?.purpose ?? "";
  const [pickedModelSelection, setPickedModelSelection] = useState<ModelSelection | null>(
    bot?.modelSelection ?? null,
  );
  const [runtimeModeDraft, setRuntimeMode] = useState<RuntimeMode>(
    bot?.runtimeMode ?? "full-access",
  );
  const [modelEdited, setModelEdited] = useState(false);
  const [permissionEdited, setPermissionEdited] = useState(false);
  const [template, setTemplate] = useState("blank");
  const roleTemplates = useBotRoleTemplates();
  const [templateNeedsModelChoice, setTemplateNeedsModelChoice] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  const runtimeMode = bot && !permissionEdited ? bot.runtimeMode : runtimeModeDraft;
  const modelSelection = resolveBotModelSelection({
    settings,
    providers,
    entries,
    current: bot && !modelEdited ? bot.modelSelection : pickedModelSelection,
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

  const { mode: compatibleRuntimeMode, modes: supportedModes } = resolveCompatibleRuntimeMode(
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
  const effectiveRuntimeMode =
    permissionOptions.find(
      (option) => option.mode === compatibleRuntimeMode && !option.disabledReason,
    )?.mode ??
    permissionOptions.find((option) => !option.disabledReason)?.mode ??
    compatibleRuntimeMode;
  const activePermissionOption =
    permissionOptions.find((option) => option.mode === effectiveRuntimeMode) ??
    permissionOptions[0];
  const ActivePermissionIcon = runtimeModeConfig[effectiveRuntimeMode].icon;

  const trimmedHandle = handle.trim();
  const handleValid =
    /^[a-z][a-z0-9_-]{1,31}$/.test(trimmedHandle) &&
    (Boolean(bot) ||
      (trimmedHandle !== "everyone" &&
        !existingBots.some((existing) => existing.handle.toLowerCase() === trimmedHandle)));
  const permissionAllowed = permissionOptions.some(
    (option) => option.mode === effectiveRuntimeMode && !option.disabledReason,
  );
  const canSubmit =
    canWrite &&
    !busy &&
    displayName.trim().length > 0 &&
    (!(requireModelChoice || templateNeedsModelChoice) || modelEdited) &&
    handleValid &&
    (Boolean(bot) ||
      (modelSelection !== null &&
        Boolean(activeEntry?.enabled && activeEntry.isAvailable) &&
        permissionAllowed)) &&
    (!permissionEdited || (permissionAllowed && runtimeMode === effectiveRuntimeMode));

  const dirty =
    props.variant !== "dialog" &&
    ((displayNameDraft !== null && displayName !== props.bot.displayName) ||
      (avatarDraft !== null && avatar !== props.bot.avatar) ||
      (purposeDraft !== null && purpose !== props.bot.purpose) ||
      (modelEdited && !Equal.equals(modelSelection, props.bot.modelSelection)) ||
      (permissionEdited && runtimeMode !== props.bot.runtimeMode));
  useBotDraftGuard(dirty, gt`Leave without saving? Your changes to this profile are lost.`);

  async function submit() {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      if (props.variant === "dialog") {
        if (!modelSelection) {
          setBusy(false);
          return;
        }
        await props.onSave({
          handle: trimmedHandle,
          displayName: displayName.trim(),
          avatar: avatar.trim(),
          purpose: purpose.trim(),
          modelSelection,
          runtimeMode: effectiveRuntimeMode,
        });
      } else {
        const changes: BotProfileChanges = {};
        if (displayNameDraft !== null && displayName.trim() !== props.bot.displayName)
          changes.displayName = displayName.trim();
        if (avatarDraft !== null && avatar.trim() !== props.bot.avatar)
          changes.avatar = avatar.trim();
        if (purposeDraft !== null && purpose.trim() !== props.bot.purpose)
          changes.purpose = purpose.trim();
        if (
          modelEdited &&
          modelSelection &&
          !Equal.equals(modelSelection, props.bot.modelSelection)
        )
          changes.modelSelection = modelSelection;
        if (permissionEdited && effectiveRuntimeMode !== props.bot.runtimeMode)
          changes.runtimeMode = effectiveRuntimeMode;
        await props.onSave(changes);
        setDisplayName(null);
        setAvatar(null);
        setPurpose(null);
        setModelEdited(false);
        setPermissionEdited(false);
        setSaved(true);
      }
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
            disabled={busy || (variant !== "dialog" && !canWrite)}
            activeInstanceId={shownInstanceId}
            model={shownModel}
            lockedProvider={null}
            instanceEntries={entries}
            modelOptionsByInstance={modelOptions}
            isComposerOwned={false}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            onOpenProviderSetup={(instanceId) => openProviderSetup(instanceId)}
            onInstanceModelChange={(instanceId, model) => {
              setModelEdited(true);
              setPickedModelSelection(pickModelSelection(modelSelection, instanceId, model));
            }}
          />
          {modelSelection && activeEntry && !providerStatusNote ? (
            <TraitsPicker
              provider={activeEntry.driverKind}
              models={activeEntry.models}
              model={modelSelection.model}
              modelOptions={modelSelection.options ?? []}
              allowPromptInjectedEffort={false}
              includePlanAgent={selectsPlanAgent(modelSelection.options)}
              disabled={busy || (variant !== "dialog" && !canWrite)}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              onModelOptionsChange={(options) => {
                setModelEdited(true);
                setPickedModelSelection(
                  createModelSelection(modelSelection.instanceId, modelSelection.model, options),
                );
              }}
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
    <div className="space-y-1.5">
      <Select<RuntimeMode>
        value={effectiveRuntimeMode}
        disabled={busy || (variant !== "dialog" && !canWrite)}
        onValueChange={(value) => {
          if (value) {
            setPermissionEdited(true);
            setRuntimeMode(value);
          }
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
      {bot && !permissionEdited && runtimeMode !== effectiveRuntimeMode ? (
        <p className="text-xs text-muted-foreground">
          <T>
            The saved permission is unavailable for this provider or policy. It will not be changed
            unless you choose a new permission.
          </T>
        </p>
      ) : null}
      {permissionEdited && runtimeMode !== effectiveRuntimeMode ? (
        <p role="alert" className="text-xs text-destructive">
          <T>Choose an available permission for the selected provider.</T>
        </p>
      ) : null}
    </div>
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
        <DialogPanel scrollFade={false}>
          <fieldset disabled={busy} className="min-w-0 space-y-4">
            {!initialProfile ? (
              <div className="space-y-2">
                <Label>
                  <T>Start from a template</T>
                </Label>
                <div className="flex flex-wrap gap-2">
                  {[
                    { id: "blank", displayName: gt`Blank`, purpose: "" },
                    ...roleTemplates.filter((item) => item.id === "developer"),
                  ].map((item) => (
                    <Button
                      key={item.id}
                      type="button"
                      variant={template === item.id ? "secondary" : "outline"}
                      aria-pressed={template === item.id}
                      onClick={() => {
                        setTemplate(item.id);
                        setDisplayName(item.id === "blank" ? "" : item.displayName);
                        setAvatar("");
                        setPurpose(item.purpose);
                        setTemplateNeedsModelChoice(false);
                        setHandleEdited(false);
                        setHandle(
                          item.id === "blank"
                            ? ""
                            : suggestBotHandle(
                                item.displayName,
                                existingBots.map((existing) => existing.handle),
                              ),
                        );
                      }}
                    >
                      {item.displayName}
                    </Button>
                  ))}
                  <BotTemplates
                    canCreate={canWrite}
                    onUse={(item, source) => {
                      setTemplate(
                        source === "role"
                          ? (roleTemplates.find((role) => role.displayName === item.displayName)
                              ?.id ?? "blank")
                          : "blank",
                      );
                      setDisplayName(item.displayName);
                      setAvatar(item.avatar);
                      setPurpose(item.purpose);
                      setHandleEdited(false);
                      setHandle(
                        suggestBotHandle(
                          item.displayName,
                          existingBots.map((existing) => existing.handle),
                        ),
                      );
                      setTemplateNeedsModelChoice(source !== "role");
                      if (source !== "role") setModelEdited(false);
                    }}
                  />
                </div>
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label>
                <T>Environment</T>
              </Label>
              <p className="text-sm">{environmentLabel}</p>
            </div>
            <div className="space-y-1.5">
              <Label>
                <T>Icon</T>
              </Label>
              <details className="group">
                <summary className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground">
                  <BotAvatarBadge
                    bot={{
                      avatar,
                      displayName: displayName || gt`Bot`,
                      handle: trimmedHandle || "bot",
                    }}
                    size="sm"
                  />
                  <T>Choose an icon</T>
                </summary>
                <div className="pt-2">{avatarPicker}</div>
              </details>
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
                    if (!handleEdited)
                      setHandle(
                        suggestBotHandle(
                          nextName,
                          existingBots.map((existing) => existing.handle),
                        ),
                      );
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
                {trimmedHandle && !handleValid ? (
                  <p role="alert" className="text-xs text-destructive">
                    <T>Choose a valid handle that is not already in use or reserved.</T>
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
              <p className="text-xs text-muted-foreground">
                <T>
                  This description initializes SOUL.md. Edit instructions later in Settings →
                  Identity and instructions.
                </T>
              </p>
            </div>
            <SettingsGroup className="p-3.5" divided={false}>
              <div className="space-y-4">
                <div className="space-y-1.5">
                  <Label>
                    <T>Model</T>
                  </Label>
                  {modelControls}
                  {(requireModelChoice || templateNeedsModelChoice) && !modelEdited ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-xs text-muted-foreground">
                        <T>Choose a model for this new bot, or confirm the suggested model.</T>
                      </p>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={
                          !modelSelection || !activeEntry?.enabled || !activeEntry.isAvailable
                        }
                        onClick={() => setModelEdited(true)}
                      >
                        <T>Use suggested model</T>
                      </Button>
                    </div>
                  ) : null}
                </div>
                <div className="space-y-1.5">
                  <Label>
                    <T>Permissions</T>
                  </Label>
                  {permissionControl}
                  <p className="text-xs text-muted-foreground">
                    <T>
                      You can change this permission. Full access allows commands and edits without
                      prompts and does not replace environment authorization.
                    </T>
                  </p>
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
          <div className="min-w-0 flex-1 text-xs text-muted-foreground">
            {busy ? (
              <p role="status">
                <T>Creating bot…</T>
              </p>
            ) : (
              <>
                <p>
                  <T>Runtime for this bot</T>
                </p>
                <p className="break-words font-medium text-foreground">
                  {activeEntry?.displayName ?? gt`No provider`} · {shownModel || gt`No model`} ·{" "}
                  {activePermissionOption?.label}
                </p>
                {requireModelChoice ? (
                  <p className="mt-1">
                    <T>
                      You can change this permission. Full access allows commands and edits without
                      prompts and does not replace environment authorization.
                    </T>
                  </p>
                ) : null}
              </>
            )}
          </div>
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
      <fieldset disabled={busy || !canWrite} className="min-w-0 space-y-6">
        <SettingsSection title={gt`Identity & Purpose`}>
          <SettingsRow
            title={gt`Icon`}
            description={gt`Shown across threads, rooms, and directory.`}
          >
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
            description={gt`This description does not overwrite instructions. Edit them in Settings → Identity and instructions.`}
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
      </fieldset>

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={!canSubmit}>
          {busy ? <T>Saving…</T> : (submitLabel ?? <T>Save changes</T>)}
        </Button>
        {saved && !dirty ? (
          <Badge variant="success" size="sm" role="status">
            <T>Saved</T>
          </Badge>
        ) : null}
        {onCancel ? (
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onCancel}>
            <T>Cancel</T>
          </Button>
        ) : null}
      </div>
    </form>
  );
}

import type { BotProfile, EnvironmentId, ModelSelection, RuntimeMode } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

export type BotProfileValues = {
  handle: string;
  displayName: string;
  avatar: string;
  purpose: string;
  modelSelection: ModelSelection;
  runtimeMode: RuntimeMode;
};

export function BotProfileForm({
  environmentId,
  bot,
  canWrite,
  onSave,
  onCancel,
}: {
  environmentId: EnvironmentId;
  bot?: BotProfile;
  canWrite: boolean;
  onSave: (values: BotProfileValues) => Promise<void>;
  onCancel: () => void;
}) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const [handle, setHandle] = useState(bot?.handle ?? "");
  const [displayName, setDisplayName] = useState(bot?.displayName ?? "");
  const [avatar, setAvatar] = useState(bot?.avatar ?? "");
  const [purpose, setPurpose] = useState(bot?.purpose ?? "");
  const [modelSelection, setModelSelection] = useState<ModelSelection | null>(
    bot?.modelSelection ?? settings.defaultModelSelection ?? null,
  );
  const [runtimeMode, setRuntimeMode] = useState<RuntimeMode>(
    bot?.runtimeMode ?? "approval-required",
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const options = getCustomModelOptionsByInstance(
    settings,
    providers,
    modelSelection?.instanceId,
    modelSelection?.model,
  );
  async function submit() {
    if (!modelSelection) return;
    setBusy(true);
    setError(null);
    try {
      await onSave({ handle, displayName, avatar, purpose, modelSelection, runtimeMode });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setBusy(false);
  }
  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="space-y-1.5 text-sm">
          <span>
            <T>Display name</T>
          </span>
          <Input
            required
            maxLength={80}
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
          />
        </label>
        <label className="space-y-1.5 text-sm">
          <span>
            <T>Handle</T>
          </span>
          <Input
            required
            disabled={!!bot}
            pattern={String.raw`[a-z][a-z0-9_\-]{1,31}`}
            value={handle}
            onChange={(e) => setHandle(e.target.value)}
          />
        </label>
      </div>
      <label className="block space-y-1.5 text-sm">
        <span>
          <T>Avatar</T>
        </span>
        <Input
          maxLength={64}
          placeholder={gt`Emoji or short label`}
          value={avatar}
          onChange={(e) => setAvatar(e.target.value)}
        />
      </label>
      <label className="block space-y-1.5 text-sm">
        <span>
          <T>Purpose</T>
        </span>
        <Textarea maxLength={4000} value={purpose} onChange={(e) => setPurpose(e.target.value)} />
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1.5 text-sm">
          <span>
            <T>Model</T>
          </span>
          <div>
            {modelSelection ? (
              <ProviderModelPicker
                environmentId={environmentId}
                activeInstanceId={modelSelection.instanceId}
                model={modelSelection.model}
                lockedProvider={null}
                instanceEntries={entries}
                modelOptionsByInstance={options}
                onInstanceModelChange={(instanceId, model) =>
                  setModelSelection({ instanceId, model })
                }
              />
            ) : (
              <span className="text-muted-foreground">
                <T>Set a default model in Settings first.</T>
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            <T>
              Agent-initiated Bot messages, project dispatch, and scheduling require local OpenCode
              V2. Other providers can still be used for chat.
            </T>
          </p>
        </div>
        <label className="space-y-1.5 text-sm">
          <span>
            <T>Runtime permissions</T>
          </span>
          <Select
            value={runtimeMode}
            onValueChange={(value) => {
              if (value) setRuntimeMode(value);
            }}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="approval-required">
                <T>Ask for approval</T>
              </SelectItem>
              <SelectItem value="auto-accept-edits">
                <T>Accept edits automatically</T>
              </SelectItem>
              <SelectItem value="auto">
                <T>Auto</T>
              </SelectItem>
              <SelectItem value="full-access">
                <T>Full access</T>
              </SelectItem>
            </SelectPopup>
          </Select>
        </label>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" disabled={!canWrite || busy || !modelSelection}>
          <T>Save</T>
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
      </div>
    </form>
  );
}

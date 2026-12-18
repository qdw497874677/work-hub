import {
  CommandId,
  type BotEmergencyStopResult,
  type BotPolicy,
  type BotProfile,
  type EnvironmentId,
} from "@t3tools/contracts";
import { pickModelSelection } from "@t3tools/shared/model";
import { MAX_BOT_WORKER_LIMIT } from "@t3tools/contracts/settings";
import { useNavigate } from "@tanstack/react-router";
import { Equal } from "effect";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { requestConfirmDialog } from "../../confirmDialog";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { SettingsGroup } from "../settings/SettingsGroup";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { useBotCommands } from "./botCommands";
import { useBotDraftGuard } from "./useBotDraftGuard";

export function BotPolicySettings({
  environmentId,
  bot,
  onRefresh,
}: {
  environmentId: EnvironmentId;
  bot: BotProfile;
  onRefresh: () => Promise<void>;
}) {
  const commands = useBotCommands(environmentId);
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const [snapshot, setSnapshot] = useState(() => ({
    revision: bot.policyRevision ?? 0,
    policy: bot.policy ?? { workerLimit: null, workerModel: null, inspections: false },
  }));
  const [draft, setDraft] = useState<BotPolicy>(() => snapshot.policy);
  const [limit, setLimit] = useState(() => snapshot.policy.workerLimit?.toString() ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const model = draft.workerModel ?? bot.modelSelection;
  const selectedProvider = entries.find((entry) => entry.instanceId === model.instanceId);
  const selectedModelName =
    selectedProvider?.models.find((entry) => entry.slug === model.model)?.name ?? model.model;
  const selectedModelLabel = selectedProvider
    ? `${selectedProvider.displayName} · ${selectedModelName}`
    : selectedModelName;
  const options = getCustomModelOptionsByInstance(
    settings,
    providers,
    model.instanceId,
    model.model,
  );
  const validLimit =
    limit === "" ||
    (/^\d+$/.test(limit) && Number(limit) >= 1 && Number(limit) <= MAX_BOT_WORKER_LIMIT);
  const stale = (bot.policyRevision ?? 0) !== snapshot.revision;
  const dirty =
    limit !== (snapshot.policy.workerLimit?.toString() ?? "") ||
    draft.inspections !== snapshot.policy.inspections ||
    !Equal.equals(draft.workerModel, snapshot.policy.workerModel);
  useBotDraftGuard(dirty, gt`Leave without saving? Your changes to these settings are lost.`);
  return (
    <SettingsSection
      title={gt`Worker settings`}
      description={gt`Choose a model for automatic workers and a limit for all of this bot's workers.`}
      variant="plain"
    >
      <SettingsGroup className="space-y-4 p-4" divided={false}>
        <div className="space-y-2">
          <p className="text-sm font-medium">
            <T>Automatic worker agent and model</T>
          </p>
          <div className="flex flex-wrap gap-2">
            <ProviderModelPicker
              environmentId={environmentId}
              disabled={busy || !commands.canSetPolicy}
              activeInstanceId={model.instanceId}
              model={model.model}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={options}
              isComposerOwned={false}
              onInstanceModelChange={(instanceId, selected) =>
                setDraft({ ...draft, workerModel: pickModelSelection(model, instanceId, selected) })
              }
            />
            {draft.workerModel ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !commands.canSetPolicy}
                onClick={() => setDraft({ ...draft, workerModel: null })}
              >
                <T>Use bot default</T>
              </Button>
            ) : null}
          </div>
          <p className="break-words [overflow-wrap:anywhere] text-sm">{selectedModelLabel}</p>
          <p className="text-xs text-muted-foreground">
            {draft.workerModel ? (
              <T>Selected for automatic workers.</T>
            ) : (
              <T>Using the bot's model.</T>
            )}
          </p>
        </div>
        <div className="space-y-2">
          <label htmlFor="bot-worker-limit" className="text-sm font-medium">
            <T>Concurrent worker limit</T>
          </label>
          <div className="w-32">
            <Input
              id="bot-worker-limit"
              type="number"
              min={1}
              max={MAX_BOT_WORKER_LIMIT}
              placeholder={gt`Inherit`}
              disabled={busy || !commands.canSetPolicy}
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            {gt`Applies to all of this bot's workers. Leave blank to inherit the environment limit, or choose 1–${{ max: MAX_BOT_WORKER_LIMIT }}.`}
          </p>
          {validLimit && limit !== "" && Number(limit) > settings.botWorkerLimit ? (
            <p className="text-xs text-muted-foreground">
              {gt`The environment limit is ${{ limit: settings.botWorkerLimit }}; it takes precedence over this setting.`}
            </p>
          ) : null}
        </div>
        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-medium">
              <T>Inspection suggestions</T>
            </p>
            <p className="text-xs text-muted-foreground">
              <T>Opt in to read-only suggestions about items that may need attention.</T>
            </p>
          </div>
          <Switch
            aria-label={gt`Inspection suggestions`}
            checked={draft.inspections}
            disabled={busy || !commands.canSetPolicy}
            onCheckedChange={(inspections) => setDraft({ ...draft, inspections })}
          />
        </div>
        {stale ? (
          <p role="alert" className="text-xs text-warning-foreground">
            <T>Settings changed elsewhere. Your draft is preserved; reload it before saving.</T>
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            disabled={busy || !commands.canSetPolicy || !validLimit || stale}
            onClick={() => {
              setBusy(true);
              setError(null);
              setSaved(false);
              void commands
                .setPolicy({
                  botId: bot.id,
                  expectedRevision: snapshot.revision,
                  policy: { ...draft, workerLimit: limit === "" ? null : Number(limit) },
                })
                .then(async (updated) => {
                  const next = {
                    revision: updated.policyRevision ?? 0,
                    policy: updated.policy ?? {
                      workerLimit: null,
                      workerModel: null,
                      inspections: false,
                    },
                  };
                  setSnapshot(next);
                  setDraft(next.policy);
                  setLimit(next.policy.workerLimit?.toString() ?? "");
                  await onRefresh();
                  setSaved(true);
                })
                .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
                .finally(() => setBusy(false));
            }}
          >
            <T>Save settings</T>
          </Button>
          {saved && !dirty && !stale && !error ? (
            <Badge variant="success" size="sm" role="status">
              <T>Saved</T>
            </Badge>
          ) : null}
          {stale ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                const next = {
                  revision: bot.policyRevision ?? 0,
                  policy: bot.policy ?? {
                    workerLimit: null,
                    workerModel: null,
                    inspections: false,
                  },
                };
                setSnapshot(next);
                setDraft(next.policy);
                setLimit(next.policy.workerLimit?.toString() ?? "");
                setError(null);
                setSaved(false);
              }}
            >
              <T>Discard draft and reload</T>
            </Button>
          ) : null}
        </div>
      </SettingsGroup>
    </SettingsSection>
  );
}

export function BotEmergencyStop({
  environmentId,
  bot,
  onRefresh,
}: {
  environmentId: EnvironmentId;
  bot: BotProfile;
  onRefresh: () => Promise<void>;
}) {
  const commands = useBotCommands(environmentId);
  const gt = useGT();
  const navigate = useNavigate();
  const [request, setRequest] = useState<CommandId | null>(null);
  const [result, setResult] = useState<BotEmergencyStopResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function send(commandId: CommandId) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await commands.emergencyStop({ botId: bot.id, commandId });
      setResult(next);
      await onRefresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
  }
  return (
    <SettingsSection
      title={gt`Emergency stop`}
      description={gt`Pause the bot and request stops for active runs in its own conversations, group runs, workers, and their descendants. A request is not confirmation.`}
    >
      <SettingsRow
        title={gt`Pause and request stops`}
        control={
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={!commands.canEmergencyStop || busy}
            onClick={() => {
              void (async () => {
                const prompt = gt`Pause this bot and request stops for its active conversations, group runs, workers, and their descendants? Runs may still be active. Memory tidy authorization and pending suggestions will be invalidated. After resuming, save the memory tidy policy again.`;
                const confirmed = await (requestConfirmDialog(prompt, { variant: "destructive" }) ??
                  Promise.resolve(window.confirm(prompt)));
                if (!confirmed) return;
                const commandId = CommandId.make(randomUUID());
                setRequest(commandId);
                setResult(null);
                await send(commandId);
              })();
            }}
          >
            <T>Emergency stop</T>
          </Button>
        }
      />
      <div className="space-y-3 px-4 pb-4">
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        {request ? (
          <Button
            size="sm"
            variant="outline"
            disabled={busy || !commands.canEmergencyStop}
            onClick={() => void send(request)}
          >
            <T>Refresh stop request</T>
          </Button>
        ) : null}
        {result ? (
          result.runs.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>No active runs were returned.</T>
            </p>
          ) : (
            <ul className="space-y-2">
              {result.runs.map((run, slot) => (
                <li
                  key={run.runId ?? `pending:${run.threadId}:${slot}`}
                  className="flex flex-wrap items-center justify-between gap-2 text-sm"
                >
                  <div>
                    <p className="break-all">{run.runId ?? run.threadId}</p>
                    <p className="text-xs text-muted-foreground">
                      {run.status === "requested" ? (
                        <T>Stop requested; not yet confirmed</T>
                      ) : run.status === "terminal" ? (
                        <T>Run is no longer active</T>
                      ) : run.status === "failed" ? (
                        <T>Stop request failed</T>
                      ) : (
                        <T>Stop status unresolved</T>
                      )}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void navigate({
                        to: "/$environmentId/$threadId",
                        params: { environmentId, threadId: run.threadId },
                      })
                    }
                  >
                    <T>Open conversation</T>
                  </Button>
                </li>
              ))}
            </ul>
          )
        ) : null}
      </div>
    </SettingsSection>
  );
}

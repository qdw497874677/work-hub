import type { BotId, EnvironmentId } from "@t3tools/contracts";
import { useEffect } from "react";
import { useMessages } from "gt-react-native";
import { TextInput } from "react-native";
import { buildModelOptions, resolveDefaultableModelSelection } from "../../lib/modelOptions";
import { serverEnvironment } from "../../state/server";
import {
  runtimeModeChoicesForSupportedModes,
  withManagedRuntimeModeLimits,
} from "../threads/thread-settings-options";
import { useAtomValue } from "@effect/atom-react";
import { createBotCommandIdCache } from "@t3tools/client-runtime/state/bots";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { botEnvironment } from "../../state/bots";
import { useAtomCommand } from "../../state/use-atom-command";
import { useLiveScreen } from "./useLiveScreen";
const { commands } = botEnvironment;

export function CreateBot({
  environmentId,
  back,
  created,
  onBusy,
  cache,
}: {
  readonly environmentId: EnvironmentId;
  readonly back: () => void;
  readonly created: (id: BotId) => void;
  readonly onBusy: (busy: boolean) => void;
  readonly cache: ReturnType<typeof createBotCommandIdCache>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canCreate = useAtomValue(commands.create.permissionAtom(environmentId));
  const create = useAtomCommand(commands.create, { reportFailure: false });
  const [name, setName] = useState("");
  const [handle, setHandle] = useState("");
  const [purpose, setPurpose] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const lock = useRef(false);
  const live = useLiveScreen();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release the parent navigation lock if this form loses its scope
  useEffect(() => () => onBusy(false), [onBusy]);
  const defaultSelection = resolveDefaultableModelSelection(
    config,
    config?.settings.defaultModelSelection ?? null,
    null,
  );
  const options = buildModelOptions(config, defaultSelection, undefined, null);
  const usableOptions = options.filter((entry) => {
    const provider = config?.providers.find(
      (candidate) => candidate.instanceId === entry.selection.instanceId,
    );
    return (
      !entry.isUnavailable &&
      provider !== undefined &&
      provider.enabled &&
      provider.installed &&
      provider.auth.status !== "unauthenticated" &&
      !(provider.driver === "antigravity" && provider.availability === "unavailable") &&
      provider.models.some((model) => model.slug === entry.slug) &&
      !provider.updateRequiredModels?.some((model) => model.slug === entry.slug)
    );
  });
  const option =
    usableOptions.find(
      (entry) =>
        defaultSelection !== null &&
        entry.selection.instanceId === defaultSelection.instanceId &&
        entry.selection.model === defaultSelection.model,
    ) ??
    usableOptions.find((entry) => entry.isDefault) ??
    usableOptions[0];
  const selection = option?.selection ?? null;
  const provider = config?.providers.find(
    (candidate) => candidate.instanceId === option?.selection.instanceId,
  );
  const choices = provider
    ? withManagedRuntimeModeLimits(
        runtimeModeChoicesForSupportedModes(provider.supportedRuntimeModes),
        [config?.managedPolicy],
        messages,
      ).filter((choice) => choice.disabledReason === undefined)
    : [];
  const mode =
    choices.find((choice) => choice.mode === "full-access") ??
    choices.find((choice) => choice.mode === config?.settings.defaultRuntimeMode) ??
    choices[0];
  const valid =
    name.trim().length > 0 &&
    name.trim().length <= 80 &&
    /^(?!everyone$)[a-z][a-z0-9_-]{1,31}$/.test(handle) &&
    purpose.length <= 4000;
  async function submit() {
    if (
      !live.current ||
      lock.current ||
      !canCreate ||
      !selection ||
      !mode ||
      !name.trim() ||
      !/^(?!everyone$)[a-z][a-z0-9_-]{1,31}$/.test(handle) ||
      name.trim().length > 80 ||
      purpose.length > 4000
    )
      return;
    lock.current = true;
    onBusy(true);
    setBusy(true);
    setError(false);
    const input = {
      displayName: name.trim(),
      handle,
      purpose,
      avatar: "",
      modelSelection: selection,
      runtimeMode: mode.mode,
    };
    const commandId = cache.forInput("create", { environmentId, ...input });
    const result = await create({
      environmentId,
      input: { ...input, commandId },
    });
    if (!live.current) return;
    if (AsyncResult.isSuccess(result)) {
      cache.clear("create", commandId);
      created(result.value.id);
    } else setError(true);
    lock.current = false;
    onBusy(false);
    setBusy(false);
  }
  return (
    <>
      <Button label={gt`Back`} tone="text" disabled={busy} onPress={back} />
      <Text className="text-xl font-t3-medium text-foreground">{gt`Create Bot`}</Text>
      <TextInput
        accessibilityLabel={gt`Name`}
        placeholder={gt`Name`}
        value={name}
        onChangeText={setName}
        className="min-h-12 rounded-xl bg-grouped-card px-3 text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
      />
      <TextInput
        accessibilityLabel={gt`Handle`}
        placeholder={gt`Handle`}
        value={handle}
        onChangeText={setHandle}
        autoCapitalize="none"
        className="min-h-12 rounded-xl bg-grouped-card px-3 text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
      />
      <Text className="text-foreground-muted">{gt`Use 2–32 lowercase letters, numbers, underscores or hyphens, starting with a letter.`}</Text>
      <TextInput
        accessibilityLabel={gt`Purpose`}
        placeholder={gt`Purpose`}
        value={purpose}
        onChangeText={setPurpose}
        multiline
        className="min-h-20 rounded-xl bg-grouped-card p-3 text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
      />
      {selection && mode ? (
        <Text className="text-foreground-muted">
          {option?.providerLabel} · {selection.model} · {messages(mode.label)}
        </Text>
      ) : (
        <Text className="text-foreground-muted">{gt`No usable model or permission is available on this environment.`}</Text>
      )}
      {error ? (
        <Text className="text-danger-foreground">{gt`The result is unknown. Check the Bot list before creating again; retrying the same details is safe while this screen remains open.`}</Text>
      ) : null}
      <Button
        label={gt`Create`}
        tone="primary"
        disabled={!canCreate || busy || !selection || !mode || !valid}
        onPress={() => void submit()}
      />
    </>
  );
}

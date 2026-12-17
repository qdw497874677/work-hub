import type { BotProfile, EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";
import { useBotCommands } from "../bots/botCommands";
import { useBotEnvironmentIds } from "../bots/useBotEnvironmentIds";
import { Button } from "../ui/button";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function ArchivedBotsEnvironment({
  environmentId,
  label,
}: {
  environmentId: EnvironmentId;
  label: string;
}) {
  const gt = useGT();
  const commands = useBotCommands(environmentId);
  const [bots, setBots] = useState<readonly BotProfile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh archived bots when the server changes
  useEffect(() => {
    let active = true;
    let sequence = 0;
    const load = () => {
      sequence = sequence + 1;
      const current = sequence;
      void commands
        .archived()
        .then((next) => {
          if (active && current === sequence) {
            setBots(next);
            setError(null);
          }
        })
        .catch((cause: unknown) => {
          if (active && current === sequence)
            setError(cause instanceof Error ? cause.message : String(cause));
        });
    };
    const unsubscribe = commands.watch(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [commands]);

  return (
    <SettingsSection
      title={label}
      description={gt`Restored bots remain paused. Their schedules stay paused.`}
    >
      {error ? (
        <SettingsRow title={gt`Could not load archived bots`} description={error} />
      ) : bots === null ? (
        <SettingsRow title={gt`Loading archived bots…`} />
      ) : bots.length === 0 ? (
        <SettingsRow title={gt`No archived bots`} />
      ) : (
        bots.map((bot) => (
          <SettingsRow
            key={bot.id}
            title={bot.displayName}
            description={`@${bot.handle}`}
            control={
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!commands.canArchive || pending !== null}
                onClick={() => {
                  setPending(bot.id);
                  setError(null);
                  void commands
                    .archive({ botId: bot.id, archived: false })
                    .then(() =>
                      setBots((current) => current?.filter((item) => item.id !== bot.id) ?? null),
                    )
                    .catch((cause: unknown) =>
                      setError(cause instanceof Error ? cause.message : String(cause)),
                    )
                    .then(() => setPending(null));
                }}
              >
                <T>Restore</T>
              </Button>
            }
          />
        ))
      )}
    </SettingsSection>
  );
}

export function ArchivedBotsPanel() {
  const { scope, environments } = useSettingsScope();
  const ids = useBotEnvironmentIds();
  if (scope.kind !== "all" && scope.kind !== "environment") return null;
  const visible = ids.filter((id) => scope.environmentIds.includes(id));
  if (visible.length === 0) return null;
  return (
    <>
      <h2 className="text-sm font-semibold">
        <T>Archived bots</T>
      </h2>
      {visible.map((id) => (
        <ArchivedBotsEnvironment
          key={id}
          environmentId={id}
          label={environments.find((entry) => entry.environmentId === id)?.label ?? id}
        />
      ))}
    </>
  );
}

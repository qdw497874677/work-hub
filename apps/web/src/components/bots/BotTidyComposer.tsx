import type { BotId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { T } from "gt-react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { randomUUID } from "~/lib/utils";
import { useBotCommands } from "./botCommands";
import { useBotEnvironmentIds } from "./useBotEnvironmentIds";
import { BotTidyButton } from "./BotTidy";

export function BotTidyComposer({
  environmentId,
  threadId,
  interceptRef,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  interceptRef: { current: ((isCurrent: () => boolean) => Promise<boolean>) | null };
}) {
  const commands = useBotCommands(environmentId);
  const enabled = useBotEnvironmentIds().includes(environmentId);
  const [dialog, setDialog] = useState<{ botId: BotId; botName: string; request: string } | null>(
    null,
  );
  if (dialog && (!enabled || !commands.canTidy)) setDialog(null);
  const [error, setError] = useState(false);
  const generation = useRef(0);
  const resolving = useRef(false);
  const lookup = useStableCallback(async () => {
    if (!enabled || !commands.canTidy) return null;
    const bindings = await commands.threadBindings({ threadIds: [threadId] });
    const ids = [
      ...new Set(bindings.filter((item) => item.threadId === threadId).map((item) => item.botId)),
    ];
    if (ids.length !== 1) return null;
    const detail = await commands.detail({ botId: ids[0]! });
    return detail.chats.some(
      (chat) => chat.threadId === threadId && (chat.kind === "home" || chat.kind === "chat"),
    )
      ? detail.bot
      : null;
  });
  const watch = useStableCallback(commands.watch);
  const open = useStableCallback(async (isCurrent: () => boolean) => {
    if (resolving.current) return true;
    if (!enabled || !commands.canTidy) {
      setError(true);
      return true;
    }
    setError(false);
    const current = generation.current;
    resolving.current = true;
    let invalidated = false;
    const unsubscribe = watch(() => {
      invalidated = true;
    });
    invalidated = false;
    try {
      const bot = await lookup().finally(unsubscribe);
      resolving.current = false;
      if (current !== generation.current || !isCurrent()) return true;
      if (invalidated) {
        setError(true);
        return true;
      }
      if (!bot) return false;
      setDialog(
        (existing) =>
          existing ?? { botId: bot.id, botName: bot.displayName, request: randomUUID() },
      );
      return true;
    } catch {
      resolving.current = false;
      if (current === generation.current && isCurrent()) setError(true);
      return true;
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register the composer interceptor and invalidate it on route changes
  useEffect(() => {
    interceptRef.current = open;
    return () => {
      generation.current++;
      interceptRef.current = null;
    };
  }, [interceptRef, open]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- close the confirmation when its authenticated binding is revoked
  useEffect(() => {
    if (!dialog) return;
    let active = true;
    let version = 0;
    const unsubscribe = watch(() => {
      version = version + 1;
      const current = version;
      void lookup().then(
        (bot) => {
          if (active && current === version && bot?.id !== dialog.botId) setDialog(null);
        },
        () => {
          if (active && current === version) setDialog(null);
        },
      );
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [dialog, lookup, watch]);
  return (
    <>
      {error ? (
        <p role="alert" className="px-4 text-xs text-destructive">
          <T>Could not load memory tidy.</T>
        </p>
      ) : null}
      {dialog && enabled && commands.canTidy ? (
        <BotTidyButton
          environmentId={environmentId}
          botId={dialog.botId}
          botName={dialog.botName}
          initialTab="run"
          request={dialog.request}
          hideButton
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );
}

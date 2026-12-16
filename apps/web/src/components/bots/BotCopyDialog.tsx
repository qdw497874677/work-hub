import type { BotProfile, EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";
import { useEnvironments } from "../../state/environments";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { NewBotDialog } from "./BotProfileForm";
import { useBotCommands } from "./botCommands";
import { suggestBotHandle } from "./botPresentation";
import type { BotTemplate } from "./botTemplateCodec";
import { createRetryableItemCommand } from "./retryableItemCommand";
import { useBotEnvironmentIds } from "./useBotEnvironmentIds";

export function BotCopyDialog({
  sourceEnvironmentId,
  template,
  onClose,
}: {
  sourceEnvironmentId: EnvironmentId;
  template: BotTemplate;
  onClose: () => void;
}) {
  const gt = useGT();
  const ids = useBotEnvironmentIds().filter((id) => id !== sourceEnvironmentId);
  const { environments } = useEnvironments();
  const [target, setTarget] = useState<EnvironmentId | null>(null);
  const [reviewTarget, setReviewTarget] = useState<EnvironmentId | null>(null);
  if (reviewTarget)
    return (
      <BotCopyTarget
        key={reviewTarget}
        environmentId={reviewTarget}
        available={ids.includes(reviewTarget)}
        template={template}
        onBack={() => setReviewTarget(null)}
        onClose={onClose}
      />
    );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            <T>Copy to another device</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Only the reviewed display name, icon and purpose are copied. The new bot has its own
              identity; chats, memory, credentials, schedules and permissions are not copied.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="bot-copy-target">
              <T>Destination device</T>
            </label>
            {ids.length ? (
              <Select value={target} onValueChange={setTarget}>
                <SelectTrigger id="bot-copy-target" size="sm">
                  <SelectValue placeholder={gt`Choose a device`}>
                    {environments.find((entry) => entry.environmentId === target)?.label}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {ids.map((id) => (
                    <SelectItem key={id} value={id}>
                      {environments.find((entry) => entry.environmentId === id)?.label ?? id}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : (
              <p className="text-sm text-muted-foreground">
                <T>No other connected devices with Bots available.</T>
              </p>
            )}
            {target && !ids.includes(target) ? (
              <p role="alert" className="text-sm text-destructive">
                <T>This device is no longer available.</T>
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" size="sm" variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!target || !ids.includes(target)}
            onClick={() => setReviewTarget(target)}
          >
            <T>Continue</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function BotCopyTarget({
  environmentId,
  available,
  template,
  onBack,
  onClose,
}: {
  environmentId: EnvironmentId;
  available: boolean;
  template: BotTemplate;
  onBack: () => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const commands = useBotCommands(environmentId);
  const navigate = useNavigate();
  const [bots, setBots] = useState<readonly BotProfile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [createCommand] = useState(createRetryableItemCommand);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- load existing handles from the selected destination
  useEffect(() => {
    let active = true;
    if (available && commands.canWrite)
      void commands
        .list()
        .then((result) => {
          if (active) setBots(result);
        })
        .catch((cause: unknown) => {
          if (active) setError(cause instanceof Error ? cause.message : String(cause));
        });
    return () => {
      active = false;
    };
  }, [available, commands]);

  if (!available || !commands.canWrite || error || !bots)
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Copy to another device</T>
            </DialogTitle>
            <DialogDescription>
              {!available ? (
                <T>This device is no longer available.</T>
              ) : !commands.canWrite ? (
                <T>You cannot create bots on this device.</T>
              ) : error ? (
                <T>Could not load bots on this device.</T>
              ) : (
                <T>Loading destination…</T>
              )}
            </DialogDescription>
          </DialogHeader>
          {error ? (
            <DialogPanel>
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            </DialogPanel>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={onBack}>
              <T>Choose another device</T>
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              <T>Cancel</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    );
  return (
    <NewBotDialog
      open
      environmentId={environmentId}
      canWrite={available && commands.canWrite}
      existingBots={bots}
      requireModelChoice
      initialProfile={{
        displayName: template.displayName,
        avatar: template.avatar,
        purpose: template.purpose,
        handle: suggestBotHandle(
          template.displayName,
          bots.map((bot) => bot.handle),
        ),
      }}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      onCreate={async (values) => {
        if (!available || !commands.canWrite)
          throw new Error(gt`This device is no longer available.`);
        const created = await createCommand.run(values, commands.create);
        await navigate({
          to: "/bots",
          search: { env: environmentId, section: "home", bot: created.id },
        });
        onClose();
      }}
    />
  );
}

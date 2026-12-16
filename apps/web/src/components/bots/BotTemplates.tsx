import { T, useGT } from "gt-react";
import { useState } from "react";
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
import { Textarea } from "../ui/textarea";
import {
  parseBotTemplate,
  readBotTemplates,
  writeBotTemplates,
  type BotTemplate,
} from "./botTemplateCodec";

function TemplateContents({ template }: { template: BotTemplate }) {
  return (
    <dl className="min-w-0 space-y-2 wrap-anywhere text-sm">
      <div>
        <dt className="font-medium">
          <T>Display name</T>
        </dt>
        <dd>{template.displayName}</dd>
      </div>
      <div>
        <dt className="font-medium">
          <T>Icon</T>
        </dt>
        <dd>{template.avatar || <T>None</T>}</dd>
      </div>
      <div>
        <dt className="font-medium">
          <T>Purpose</T>
        </dt>
        <dd className="whitespace-pre-wrap">{template.purpose || <T>None</T>}</dd>
      </div>
    </dl>
  );
}

export function BotTemplateActions({
  template,
  onCopy,
}: {
  template: BotTemplate;
  onCopy?: (template: BotTemplate) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exported, setExported] = useState(false);
  return (
    <>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            setOpen(true);
            setError(null);
            setExported(false);
          }}
        >
          <T>Save, export or copy</T>
        </Button>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Review template contents</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Only these profile fields are included. Free text may contain secrets; remove any
                sensitive information before saving or sharing. Models, permissions, memory, chats
                and schedules are not included.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <TemplateContents template={template} />
            {error ? (
              <p role="alert" className="mt-3 text-sm text-destructive">
                {error}
              </p>
            ) : null}
            {exported ? (
              <Textarea
                aria-label={gt`Exported template`}
                readOnly
                rows={7}
                value={JSON.stringify(template, null, 2)}
              />
            ) : null}
          </DialogPanel>
          <DialogFooter>
            {onCopy ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setOpen(false);
                  onCopy({
                    version: 1,
                    displayName: template.displayName,
                    avatar: template.avatar,
                    purpose: template.purpose,
                  });
                }}
              >
                <T>Copy to another device</T>
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                try {
                  const current = readBotTemplates();
                  if (
                    current.some(
                      (item) =>
                        item.displayName.toLowerCase() === template.displayName.toLowerCase(),
                    )
                  ) {
                    setError(
                      gt`A template with this name already exists. Remove it first or change the bot name.`,
                    );
                    return;
                  }
                  writeBotTemplates([...current, template]);
                  setOpen(false);
                } catch {
                  setError(gt`Could not save this template on this device.`);
                }
              }}
            >
              <T>Save on this device</T>
            </Button>
            <Button type="button" size="sm" onClick={() => setExported(true)}>
              <T>Show export</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

export function BotTemplates({
  onUse,
  canCreate,
}: {
  onUse: (template: BotTemplate) => void;
  canCreate: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [templates, setTemplates] = useState<BotTemplate[]>([]);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => {
          setTemplates(readBotTemplates());
          setText("");
          setError(null);
          setOpen(true);
        }}
      >
        <T>Templates & import</T>
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>
              <T>Templates & import</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Templates are stored unencrypted on this device. Paste an export from another device
                to create a new, independent bot. Choose its model and permissions before creating
                it.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-4">
              <div className="space-y-2">
                {templates.map((item, index) => (
                  <div
                    key={item.displayName.toLowerCase()}
                    className="flex flex-wrap items-center justify-between gap-2 border-b py-2"
                  >
                    <span className="min-w-0 break-words text-sm">
                      {item.avatar} {item.displayName}
                    </span>
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!canCreate}
                        onClick={() => {
                          setOpen(false);
                          onUse(item);
                        }}
                      >
                        <T>Use</T>
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          const next = templates.filter((_, i) => i !== index);
                          try {
                            writeBotTemplates(next);
                            setTemplates(next);
                          } catch {
                            setError(gt`Could not remove this template.`);
                          }
                        }}
                      >
                        <T>Remove</T>
                      </Button>
                    </div>
                  </div>
                ))}
                {templates.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    <T>No saved templates.</T>
                  </p>
                ) : null}
              </div>
              <div className="space-y-2">
                <label htmlFor="bot-template-import" className="text-sm font-medium">
                  <T>Paste a template</T>
                </label>
                <Textarea
                  id="bot-template-import"
                  rows={5}
                  maxLength={16385}
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  placeholder={gt`Paste exported template JSON`}
                />
                <p className="text-xs text-muted-foreground">
                  <T>
                    Only display name, icon and purpose are imported. Review them before creating
                    the bot.
                  </T>
                </p>
              </div>
              {error ? (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              size="sm"
              disabled={!canCreate}
              onClick={() => {
                const parsed = parseBotTemplate(text);
                if (!parsed) {
                  setError(gt`Invalid or oversized template. Use a version 1 bot template.`);
                  return;
                }
                setOpen(false);
                onUse(parsed);
              }}
            >
              <T>Review import</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

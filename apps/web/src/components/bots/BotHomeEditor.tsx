import type { BotHomeFile, BotHomeFileName } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { SettingsGroup } from "../settings/SettingsGroup";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

export function BotHomeEditor({
  file,
  initial,
  save,
  reload,
  canWrite,
}: {
  file: BotHomeFileName;
  initial: BotHomeFile;
  save: (file: BotHomeFileName, value: BotHomeFile) => Promise<BotHomeFile>;
  reload: (file: BotHomeFileName) => Promise<BotHomeFile>;
  canWrite: boolean;
}) {
  const gt = useGT();
  const [content, setContent] = useState(initial.content);
  const [revision, setRevision] = useState(initial.revision);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  async function saveFile() {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const next = await save(file, { content, revision });
      setRevision(next.revision);
      setContent(next.content);
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setBusy(false);
  }

  async function reloadFile() {
    const prompt = gt`Discard your draft and reload the file from disk?`;
    const confirmed = await (requestConfirmDialog(prompt, { variant: "destructive" }) ??
      Promise.resolve(window.confirm(prompt)));
    if (!confirmed) return;
    setBusy(true);
    setError(null);
    try {
      const next = await reload(file);
      setContent(next.content);
      setRevision(next.revision);
      setSaved(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setBusy(false);
  }

  return (
    <SettingsGroup className="p-4" divided={false}>
      <div className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h3 className="font-mono text-sm font-medium">{file}</h3>
              {saved ? (
                <Badge variant="success" size="sm" role="status">
                  <T>Saved</T>
                </Badge>
              ) : null}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              <T>
                Edit the Markdown file on this machine. Changes made elsewhere are checked before
                saving.
              </T>
            </p>
          </div>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void reloadFile()}>
              <T>Reload from disk</T>
            </Button>
            <Button size="sm" disabled={busy || !canWrite} onClick={() => void saveFile()}>
              <T>Save</T>
            </Button>
          </div>
        </div>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error} <T>Your draft is still here. Reloading will discard it.</T>
          </p>
        ) : null}
        <Textarea
          aria-label={file}
          rows={14}
          value={content}
          onChange={(event) => {
            setContent(event.target.value);
            setSaved(false);
          }}
        />
      </div>
    </SettingsGroup>
  );
}

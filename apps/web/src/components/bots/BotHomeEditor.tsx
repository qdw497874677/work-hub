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
  purpose,
}: {
  file: BotHomeFileName;
  initial: BotHomeFile;
  save: (file: BotHomeFileName, value: BotHomeFile) => Promise<BotHomeFile>;
  reload: (file: BotHomeFileName) => Promise<BotHomeFile>;
  canWrite: boolean;
  purpose?: string;
}) {
  const gt = useGT();
  const [content, setContent] = useState(initial.content);
  const [revision, setRevision] = useState(initial.revision);
  const [diskContent, setDiskContent] = useState(initial.content);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const soulBody = diskContent.replace(/^# Soul\r?\n\r?\n/, "").replace(/\r?\n$/, "");
  const showComparison = file === "SOUL.md" && purpose !== undefined && soulBody !== purpose;

  async function saveFile() {
    if (!canWrite || busy) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const next = await save(file, { content, revision });
      setRevision(next.revision);
      setContent(next.content);
      setDiskContent(next.content);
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
      setDiskContent(next.content);
      setRevision(next.revision);
      setSaved(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setBusy(false);
  }

  async function replaceDraft() {
    if (!canWrite || busy || purpose === undefined) return;
    const prompt = gt`Replace your entire draft with the profile description? This discards unsaved draft changes. The file will not change until you save.`;
    const confirmed = await (requestConfirmDialog(prompt, { variant: "destructive" }) ??
      Promise.resolve(window.confirm(prompt)));
    if (!confirmed || !canWrite) return;
    setContent(`# Soul\n\n${purpose}\n`);
    setSaved(false);
    setError(null);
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
        {showComparison ? (
          <div className="space-y-3 rounded-lg border p-3">
            <p className="text-sm">
              <T>
                The profile description differs from the saved SOUL.md file. The file contains the
                bot's actual instructions.
              </T>
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="min-w-0 space-y-1">
                <h4 className="text-xs font-medium">
                  <T>Current profile description</T>
                </h4>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-sans text-xs">
                  {purpose || gt`Empty`}
                </pre>
              </div>
              <div className="min-w-0 space-y-1">
                <h4 className="text-xs font-medium">
                  <T>Saved SOUL.md</T>
                </h4>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-sans text-xs">
                  {diskContent.slice(0, 20_000) || gt`Empty`}
                </pre>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || !canWrite}
              onClick={() => void replaceDraft()}
            >
              <T>Replace draft with profile description</T>
            </Button>
            <p className="text-xs text-muted-foreground">
              <T>
                This replaces the entire draft, not the saved file. Review it and save separately.
              </T>
            </p>
          </div>
        ) : null}
        {file === "SOUL.md" && (diskContent.length > 20_000 || content.length > 20_000) ? (
          <p className="text-xs text-muted-foreground">
            <T>
              Only the first 20,000 characters of SOUL.md are included in each turn. The saved file
              comparison also shows at most 20,000 characters.
            </T>
          </p>
        ) : null}
        <Textarea
          aria-label={file}
          rows={14}
          value={content}
          readOnly={!canWrite}
          onChange={(event) => {
            setContent(event.target.value);
            setSaved(false);
          }}
        />
      </div>
    </SettingsGroup>
  );
}

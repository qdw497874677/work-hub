import type { BotHomeFile, BotHomeFileName } from "@t3tools/contracts";
import { useBlocker } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { SettingsGroup } from "../settings/SettingsGroup";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { BotMemoryEntries, updateMemoryText } from "./BotMemoryEntries";

export function BotHomeEditor({
  file,
  initial,
  save,
  reload,
  canWrite,
  purpose,
  scopeLabel,
}: {
  file: BotHomeFileName;
  initial: BotHomeFile;
  save: (file: BotHomeFileName, value: BotHomeFile) => Promise<BotHomeFile>;
  reload: (file: BotHomeFileName) => Promise<BotHomeFile>;
  canWrite: boolean;
  purpose?: string;
  scopeLabel?: string;
}) {
  const gt = useGT();
  const [content, setContent] = useState(initial.content);
  const [revision, setRevision] = useState(initial.revision);
  const [diskContent, setDiskContent] = useState(initial.content);
  const [previous, setPrevious] = useState(initial.previous);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ignore confirmations after switching files or bots
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const soulBody = diskContent.replace(/^# Soul\r?\n\r?\n/, "").replace(/\r?\n$/, "");
  const showComparison =
    !scopeLabel && file === "SOUL.md" && purpose !== undefined && soulBody !== purpose;
  const dirty = content !== diskContent;
  useBlocker({
    shouldBlockFn: async () =>
      dirty &&
      !(await (requestConfirmDialog(gt`Leave without saving? Your changes to this file are lost.`, {
        variant: "destructive",
      }) ?? Promise.resolve(false))),
    enableBeforeUnload: () => dirty,
  });

  async function saveFile() {
    if (!canWrite || busy || content === diskContent) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const next = await save(file, { content, revision });
      setRevision(next.revision);
      setContent(next.content);
      setDiskContent(next.content);
      setPrevious(next.previous);
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setBusy(false);
  }

  async function reloadFile() {
    const prompt = scopeLabel
      ? gt`Discard your draft and reload the saved version?`
      : gt`Discard your draft and reload the file from disk?`;
    const confirmed = await (requestConfirmDialog(prompt, { variant: "destructive" }) ??
      Promise.resolve(window.confirm(prompt)));
    if (!confirmed || !mounted.current) return;
    setBusy(true);
    setError(null);
    try {
      const next = await reload(file);
      setContent(next.content);
      setDiskContent(next.content);
      setRevision(next.revision);
      setPrevious(next.previous);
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
    if (!confirmed || !canWrite || !mounted.current) return;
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
              <h3 className={scopeLabel ? "text-sm font-medium" : "font-mono text-sm font-medium"}>
                {scopeLabel ?? file}
              </h3>
              {saved ? (
                <Badge variant="success" size="sm" role="status">
                  <T>Saved</T>
                </Badge>
              ) : null}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {scopeLabel ? (
                <T>Changes made elsewhere are checked before saving.</T>
              ) : (
                <T>
                  Edit the Markdown file on this machine. Changes made elsewhere are checked before
                  saving.
                </T>
              )}
            </p>
          </div>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void reloadFile()}>
              {scopeLabel ? <T>Reload</T> : <T>Reload from disk</T>}
            </Button>
            <Button
              size="sm"
              disabled={busy || !canWrite || content === diskContent}
              onClick={() => void saveFile()}
            >
              <T>Save</T>
            </Button>
          </div>
        </div>
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error} <T>Your draft is still here. Reloading will discard it.</T>
          </p>
        ) : null}
        {previous ? (
          <details className="rounded-lg border p-3 text-sm">
            <summary className="cursor-pointer font-medium">
              <T>Previous saved version</T>
            </summary>
            <pre className="mt-3 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-sans text-xs">
              {previous.content || gt`Empty`}
            </pre>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || !canWrite}
                onClick={async () => {
                  const prompt = scopeLabel
                    ? gt`Replace your draft with the previous version? The saved version will not change until you save.`
                    : gt`Replace your draft with the previous version? The saved file will not change until you save.`;
                  const confirmed = await (requestConfirmDialog(prompt, {
                    variant: "destructive",
                  }) ?? Promise.resolve(window.confirm(prompt)));
                  if (!confirmed || !mounted.current) return;
                  setContent(previous.content);
                  setSaved(false);
                  setError(null);
                }}
              >
                <T>Load as draft</T>
              </Button>
              <span className="text-xs text-muted-foreground">
                <T>Review and save separately to restore it.</T>
              </span>
            </div>
          </details>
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
        {!scopeLabel &&
        file === "SOUL.md" &&
        (diskContent.length > 20_000 || content.length > 20_000) ? (
          <p className="text-xs text-muted-foreground">
            <T>
              Only the first 20,000 characters of SOUL.md are included in each turn. The saved file
              comparison also shows at most 20,000 characters.
            </T>
          </p>
        ) : null}
        {file === "MEMORY.md" ? (
          <BotMemoryEntries
            content={content}
            canWrite={canWrite && !busy}
            onLocate={(start, end) => {
              editor.current?.focus();
              editor.current?.setSelectionRange(start, end);
            }}
            onChange={(next) => {
              setContent(next);
              setSaved(false);
            }}
          />
        ) : null}
        <Textarea
          ref={editor}
          aria-label={scopeLabel ?? file}
          rows={14}
          value={content}
          readOnly={!canWrite || busy}
          onChange={(event) => {
            setContent(updateMemoryText(content, event.target.value));
            setSaved(false);
          }}
        />
      </div>
    </SettingsGroup>
  );
}

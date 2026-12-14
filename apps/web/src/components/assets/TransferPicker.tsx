import type { SkillPackageInfo } from "@t3tools/contracts";
import { T } from "gt-react";
import { useState } from "react";

import { Button } from "../ui/button";

export interface TransferPickerProps {
  readonly source: string;
  readonly target: string;
  readonly busy: boolean;
  readonly onBack: () => void;
  readonly skills: readonly SkillPackageInfo[];
  readonly servers: readonly string[];
  readonly onSkill: (skill: SkillPackageInfo) => void;
  readonly onMcp: (name: string) => void;
}

export function TransferPicker({
  source,
  target,
  busy,
  onBack,
  skills,
  servers,
  onSkill,
  onMcp,
}: TransferPickerProps) {
  const [selected, setSelected] = useState<SkillPackageInfo | null>(null);
  const skill =
    selected &&
    skills.find((item) => item.name === selected.name && item.version === selected.version);
  return (
    <div className="grid min-w-0 gap-4">
      <p className="min-w-0 break-all text-sm text-muted-foreground">
        <span>{source}</span> <span aria-hidden>→</span> <span>{target}</span>
      </p>
      {skill ? (
        <div className="grid min-w-0 gap-3">
          <h3 className="break-words text-sm font-semibold">{skill.name}</h3>
          <div className="text-xs text-muted-foreground">
            <p>
              <T>Version</T>
            </p>
            <p className="mt-1 break-all font-mono">{skill.version}</p>
          </div>
          <h4 className="text-sm font-medium">
            <T>Package files</T>
          </h4>
          <ul className="max-h-48 overflow-auto rounded-md border text-xs">
            {skill.files.map((file) => (
              <li key={file} className="break-all border-b px-3 py-2 last:border-0">
                {file}
              </li>
            ))}
          </ul>
          <p className="rounded-md bg-muted p-3 text-xs text-muted-foreground">
            <T>
              The entire bundle may contain secrets. It will be sent to the target environment for
              preview.
            </T>
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={busy} onClick={() => setSelected(null)}>
              <T>Back</T>
            </Button>
            <Button disabled={busy} onClick={() => onSkill(skill)}>
              <T>Send for preview</T>
            </Button>
          </div>
        </div>
      ) : (
        <>
          <section className="grid gap-2">
            <h3 className="text-sm font-semibold">
              <T>Managed Skills</T>
            </h3>
            {skills.length ? (
              skills.map((item) => (
                <Button
                  key={item.name}
                  size="multiline"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setSelected(item)}
                >
                  {item.name}
                </Button>
              ))
            ) : (
              <p className="text-xs text-muted-foreground">
                <T>No managed Skills available.</T>
              </p>
            )}
          </section>
          <section className="grid gap-2">
            <h3 className="text-sm font-semibold">
              <T>MCP server templates</T>
            </h3>
            <p className="text-xs text-muted-foreground">
              <T>
                Only the name, transport, and header and environment variable names are copied.
                Credentials, arguments, addresses, commands and OAuth settings are not copied.
              </T>
            </p>
            {servers.length ? (
              servers.map((name) => (
                <Button
                  key={name}
                  size="multiline"
                  variant="outline"
                  disabled={busy}
                  onClick={() => onMcp(name)}
                >
                  {name}
                </Button>
              ))
            ) : (
              <p className="text-xs text-muted-foreground">
                <T>No MCP server templates available.</T>
              </p>
            )}
          </section>
          <Button variant="outline" disabled={busy} onClick={onBack}>
            <T>Back</T>
          </Button>
        </>
      )}
    </div>
  );
}

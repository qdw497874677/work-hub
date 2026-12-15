import { T, Var } from "gt-react";
import type { KeyboardEvent } from "react";

import { Input } from "../ui/input";
import { SettingsRow } from "./settingsLayout";

export const AIWORK_OPTION = "aiwork-preset";
export const AIWORK_LABEL = "AiWork";
export const AIWORK_CONFIG = {
  source: "local",
  commandPath: "aiworkcn",
  commandArgs: ["coder"],
};

export function AiWorkExecutableRow({
  environmentLabel,
  commandPath,
  error,
  onCommandPathChange,
  onKeyDown,
}: {
  readonly environmentLabel: string;
  readonly commandPath: string;
  readonly error: string | null;
  readonly onCommandPathChange: (value: string) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  return (
    <>
      <SettingsRow
        title={
          <label htmlFor="add-aiwork-executable">
            <T>Executable</T>
          </label>
        }
        description={
          <span id="add-aiwork-executable-description">
            <T>
              <a
                href="https://docs.aiwork.dtagi.cn/cli/iugwzgo3xh2fh5mx"
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                Install <Var>{"AiWork"}</Var>
              </a>{" "}
              on <Var>{environmentLabel}</Var> and run{" "}
              <code>
                <Var>{"aiworkcn login"}</Var>
              </code>
              . Work Hub runs{" "}
              <code>
                <Var>{"aiworkcn coder"}</Var>
              </code>{" "}
              to start the local gateway and coding agent.
            </T>
          </span>
        }
        status={
          error ? (
            <span id="add-aiwork-executable-error" role="alert" className="text-destructive">
              {error}
            </span>
          ) : undefined
        }
        control={
          <Input
            id="add-aiwork-executable"
            aria-describedby={
              error
                ? "add-aiwork-executable-description add-aiwork-executable-warning add-aiwork-executable-error"
                : "add-aiwork-executable-description add-aiwork-executable-warning"
            }
            aria-invalid={error !== null}
            size="sm"
            className="w-full @min-[32rem]/settings-row:w-56"
            value={commandPath}
            onChange={(event) => onCommandPathChange(event.target.value)}
            onKeyDown={onKeyDown}
          />
        }
      />
      <p id="add-aiwork-executable-warning" className="text-sm text-foreground">
        <T>
          <Var>{"AiWork"}</Var> can write files outside the project without asking for approval. Use
          an isolated account or environment.
        </T>
      </p>
    </>
  );
}

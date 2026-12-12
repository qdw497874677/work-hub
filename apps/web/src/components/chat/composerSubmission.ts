import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts";
import type { SharedResourceAvailable } from "@t3tools/contracts";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { msg, plural, part } from "gt-react";

import { getActiveLocale, m, type MessageResolver } from "../../i18n/messages";

type ComposerSubmitEvent = { preventDefault: () => void };

type ComposerSubmissionInput = {
  prompt: string;
  providerInput?: string;
  submissionTarget: "provider-turn" | "pending-user-input";
};

/** Only unindented, standalone markers outside code fences are selections. */
export function sharedSkillSelections(
  prompt: string,
): ReadonlyArray<{ assetId: string; version: number; start: number; end: number }> {
  const selections: Array<{ assetId: string; version: number; start: number; end: number }> = [];
  let fence: string | undefined;
  let offset = 0;
  for (const rawLine of prompt.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const start = offset;
    offset += rawLine.length + 1;
    const delimiter = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (delimiter !== undefined) {
      if (fence === undefined) fence = delimiter;
      else if (delimiter[0] === fence[0] && delimiter.length >= fence.length) fence = undefined;
      continue;
    }
    if (fence !== undefined) continue;
    const match = /^\$shared:([A-Za-z0-9][A-Za-z0-9._-]{0,95}):v(0|[1-9][0-9]*)[ \t]*$/u.exec(line);
    if (match && Number.isSafeInteger(Number(match[2])))
      selections.push({
        assetId: match[1]!,
        version: Number(match[2]),
        start,
        end: start + line.length,
      });
  }
  return selections;
}

export function sharedSkillSelectionsAvailable(
  selections: ReadonlyArray<{ assetId: string; version: number }>,
  available: SharedResourceAvailable,
): boolean {
  return selections.every((selection) =>
    available.some(
      (item) =>
        item.kind === "skill" &&
        item.assetId === selection.assetId &&
        item.version === selection.version,
    ),
  );
}

export function insertSharedSkillSelection(
  prompt: string,
  rangeStart: number,
  rangeEnd: number,
  assetId: string,
  version: number,
): string {
  const matches = sharedSkillSelections(prompt).filter(
    (item) => item.assetId === assetId && (item.end <= rangeStart || item.start >= rangeEnd),
  );
  const same = matches.some((item) => item.version === version);
  const before = prompt.slice(0, rangeStart);
  const after = prompt.slice(rangeEnd);
  const marker = `$shared:${assetId}:v${version}`;
  const replacement = same
    ? ""
    : `${before && !before.endsWith("\n") ? "\n" : ""}${marker}${after.startsWith("\n") ? "" : "\n"}`;
  const retained = same ? matches.find((item) => item.version === version) : undefined;
  const edits = [
    ...matches.map((item) => ({
      start: item.start,
      end: item.end,
      text: item === retained ? prompt.slice(item.start, item.end) : "",
    })),
    { start: rangeStart, end: rangeEnd, text: replacement },
  ].sort((a, b) => b.start - a.start);
  return edits.reduce(
    (text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end),
    prompt,
  );
}

export function getComposerPromptLengthValidationMessage(
  prompt: string,
  resolve: MessageResolver = m,
  locale: string = getActiveLocale(),
): string | null {
  const normalizedPrompt = prompt.trim();
  const inputLength = Math.max(
    normalizedPrompt.length,
    expandAssistantCitationsForProvider(normalizedPrompt).length,
  );
  const excessCharacters = inputLength - PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
  if (excessCharacters <= 0) return null;

  return resolve(
    msg`${plural(
      { count: excessCharacters },
      {
        one: part`Prompt is ${{ excess: excessCharacters.toLocaleString(locale) }} character over the ${{ limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString(locale) }}-character limit. Shorten or split it before sending.`,
        other: part`Prompt is ${{ excess: excessCharacters.toLocaleString(locale) }} characters over the ${{ limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString(locale) }}-character limit. Shorten or split it before sending.`,
      },
    )}`,
  );
}

export function getComposerSubmissionValidationMessage(
  options: ComposerSubmissionInput,
  resolve: MessageResolver = m,
): string | null {
  return options.submissionTarget === "provider-turn"
    ? getComposerPromptLengthValidationMessage(options.providerInput ?? options.prompt, resolve)
    : null;
}

// Answering a question responds to the open request instead of starting a provider turn, so
// provider and turn-send state must not block it. Its own attachments and connection still do.
export function isComposerSubmissionBlocked(input: {
  submissionTarget: ComposerSubmissionInput["submissionTarget"];
  noProviderAvailable: boolean;
  sendDisabledReason: string | null;
  attachmentBlockReason: string | null;
  environmentUnavailable: boolean;
}): boolean {
  return input.submissionTarget === "pending-user-input"
    ? input.attachmentBlockReason !== null || input.environmentUnavailable
    : input.noProviderAvailable || input.sendDisabledReason !== null;
}

export function submitComposerDraft(
  options: ComposerSubmissionInput & {
    event: ComposerSubmitEvent | undefined;
    onSend: (event?: ComposerSubmitEvent) => boolean | void;
  },
): { validationMessage: string | null; didDispatch: boolean } {
  const validationMessage = getComposerSubmissionValidationMessage(options);
  if (validationMessage) {
    options.event?.preventDefault();
    return { validationMessage, didDispatch: false };
  }

  if (options.onSend(options.event) === false) {
    options.event?.preventDefault();
    return { validationMessage: null, didDispatch: false };
  }
  return { validationMessage: null, didDispatch: true };
}

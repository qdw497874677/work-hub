import { T, useGT } from "gt-react";
import { useDeferredValue, useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

// Textareas normalize CRLF. Retain untouched bytes when applying their edits to the draft.
export function updateMemoryText(original: string, value: string) {
  const normalized = original.replace(/\r\n|\r/g, "\n");
  if (normalized === value) return original;
  let start = 0;
  while (start < normalized.length && start < value.length && normalized[start] === value[start])
    start++;
  let end = normalized.length;
  let valueEnd = value.length;
  while (end > start && valueEnd > start && normalized[end - 1] === value[valueEnd - 1]) {
    end--;
    valueEnd--;
  }
  const rawOffset = (offset: number) => {
    let raw = 0;
    for (let i = 0; i < offset; i++, raw++)
      if (original[raw] === "\r" && original[raw + 1] === "\n") raw++;
    return raw;
  };
  const newline = original.includes("\r\n") ? "\r\n" : original.includes("\r") ? "\r" : "\n";
  return (
    original.slice(0, rawOffset(start)) +
    value.slice(start, valueEnd).replace(/\n/g, newline) +
    original.slice(rawOffset(end))
  );
}

const PAGE_SIZE = 50;

function entriesOf(content: string, search: string, from: number, initialFence: boolean) {
  const entries: {
    line: string;
    start: number;
    end: number;
    removeEnd: number;
    simple: boolean;
  }[] = [];
  const lines = /[^\r\n]*(?:\r\n|\n|\r|$)/g;
  lines.lastIndex = from;
  const simpleDocument =
    content.length <= 64_000 &&
    !/^(?!\s*$|#{1,6}\s+[^`[\]<>]+\s*$|[-*+]\s+[^`[\]<>]+\s*$).+$/m.test(
      content.replace(/\r\n|\r/g, "\n"),
    );
  let fence = initialFence;
  let previous = "";
  for (let match = lines.exec(content); match && match[0]; match = lines.exec(content)) {
    if (match.index > from + 64_000) return { entries, next: { from: match.index, fence } };
    const line = match[0].replace(/\r?\n$|\r$/, "");
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      fence = !fence;
    } else if (
      match.index >= from &&
      !fence &&
      line.trim() &&
      !/^\s*#/.test(line) &&
      line.toLocaleLowerCase().includes(search)
    ) {
      const start = match.index;
      const end = start + line.length;
      const removeEnd = start + match[0].length;
      const nextEnd = content.indexOf("\n", removeEnd);
      const next = content
        .slice(removeEnd, nextEnd === -1 ? content.length : nextEnd)
        .replace(/\r$/, "");
      const simple =
        simpleDocument &&
        /^[-*+]\s+[^`[\]<>]+$/.test(line) &&
        (removeEnd === content.length || /^[-*+]\s+[^`[\]<>]+$/.test(next)) &&
        (!previous.trim() || /^#{1,6}\s+/.test(previous) || /^[-*+]\s+/.test(previous));
      entries.push({ line, start, end, removeEnd, simple });
      if (entries.length === PAGE_SIZE + 1)
        return { entries: entries.slice(0, PAGE_SIZE), next: { from: start, fence } };
    }
    previous = line;
  }
  return { entries, next: null };
}

export function BotMemoryEntries({
  content,
  canWrite,
  onLocate,
  onChange,
}: {
  content: string;
  canWrite: boolean;
  onLocate: (start: number, end: number) => void;
  onChange: (content: string) => void;
}) {
  const gt = useGT();
  const [search, setSearch] = useState("");
  const deferredContent = useDeferredValue(content);
  const deferredSearch = useDeferredValue(search);
  const [page, setPage] = useState<{
    content: string;
    search: string;
    from: number;
    fence: boolean;
  } | null>(null);
  const from = page?.content === deferredContent && page.search === deferredSearch ? page.from : 0;
  const fence = from === 0 ? false : (page?.fence ?? false);
  const { entries, next } = entriesOf(
    deferredContent,
    deferredSearch.toLocaleLowerCase(),
    from,
    fence,
  );
  const stale = deferredContent !== content || deferredSearch !== search;
  return (
    <div className="space-y-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium">
          <T>Memory entries</T>
        </h4>
        <div className="w-full sm:w-56">
          <Input
            aria-label={gt`Search memory`}
            placeholder={gt`Search memory`}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        <T>Select an entry to edit it in the draft below. Save to apply changes.</T>
      </p>
      <div className="max-h-56 overflow-auto divide-y">
        {entries.length === 0 && next === null ? (
          <p className="py-2 text-sm text-muted-foreground">
            <T>No matching entries.</T>
          </p>
        ) : (
          entries.map((entry) => (
            <div key={entry.start} className="flex items-start gap-2 py-2">
              <button
                type="button"
                disabled={stale}
                className="min-w-0 flex-1 cursor-pointer text-left text-sm break-words hover:underline"
                onClick={() =>
                  onLocate(
                    content.slice(0, entry.start).replace(/\r\n|\r/g, "\n").length,
                    content.slice(0, entry.end).replace(/\r\n|\r/g, "\n").length,
                  )
                }
              >
                {entry.line.length > 300 ? `${entry.line.slice(0, 300)}…` : entry.line}
              </button>
              {entry.simple && canWrite && !stale ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    onChange(content.slice(0, entry.start) + content.slice(entry.removeEnd))
                  }
                >
                  <T>Forget</T>
                </Button>
              ) : null}
            </div>
          ))
        )}
      </div>
      <div className="flex gap-2">
        {from > 0 ? (
          <Button size="sm" variant="ghost" disabled={stale} onClick={() => setPage(null)}>
            <T>Show less</T>
          </Button>
        ) : null}
        {next !== null ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={stale}
            onClick={() => setPage({ content: deferredContent, search: deferredSearch, ...next })}
          >
            <T>Show more</T>
          </Button>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">
        <T>Complex Markdown can be edited in the full draft.</T>
      </p>
    </div>
  );
}

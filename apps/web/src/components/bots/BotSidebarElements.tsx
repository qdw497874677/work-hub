import { useGT } from "gt-react";
import { BotIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { botTintClassName } from "./botPresentation";
import type { BotThreadKind } from "./botSidebar";

export function BotThreadIcon({ seed, className }: { seed: string; className?: string }) {
  return (
    <span
      aria-hidden
      data-bot-thread-icon
      className={cn(
        "inline-flex size-4 shrink-0 items-center justify-center rounded-sm border",
        botTintClassName(seed),
        className,
      )}
    >
      <BotIcon className="size-2.5 shrink-0" />
    </span>
  );
}

export function BotThreadKindBadge({ kind }: { kind: BotThreadKind }) {
  const gt = useGT();
  const label =
    kind === "home"
      ? gt({ context: "sidebar badge for a bot home thread" })`Bot · Home`
      : kind === "chat"
        ? gt({ context: "sidebar badge for a bot chat thread" })`Bot`
        : kind === "room"
          ? gt({ context: "sidebar badge for a bot room thread" })`Room`
          : gt({ context: "sidebar badge for a bot worker thread" })`Worker`;
  return (
    <Badge
      size="sm"
      variant={kind === "worker" || kind === "room" ? "info" : "secondary"}
      data-bot-thread-kind={kind}
    >
      {label}
    </Badge>
  );
}

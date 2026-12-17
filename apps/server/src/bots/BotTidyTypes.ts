import type {
  BotError,
  BotHomeFile,
  BotId,
  BotTidyInput,
  BotTidyPlan,
  ThreadId,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type { SqlError } from "effect/sql/SqlError";

export interface TidySource {
  readonly seq: number;
  readonly threadId: ThreadId;
  readonly text: string;
}

export interface TidyCandidate {
  readonly skip?: boolean;
  readonly kind: "add" | "update" | "merge" | "archive";
  readonly before: string | null;
  readonly after: string | null;
  readonly sourceSeq: number | null;
}

export interface TidyBatchRef {
  readonly id: string;
  readonly mode: BotTidyPlan["mode"];
  readonly createdAt: string;
}

export type TidyDecisions = Extract<BotTidyInput, { action: "decide" }>["decisions"];
export type TidyControl = Extract<BotTidyInput, { action: "lock" | "unlock" | "forget" }>;
export interface TidyAccess {
  readonly botId: BotId;
  readonly authorize: Effect.Effect<void, BotError | SqlError>;
  readonly read: Effect.Effect<BotHomeFile, BotError>;
  readonly save: (content: string, revision: string) => Effect.Effect<BotHomeFile, BotError>;
  readonly resolve: (seq: number) => Effect.Effect<TidySource | null, BotError | SqlError>;
}

export function isSensitive(text: string) {
  return /(?:密码|口令|密钥|私钥|令牌|验证码|助记词|密码串|password|passphrase|passwd|secret|token\b|api[-_ ]?key|bearer\s|authorization:|-----BEGIN|(?:sk|ghp|github_pat|xox[baprs]|AKIA)[-_][a-z0-9_-]{8,}|[A-Za-z0-9+/=_-]{32,}|:\/\/[^\s/]+:[^\s/]+@)/iu.test(
    text,
  );
}

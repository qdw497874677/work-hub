import { AgentFeedbackKind, AgentFeedbackTrace } from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Code points, as the scrubber caps them, so a valid input stays a valid report after redaction.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

/** Turns the outline of a requested report covers at least. */
export const FEEDBACK_TRACE_TURNS = 5;

const reportFields = {
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({
    description: "Work Hub tool name, `work-hub` command, or `general`.",
  }),
  expected: FeedbackText,
  actual: FeedbackText,
  workaround: FeedbackText.annotate({ description: "What you did instead, or empty." }),
  // Annotate before the default: an annotation after it never reaches the JSON schema.
  userRequested: Schema.Boolean.annotate({ description: "The user asked for this report." }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
};

export const FeedbackInput = Schema.Struct({
  ...reportFields,
  turns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({
      description: "How many recent turns, counting this one, the problem spans.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
});

export const FeedbackTrace = AgentFeedbackTrace;
export type FeedbackTrace = AgentFeedbackTrace;

const storedFields = {
  id: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  source: Schema.Literals(["mcp", "cli"]),
  sent: Schema.Boolean,
};

export const FeedbackReport = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace),
});

export const automaticFeedbackNote = (sent: boolean) =>
  sent
    ? "Queued metadata for delivery, including kind and subject. The report text (expected, actual, workaround), threadId, id and createdAt stayed local. No conversation was sent."
    : "Saved locally. Nothing was sent.";

/** The local report and delivery status for automatic feedback. */
export const FeedbackSubmitResult = Schema.Struct({
  ...reportFields,
  ...storedFields,
  note: Schema.optionalKey(Schema.String),
  trace: Schema.NullOr(FeedbackTrace.mapFields(Struct.omit(["entries"]))),
});

export const FEEDBACK_AWAITING_APPROVAL_NOTE =
  "The user sees this report in a card and chooses there whether to send it and whether to include the conversation. Nothing is sent until they do, and you will not learn their choice. Do not wait for it or send it another way. Call again only if the user asks to change it; that shows a new card.";

/** What `t3_feedback` answers for a requested report: shown to the user, not yet sent. */
export const FeedbackAwaitingApproval = Schema.Struct({
  status: Schema.Literal("awaiting_approval"),
  note: Schema.String,
});
export type FeedbackAwaitingApproval = typeof FeedbackAwaitingApproval.Type;

export const FEEDBACK_OFF_MESSAGE =
  "Agent feedback is off. Turn it on in Work Hub under Settings > Labs, then try again.";

export class FeedbackOffError extends Schema.TaggedError<FeedbackOffError>()(
  "FeedbackOffError",
  {},
) {
  override get message() {
    return FEEDBACK_OFF_MESSAGE;
  }
}

export type FeedbackSource = "mcp" | "cli";

// Requested reports count when their card is shown, unprompted ones when stored.
export const MAX_REPORTS_PER_TURN = 3;
// Reports from no turn, such as `work-hub feedback`, have no turn to count in.
export const MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR = 10;

// One machine sends a problem (a subject and the failed call it follows) once in this long, so a
// day's reports of a problem count machines. Repeats are kept here and not sent.
export const REPEAT_REPORT_WINDOW_HOURS = 24;

export class FeedbackLimitError extends Schema.TaggedError<FeedbackLimitError>()(
  "FeedbackLimitError",
  { scope: Schema.Literals(["turn", "hour", "cards"]) },
) {
  override get message() {
    switch (this.scope) {
      case "turn":
        return `This turn already sent ${MAX_REPORTS_PER_TURN} agent feedback reports; nothing was sent.`;
      case "cards":
        return `This turn already showed the user ${MAX_REPORTS_PER_TURN} agent feedback reports to approve; nothing was shown.`;
      case "hour":
        return `This machine already sent ${MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR} agent feedback reports outside a turn in the last hour; nothing was sent.`;
    }
  }
}

export class FeedbackNotRequestedError extends Schema.TaggedError<FeedbackNotRequestedError>()(
  "FeedbackNotRequestedError",
  { source: Schema.Literals(["mcp", "cli"]) },
) {
  override get message() {
    return this.source === "cli"
      ? "Agent feedback is set to When I ask: ask your agent in a thread to send it, so you can approve what is sent."
      : "Agent feedback is set to When I ask: send a report only when the user asks for one.";
  }
}

export class FeedbackStorageError extends Schema.TaggedError<FeedbackStorageError>()(
  "FeedbackStorageError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not save agent feedback.";
  }
}

/** The MCP client label `work-hub feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "work-hub feedback cli";

/** Listed `work-hub` command paths a report may name. */
const T3_CLI_COMMANDS: ReadonlyArray<string> = [
  "work-hub",
  "work-hub help",
  "work-hub serve",
  "work-hub app",
  "work-hub pair",
  "work-hub auth",
  "work-hub auth connect-device",
  "work-hub auth connect-device approve",
  "work-hub auth connect-device list",
  "work-hub auth connect-device revoke",
  "work-hub auth pairing",
  "work-hub auth pairing create",
  "work-hub auth pairing list",
  "work-hub auth pairing revoke",
  "work-hub auth session",
  "work-hub auth session issue",
  "work-hub auth session list",
  "work-hub auth session revoke",
  "work-hub environment",
  "work-hub environment name",
  "work-hub environment link",
  "work-hub environment list",
  "work-hub environment unlink",
  "work-hub network",
  "work-hub network init",
  "work-hub network fingerprint",
  "work-hub network invite",
  "work-hub network request",
  "work-hub network approve",
  "work-hub network finish",
  "work-hub network remove",
  "work-hub mcp",
  "work-hub mcp url",
  "work-hub browser",
  "work-hub browser open",
  "work-hub browser setup",
  "work-hub project",
  "work-hub project add",
  "work-hub project remove",
  "work-hub project rename",
  "work-hub thread",
  "work-hub thread list",
  "work-hub thread start",
  "work-hub thread send",
  "work-hub thread show",
  "work-hub thread configure",
  "work-hub feedback",
  "work-hub feedback list",
  "work-hub workflow",
  "work-hub workflow start",
  "work-hub workflow list",
  "work-hub workflow show",
  "work-hub workflow resume",
  "work-hub workflow cancel",
  "work-hub workflow signal",
  "work-hub workflow withdraw",
  "work-hub workflow questions",
  "work-hub workflow hooks",
  "work-hub workflow store",
  "work-hub workflow store list",
  "work-hub workflow store set",
  "work-hub workflow store delete",
  "work-hub up",
  "work-hub status",
  "work-hub service",
  "work-hub service install",
  "work-hub service restart",
  "work-hub service uninstall",
  "work-hub service status",
  "work-hub service protect",
  "work-hub update",
  "work-hub install",
  "work-hub uninstall",
  "work-hub theme",
  "work-hub theme set",
  "work-hub theme clear",
  "work-hub theme show",
  "work-hub trace",
  "work-hub trace summary",
  "work-hub doctor",
  "work-hub policy",
  "work-hub policy show",
  "work-hub policy check",
  "work-hub policy templates",
  "work-hub policy settings",
  "work-hub triage",
  "work-hub connect",
  "work-hub connect link",
  "work-hub connect login",
  "work-hub connect logout",
  "work-hub connect publish",
  "work-hub connect request",
  "work-hub connect request status",
  "work-hub connect request cancel",
  "work-hub connect status",
  "work-hub connect unlink",
];

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `t3-code-direct` for Work Hub tools it keeps out of Code Mode.
const T3_PREFIX = /^(?:mcp[-_]{1,2})?t3[-_]?code(?:[-_]direct)?(?:_{1,2}|[.:/])/iu;

/** The bare name of a registered Work Hub tool however a provider prefixed it, else undefined. */
export const resolveT3ToolName = (name: string, toolNames: ReadonlyArray<string>) => {
  const tool = resolveT3McpToolId(name) ?? name.replace(T3_PREFIX, "");
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `t3-code-<thread>_`, underscores and all: the longest name wins.
  if (!/^t3-code-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => name.endsWith(`_${candidate}`))
    .toSorted((a, b) => b.length - a.length)[0];
};

/**
 * The stored subject: a Work Hub tool, a `work-hub` command, or `general` for anything else. An agent names
 * what it had trouble with, such as a bundled CLI; refusing that loses the report, and storing it
 * would send its free text.
 */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  const cliSubject = subject.replace(/^t3(?=\s|$)/u, "work-hub");
  if (T3_CLI_COMMANDS.includes(cliSubject)) return subject;
  return resolveT3ToolName(subject, toolNames) ?? "general";
};

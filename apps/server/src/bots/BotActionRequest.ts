import {
  BotWorkDispatchInput,
  BotCreateInput,
  BotWorkStatus,
  BotWorkId,
  ProjectId,
  ScheduledTaskBotTarget,
  ScheduledTaskUpsertSchedule,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const RequestText = TrimmedNonEmptyString.check(Schema.isMaxLength(24_000));
const ShortText = TrimmedNonEmptyString.check(Schema.isMaxLength(4_000));
export const decodeBotActionRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        type: Schema.Literal("ask_bot"),
        handle: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
        text: RequestText,
      }),
      Schema.Struct({
        type: Schema.Literal("propose_bot"),
        handle: BotCreateInput.fields.handle,
        displayName: BotCreateInput.fields.displayName,
        purpose: BotCreateInput.fields.purpose,
      }),
      Schema.Struct({ type: Schema.Literal("reply_to_source"), text: RequestText }),
      Schema.Struct({ type: Schema.Literal("propose_memory"), text: ShortText }),
      Schema.Struct({
        type: Schema.Literal("create_schedule"),
        title: ShortText,
        prompt: RequestText,
        enabled: Schema.Boolean,
        schedule: ScheduledTaskUpsertSchedule.check(
          Schema.makeFilter(
            (schedule) => schedule.type !== "webhook" || schedule.signature == null,
          ),
        ),
        target: ScheduledTaskBotTarget.fields.target,
        resultTarget: ScheduledTaskBotTarget.fields.resultTarget,
        source: Schema.optionalKey(Schema.Literal("template_import")),
      }),
      Schema.Struct({
        type: Schema.Literal("create_work"),
        projectId: ProjectId,
        title: ShortText,
        acceptance: RequestText,
      }),
      Schema.Struct({
        type: Schema.Literal("create_and_dispatch_work"),
        projectId: ProjectId,
        title: ShortText,
        acceptance: RequestText,
        text: RequestText,
        mode: BotWorkDispatchInput.fields.mode,
        baseRef: Schema.optionalKey(ShortText),
      }),
      Schema.Struct({
        type: Schema.Literal("dispatch_work"),
        workId: BotWorkId,
        text: RequestText,
        mode: BotWorkDispatchInput.fields.mode,
        baseRef: Schema.optionalKey(ShortText),
      }),
      Schema.Struct({
        type: Schema.Literal("update_work"),
        workId: BotWorkId,
        status: BotWorkStatus,
        waitingReason: Schema.NullOr(ShortText),
        comment: Schema.String.check(Schema.isMaxLength(4_000)),
      }),
    ]),
  ),
  { onExcessProperty: "error" },
);

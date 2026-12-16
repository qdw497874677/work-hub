import { describe, expect, it } from "vite-plus/test";
import { createRetryableItemCommand } from "./retryableItemCommand";

describe("retryable item commands", () => {
  it("reuses the accepted command after its reply is lost, without applying the operation twice", async () => {
    const command = createRetryableItemCommand();
    const applied = new Map<string, string>();
    const seen: string[] = [];
    let dropReply = true;
    const send = async ({ commandId, text }: { commandId: string; text: string }) => {
      seen.push(commandId);
      if (!applied.has(commandId)) applied.set(commandId, text);
      if (dropReply) {
        dropReply = false;
        throw new Error("connection lost");
      }
      return applied.get(commandId);
    };
    await expect(command.run({ text: "start" }, send)).rejects.toThrow("connection lost");
    await expect(command.run({ text: "start" }, send)).resolves.toBe("start");
    expect(seen[0]).toBe(seen[1]);
    expect(applied.size).toBe(1);
    await command.run({ text: "start" }, send);
    expect(seen[2]).not.toBe(seen[1]);
  });

  it("replaces an uncertain command when intent changes, and blocks concurrent submits", async () => {
    const command = createRetryableItemCommand();
    const seen: string[] = [];
    const fail = async ({ commandId }: { commandId: string }) => {
      seen.push(commandId);
      throw new Error("lost");
    };
    await expect(command.run({ text: "first" }, fail)).rejects.toThrow();
    await expect(command.run({ text: "second" }, fail)).rejects.toThrow();
    expect(seen[1]).not.toBe(seen[0]);
    command.invalidate();
    await expect(command.run({ text: "second" }, fail)).rejects.toThrow();
    expect(seen[2]).not.toBe(seen[1]);
    let finish!: () => void;
    const waiting = command.run(
      { text: "second" },
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await expect(command.run({ text: "second" }, fail)).rejects.toThrow(
      "Command already in progress",
    );
    finish();
    await waiting;
  });

  it("retries a room post with the same attachment intent and replaces it after edits", async () => {
    const command = createRetryableItemCommand();
    const seen: string[] = [];
    const fail = async ({ commandId }: { commandId: string }) => {
      seen.push(commandId);
      throw new Error("lost");
    };
    const input = { roomId: "room", text: "hello", attachmentIds: ["file-1"] };
    await expect(command.run(input, fail)).rejects.toThrow();
    await expect(command.run({ ...input, attachmentIds: ["file-1"] }, fail)).rejects.toThrow();
    expect(seen[1]).toBe(seen[0]);
    await expect(command.run({ ...input, attachmentIds: ["file-2"] }, fail)).rejects.toThrow();
    expect(seen[2]).not.toBe(seen[1]);
    await expect(command.run({ ...input, text: "changed" }, fail)).rejects.toThrow();
    expect(seen[3]).not.toBe(seen[2]);
    command.invalidate();
    await expect(command.run({ ...input, text: "changed" }, fail)).rejects.toThrow();
    expect(seen[4]).not.toBe(seen[3]);
  });
});

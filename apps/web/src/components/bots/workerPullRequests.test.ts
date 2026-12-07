import type { ThreadPullRequestLink } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { workerPullRequests } from "./workerPullRequests";

const pr: ThreadPullRequestLink = {
  host: "github.com",
  repository: "acme/web",
  number: 2,
  url: "https://github.com/acme/web/pull/2",
  source: "manual",
  linkedAt: "2026-09-09T10:00:00Z",
  snapshot: {
    title: "Fix",
    headBranch: "fix",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    updatedAt: null,
    syncedAt: "2026-09-09T10:00:00Z",
  },
  stack: null,
};

describe("worker pull requests", () => {
  it("uses live thread state while the item remains open, including unlinking", () => {
    const item = { status: "open", worker: { pullRequests: [pr] } };
    expect(workerPullRequests(item.worker, null)[0]?.snapshot?.state).toBe("open");
    const merged = { ...pr, snapshot: { ...pr.snapshot!, state: "merged" as const } };
    expect(workerPullRequests(item.worker, { pullRequests: [merged] })[0]?.snapshot?.state).toBe(
      "merged",
    );
    expect(item.status).toBe("open");
    expect(workerPullRequests(item.worker, { pullRequests: [] })).toEqual([]);
  });
});

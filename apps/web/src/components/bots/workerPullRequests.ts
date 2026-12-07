import type { ThreadPullRequestLink } from "@t3tools/contracts";

export function workerPullRequests(
  worker: { readonly pullRequests: readonly ThreadPullRequestLink[] },
  shell: { readonly pullRequests: readonly ThreadPullRequestLink[] } | null,
) {
  return shell?.pullRequests ?? worker.pullRequests;
}

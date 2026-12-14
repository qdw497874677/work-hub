import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { PersonalClusterJoinRequests } from "./PersonalClusterJoinRequests";

it("shows the trust risks and approves only with the displayed fingerprint and request digest", async () => {
  const approve = vi.fn();
  await using _screen = await render(
    <PersonalClusterJoinRequests
      pending={[
        {
          memberId: "member-1234567890",
          memberPin: "fingerprint-to-compare",
          requestDigest: "digest",
          expiresAt: 2000000000000,
        },
      ]}
      busy={false}
      onApprove={approve}
      onDeny={() => {}}
    />,
  );
  await expect.element(page.getByText("fingerprint-to-compare")).toBeVisible();
  await expect.element(page.getByText(/Only join devices you trust/)).toBeVisible();
  await expect.element(page.getByText(/new workspaces without per-project approval/)).toBeVisible();
  await expect.element(page.getByText(/conversation access is a separate choice/)).toBeVisible();
  const button = page.getByRole("button", { name: "Fingerprints match, allow" });
  await userEvent.click(button);
  expect(approve).toHaveBeenCalledExactlyOnceWith("digest", "fingerprint-to-compare");
});

it("does not allow approval while another action is in progress", async () => {
  const approve = vi.fn();
  await using _screen = await render(
    <PersonalClusterJoinRequests
      pending={[
        {
          memberId: "member",
          memberPin: "full-fingerprint",
          requestDigest: "digest",
          expiresAt: 2000000000000,
        },
      ]}
      busy
      onApprove={approve}
      onDeny={() => {}}
    />,
  );
  await expect
    .element(page.getByRole("button", { name: "Fingerprints match, allow" }))
    .toBeDisabled();
  expect(approve).not.toHaveBeenCalled();
});

import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { PersonalClusterJoinRequests } from "./PersonalClusterJoinRequests";

it("requires independent fingerprint confirmation before approving a request", async () => {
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
  await expect.element(page.getByText(/conversation access is a separate choice/)).toBeVisible();
  const button = page.getByRole("button", { name: "Approve" });
  await expect.element(button).toBeDisabled();
  await userEvent.click(page.getByText("I confirmed the fingerprints match"));
  await userEvent.click(button);
  expect(approve).toHaveBeenCalledExactlyOnceWith("digest", "fingerprint-to-compare");
});

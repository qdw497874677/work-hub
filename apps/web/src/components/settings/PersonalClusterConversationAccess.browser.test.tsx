import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { PersonalClusterConversationAccess } from "./PersonalClusterConversationAccess";

it("requires explicit consent to let cluster assistants contact this machine's conversations", async () => {
  const change = vi.fn();
  await using _screen = await render(
    <PersonalClusterConversationAccess checked={false} onChange={change} />,
  );
  const checkbox = page.getByRole("checkbox", { name: /Allow cluster assistants/ });
  await expect.element(checkbox).not.toBeChecked();
  await expect.element(page.getByText(/future devices/)).toBeVisible();
  await userEvent.click(
    page.getByText("Allow cluster assistants to contact conversations on this machine"),
  );
  expect(change).toHaveBeenCalledExactlyOnceWith(true);
});

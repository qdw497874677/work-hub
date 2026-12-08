import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { isNumericLanHttpPage, PersonalNetworkHttpConsent } from "./PersonalNetworkHttpConsent";

it("only identifies numeric non-loopback HTTP pages", () => {
  expect(isNumericLanHttpPage("http://192.168.1.12:3788")).toBe(true);
  expect(isNumericLanHttpPage("http://[fd00::1]:3788")).toBe(true);
  expect(isNumericLanHttpPage("http://localhost:3788")).toBe(false);
  expect(isNumericLanHttpPage("http://127.0.0.1:3788")).toBe(false);
  expect(isNumericLanHttpPage("http://[::1]:3788")).toBe(false);
  expect(isNumericLanHttpPage("https://192.168.1.12:3788")).toBe(false);
});

it("requires an explicit opt-in for this browser and lets it turn LAN HTTP access off", async () => {
  const change = vi.fn();
  await using screen = await render(
    <PersonalNetworkHttpConsent allowed={false} busy={false} canChange onChange={change} />,
  );
  await expect.element(page.getByText(/read or altered by others on this LAN/i)).toBeVisible();
  expect(change).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("button", { name: "Allow for this browser" }));
  expect(change).toHaveBeenLastCalledWith(true);
  await screen.rerender(
    <PersonalNetworkHttpConsent allowed busy={false} canChange onChange={change} />,
  );
  await userEvent.click(page.getByRole("button", { name: "Turn off LAN HTTP access" }));
  expect(change).toHaveBeenLastCalledWith(false);
});

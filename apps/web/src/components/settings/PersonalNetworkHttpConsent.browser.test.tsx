import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { isNonLoopbackHttpPage, PersonalNetworkHttpConsent } from "./PersonalNetworkHttpConsent";

it("identifies non-loopback HTTP pages including DNS and mDNS", () => {
  expect(isNonLoopbackHttpPage("http://192.168.1.12:3788")).toBe(true);
  expect(isNonLoopbackHttpPage("http://[fd00::1]:3788")).toBe(true);
  expect(isNonLoopbackHttpPage("http://machine.local:3788")).toBe(true);
  expect(isNonLoopbackHttpPage("http://machine.example:3788")).toBe(true);
  expect(isNonLoopbackHttpPage("http://localhost:3788")).toBe(false);
  expect(isNonLoopbackHttpPage("http://127.0.0.1:3788")).toBe(false);
  expect(isNonLoopbackHttpPage("http://[::1]:3788")).toBe(false);
  expect(isNonLoopbackHttpPage("https://192.168.1.12:3788")).toBe(false);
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
